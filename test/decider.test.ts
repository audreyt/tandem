// allow: SIZE_OK — the plan names this one file for the decider client and its place in the door and in say
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { defaultConfig, loadConfig } from "../src/core/config.ts";
import { EXIT } from "../src/core/exit.ts";
import { snapshotFrom } from "../src/core/policy.ts";
import { indexCatalog, parseCatalog } from "../src/door/catalog.ts";
import { INSTANT_DEFAULTS, decide, decideWithDecider } from "../src/door/instant.ts";
import type { Decision, DoorContext } from "../src/door/instant.ts";
import {
  choose,
  deciderFrom,
  MAX_REQUEST_BYTES,
  NONE,
  QUESTION_ID,
  REAL_IO,
  requestFor,
  tcpConnect,
  type Decider,
  type DeciderIO,
  type DeciderOption,
  type DeciderSettings,
} from "../src/door/decider.ts";
import { manualTimers, type ManualTimers } from "./support/manual-timers.ts";
import { answering, refusedEndpoint, serveSystemOne as serve, stopDoubles } from "./support/systemone-double.ts";

interface Fixture {
  readonly source: "recorded" | "synthetic";
  readonly request: {
    readonly utterance: string;
    readonly options: readonly DeciderOption[];
    readonly model: string;
    readonly body: unknown;
  };
  readonly response: { readonly answers: Record<string, { readonly choice: string; readonly probabilities: Record<string, number> }> };
}

const fixture = (await Bun.file(join(import.meta.dir, "fixtures", "decider", "choice.json")).json()) as Fixture;
const { utterance, options } = fixture.request;
const [volume = "", brightness = ""] = options.map((option) => option.id);

afterEach(stopDoubles);

function settings(endpoints: readonly string[], patch: Partial<DeciderSettings> = {}): DeciderSettings {
  return { ...defaultConfig.decider, endpoints, ...patch };
}

interface Spied {
  readonly io: DeciderIO;
  readonly timers: ManualTimers;
  readonly calls: { connect: string[]; fetch: string[] };
}

function spiedIO(connect: DeciderIO["connect"] = tcpConnect): Spied {
  const timers = manualTimers();
  const calls = { connect: [] as string[], fetch: [] as string[] };
  const io: DeciderIO = {
    schedule: timers.schedule,
    connect: (url, signal) => {
      calls.connect.push(url.href);
      return connect(url, signal);
    },
    fetch: (url, init) => {
      calls.fetch.push(url);
      return REAL_IO.fetch(url, init);
    },
  };
  return { io, timers, calls };
}

describe("choose", () => {
  test("fixture is a recorded or synthetic System One response", () => {
    expect(["recorded", "synthetic"]).toContain(fixture.source);
    expect(requestFor(utterance, options, fixture.request.model)).toEqual(fixture.request.body as never);
  });

  test("accept: top probability over accept_p and margin; request is the fixture request", async () => {
    const server = serve(() => Response.json(fixture.response));
    const { io } = spiedIO();
    const result = await choose(utterance, options, { settings: settings([server.endpoint]), io });
    const sent = fixture.response.answers[QUESTION_ID];
    expect(result).toMatchObject({ available: true, accepted: true, choice: sent?.choice, p: sent?.probabilities[sent.choice] });
    expect(server.bodies.map((body) => JSON.parse(body))).toEqual([fixture.request.body]);
    expect(server.contentTypes).toEqual(["application/json"]);
    expect(server.hosts).toEqual([`127.0.0.1:${server.port}`]);
  });

  test("an endpoint's #host= fragment is sent as Host and never on the request line", async () => {
    const server = serve(answering({ [volume]: 0.9, [brightness]: 0.05, [NONE]: 0.05 }));
    const { io, calls } = spiedIO();
    const endpoint = `${server.endpoint}#host=127.0.0.1:18089`;
    expect(await choose(utterance, options, { settings: settings([endpoint]), io })).toMatchObject({ accepted: true });
    expect(server.hosts).toEqual(["127.0.0.1:18089"]);
    expect(server.paths).toEqual(["/v1/systemone"]);
    expect(calls.fetch).toEqual([server.endpoint]);
  });

  test("below threshold: top probability under accept_p is not accepted", async () => {
    const server = serve(answering({ [volume]: 0.6, [brightness]: 0.2, [NONE]: 0.2 }));
    const result = await choose(utterance, options, { settings: settings([server.endpoint]), io: spiedIO().io });
    expect(result).toMatchObject({ available: true, accepted: false, reason: "below_threshold", choice: volume });
  });

  test("small margin: top over accept_p but too close to the second", async () => {
    const server = serve(answering({ [volume]: 0.55, [brightness]: 0.4, [NONE]: 0.05 }));
    const decider = { settings: settings([server.endpoint], { accept_p: 0.5, margin: 0.25 }), io: spiedIO().io };
    const result = await choose(utterance, options, decider);
    expect(result).toMatchObject({ available: true, accepted: false, reason: "small_margin", choice: volume });
  });

  test("none as the top choice is never accepted", async () => {
    const server = serve(answering({ [volume]: 0.04, [brightness]: 0.04, [NONE]: 0.92 }));
    const result = await choose(utterance, options, { settings: settings([server.endpoint]), io: spiedIO().io });
    expect(result).toMatchObject({ available: true, accepted: false, reason: "none", choice: NONE });
  });

  test("a response later than timeout_ms is unavailable (injected clock)", async () => {
    let release = (): void => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const server = serve(async (body) => {
      await held;
      return answering({ [volume]: 0.9 })(body);
    });
    const { io, timers } = spiedIO();
    const arrived = server.arrived();
    const pending = choose(utterance, options, { settings: settings([server.endpoint], { timeout_ms: 800 }), io });
    await arrived;
    timers.fireOnly(800);
    expect(await pending).toEqual({ available: false, reason: "timeout" });
    release();
  });

  test("an endpoint that does not connect within 150 ms falls through to the next", async () => {
    const server = serve(answering({ [volume]: 0.9, [brightness]: 0.05, [NONE]: 0.05 }));
    const stuck = "http://127.0.0.1:9/v1/systemone";
    const { io, timers, calls } = spiedIO((url, signal) => (url.href === stuck ? new Promise(() => {}) : tcpConnect(url, signal)));
    const pending = choose(utterance, options, { settings: settings([stuck, server.endpoint]), io });
    await timers.when(() => timers.pending.some((timer) => timer.ms === 150));
    timers.fireOnly(150);
    expect(await pending).toMatchObject({ available: true, accepted: true, choice: volume });
    expect(calls.connect).toEqual([stuck, server.endpoint]);
    expect(calls.fetch).toEqual([server.endpoint]);
  });

  test("a refused endpoint falls through to the next in order", async () => {
    const refused = refusedEndpoint().endpoint;
    const server = serve(answering({ [volume]: 0.9, [brightness]: 0.05, [NONE]: 0.05 }));
    const { io, calls } = spiedIO();
    const result = await choose(utterance, options, { settings: settings([refused, server.endpoint]), io });
    expect(result).toMatchObject({ available: true, accepted: true });
    expect(calls.connect).toEqual([refused, server.endpoint]);
    expect(server.bodies).toHaveLength(1);
  });

  test("connection refused is unavailable", async () => {
    const { io, calls } = spiedIO();
    const result = await choose(utterance, options, { settings: settings([refusedEndpoint().endpoint]), io });
    expect(result).toEqual({ available: false, reason: "unreachable" });
    expect(calls.fetch).toEqual([]);
  });

  test("enabled false sends nothing", async () => {
    const server = serve(answering({ [volume]: 0.9 }));
    const { io, calls } = spiedIO();
    const result = await choose(utterance, options, { settings: settings([server.endpoint], { enabled: false }), io });
    expect(result).toEqual({ available: false, reason: "disabled" });
    expect(calls).toEqual({ connect: [], fetch: [] });
    expect(server.bodies).toEqual([]);
  });

  test("an empty endpoint list is unavailable", async () => {
    const { io, calls } = spiedIO();
    expect(await choose(utterance, options, { settings: settings([]), io })).toEqual({ available: false, reason: "no_endpoints" });
    expect(calls).toEqual({ connect: [], fetch: [] });
  });

  test.each([
    ["http_status", () => new Response("busy", { status: 503 })],
    ["malformed", () => new Response("not json", { headers: { "content-type": "application/json" } })],
    ["malformed", () => Response.json({ answers: { [QUESTION_ID]: { type: "choice", choice: "x", probabilities: { x: 1 } } } })],
  ] as const)("a %s reply is unavailable", async (reason, reply) => {
    const server = serve(reply);
    const result = await choose(utterance, options, { settings: settings([server.endpoint]), io: spiedIO().io });
    expect(result).toEqual({ available: false, reason });
  });

  test("the request is text only and at most 4 KB of UTF-8", async () => {
    const server = serve(answering({ [volume]: 0.9 }));
    await choose(utterance, options, { settings: settings([server.endpoint]), io: spiedIO().io });
    const [sent = ""] = server.bodies;
    expect(Buffer.byteLength(sent, "utf8")).toBeLessThanOrEqual(MAX_REQUEST_BYTES);
    expect(Object.keys(JSON.parse(sent)).sort()).toEqual(["model", "questions", "state"]);

    const { io, calls } = spiedIO();
    const wide = "靜".repeat(1400);
    expect(Buffer.byteLength(JSON.stringify(requestFor(wide, options, "m")), "utf8")).toBeGreaterThan(MAX_REQUEST_BYTES);
    expect(await choose(wide, options, { settings: settings([server.endpoint]), io })).toEqual({ available: false, reason: "too_large" });
    expect(calls).toEqual({ connect: [], fetch: [] });
  });

  test("none is the last option and is never doubled", () => {
    const request = requestFor(utterance, [...options, { id: NONE, summary: "x" }], "m");
    expect(Object.keys(request.questions[QUESTION_ID].criteria)).toEqual([volume, brightness, NONE]);
  });
});

const catalogText = readFileSync(join(import.meta.dir, "fixtures", "omarchy-commands.json"), "utf8");
const entries = parseCatalog(JSON.parse(catalogText));
const POLICY = snapshotFrom({ ...defaultConfig, instant: INSTANT_DEFAULTS }, undefined, []);
const RAISE = "omarchy audio output volume raise";
const LOWER = "omarchy audio output volume lower";
const SHUTDOWN = "omarchy system shutdown";
const LOGOUT = "omarchy system logout";
const QUIETER = "louder or quieter, make it quieter";
const EXACT = "把音量調小一點";
const LOWER_ARGV = ["omarchy", "audio", "output", "volume", "lower"];

function door(change: Partial<DoorContext> = {}): DoorContext {
  return { catalog: indexCatalog(entries), phrases: [], themes: [], policy: POLICY, origin: "typed", target: { kind: "none" }, ...change };
}

function deciderAt(endpoints: readonly string[], patch: Partial<DeciderSettings> = {}, io: DeciderIO = spiedIO().io): Decider {
  return { settings: settings(endpoints, patch), io };
}

function sentCriteria(body: string | undefined): string[] {
  const sent = JSON.parse(body ?? "{}") as { questions: Record<string, { criteria: Record<string, string> }> };
  return Object.keys(sent.questions[QUESTION_ID]?.criteria ?? {});
}

describe("the door with the decider", () => {
  test.each([QUIETER, "大聲還是小聲，調小聲"])("%s: the exact rules leave two readings and the decider picks one", async (text) => {
    expect(decide(text, door())).toEqual({ kind: "handoff", reason: "not_exact" });
    const server = serve(answering({ [RAISE]: 0.04, [LOWER]: 0.93, [NONE]: 0.03 }));
    expect(await decideWithDecider(text, door(), deciderAt([server.endpoint]))).toEqual({
      kind: "instant",
      run: "command",
      argv: LOWER_ARGV,
      confirm: false,
      via: "decider",
      route: "omarchy audio output volume",
      probability: 0.93,
    });
    expect(server.bodies).toHaveLength(1);
    expect(sentCriteria(server.bodies[0])).toEqual([RAISE, LOWER, NONE]);
    expect((JSON.parse(server.bodies[0] ?? "{}") as { state: unknown }).state).toEqual({ utterance: text });
  });

  test.each(["shut down or log out", "關機還是登出"])("%s: a high-impact pick still waits for approval", async (text) => {
    const server = serve(answering({ [SHUTDOWN]: 0.9, [LOGOUT]: 0.05, [NONE]: 0.05 }));
    const decision = await decideWithDecider(text, door(), deciderAt([server.endpoint]));
    expect(decision).toMatchObject({ kind: "instant", argv: ["omarchy", "system", "shutdown"], confirm: true, via: "decider", probability: 0.9 });
    expect(sentCriteria(server.bodies[0])).toEqual([LOGOUT, SHUTDOWN, NONE]);
  });

  test("the pick passes the gate an exact match passes", async () => {
    const pick = answering({ [RAISE]: 0.04, [LOWER]: 0.93, [NONE]: 0.03 });
    const narrowed = door({ policy: { ...POLICY, allow_routes: ["omarchy system lock"] } });
    expect(await decideWithDecider(QUIETER, narrowed, deciderAt([serve(pick).endpoint]))).toEqual({ kind: "handoff", reason: "route_not_allowed" });
    const rooted = door({ catalog: indexCatalog(entries.map((entry) => (entry.route === "omarchy audio output volume" ? { ...entry, requires_sudo: true } : entry))) });
    expect(await decideWithDecider(QUIETER, rooted, deciderAt([serve(pick).endpoint]))).toEqual({ kind: "handoff", reason: "requires_sudo" });
  });

  test("a decider that is off, unreachable or unsure leaves the hand-off as it was", async () => {
    const deciders: Decider[] = [
      deciderAt([refusedEndpoint().endpoint]),
      deciderAt([serve(answering({ [LOWER]: 0.93 })).endpoint], { enabled: false }),
      deciderAt([]),
      deciderAt([serve(answering({ [RAISE]: 0.45, [LOWER]: 0.5, [NONE]: 0.05 })).endpoint]),
      deciderAt([serve(answering({ [RAISE]: 0.02, [LOWER]: 0.03, [NONE]: 0.95 })).endpoint]),
      deciderAt([serve(() => new Response("busy", { status: 503 })).endpoint]),
    ];
    for (const decider of deciders) {
      expect(await decideWithDecider(QUIETER, door(), decider)).toEqual({ kind: "handoff", reason: "not_exact" });
    }
  });

  test("an exact match never asks the decider, whatever its state", async () => {
    const server = serve(answering({ [RAISE]: 0.9 }));
    const { io, calls } = spiedIO();
    const expected: Decision = decide(EXACT, door());
    expect(expected).toMatchObject({ kind: "instant", via: "exact", argv: LOWER_ARGV });
    for (const endpoints of [[server.endpoint], [refusedEndpoint().endpoint], []]) {
      expect(await decideWithDecider(EXACT, door(), deciderAt(endpoints, {}, io))).toEqual(expected);
    }
    expect(calls).toEqual({ connect: [], fetch: [] });
    expect(server.bodies).toEqual([]);
  });

  test("an utterance with a symbol, or with one reading, is never sent", async () => {
    const server = serve(answering({ [RAISE]: 0.9 }));
    for (const text of ["louder | quieter", "volume down $(reboot)", "quieter now"]) {
      expect(await decideWithDecider(text, door(), deciderAt([server.endpoint]))).toEqual(decide(text, door()));
    }
    expect(server.bodies).toEqual([]);
  });
});

describe("tunnel record, config and say", () => {
  const shimsDir = join(import.meta.dir, "shims", "bin");
  const childPath = `${shimsDir}:${dirname(process.execPath)}:/usr/bin:/bin`;
  const keys = ["TANDEM_STATE_DIR", "TANDEM_CONFIG", "TANDEM_DECIDER_ENDPOINTS", "TANDEM_DECIDER_ENABLED", "TANDEM_DECIDER_JSON"] as const;
  let base = "";
  let saved: Record<string, string | undefined> = {};

  function useBase(): void {
    base = mkdtempSync(join(tmpdir(), "tandem-decider-"));
    saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    for (const key of keys) delete process.env[key];
    process.env["TANDEM_STATE_DIR"] = join(base, "state");
    process.env["TANDEM_CONFIG"] = join(base, "config");
    // No decision file: the measured config/defaults/decider.json is not what is tested.
    process.env["TANDEM_DECIDER_JSON"] = join(base, "decider.json");
  }

  afterEach(() => {
    if (base === "") return;
    for (const key of keys) {
      const value = saved[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(base, { recursive: true, force: true });
    base = "";
  });

  /** The record `tandem tunnel install` writes, for a forward on `port`. */
  function writeRecord(endpoint: string, port: number): void {
    mkdirSync(join(base, "state"), { recursive: true });
    const record = { unit: "tandem-clef-tunnel.service", endpoint, host: "tunnel@example.invalid", remote_port: 18089, local_port: port, identity: null };
    writeFileSync(join(base, "state", "tunnel.json"), `${JSON.stringify(record)}\n`);
  }

  test("tunnel.json -> loadConfig -> deciderFrom reaches the forward with the server's Host", async () => {
    useBase();
    const server = serve(answering({ [RAISE]: 0.04, [LOWER]: 0.93, [NONE]: 0.03 }));
    const endpoint = `${server.endpoint}#host=127.0.0.1:18089`;
    writeRecord(endpoint, server.port);
    const config = loadConfig();
    expect(config.decider.endpoints).toEqual([endpoint]);
    expect(await decideWithDecider(QUIETER, door(), deciderFrom(config.decider))).toMatchObject({ via: "decider", argv: LOWER_ARGV, probability: 0.93 });
    expect(server.hosts).toEqual(["127.0.0.1:18089"]);
  });

  /** `tandem say <text> --dry-run --json` as a child: the omarchy double, no
   * compositor, and the scratch state with its tunnel record. */
  async function sayDry(text: string): Promise<{ readonly code: number; readonly report: Record<string, unknown> }> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !key.startsWith("TANDEM_")) env[key] = value;
    Object.assign(env, {
      PATH: childPath,
      XDG_RUNTIME_DIR: join(base, "run"),
      HYPRLAND_INSTANCE_SIGNATURE: "tandem-test-none",
      TANDEM_RUNTIME_DIR: join(base, "run", "tandem"),
      TANDEM_STATE_DIR: join(base, "state"),
      TANDEM_CONFIG: join(base, "config"),
      TANDEM_DECIDER_JSON: join(base, "decider.json"),
      TANDEM_PHRASES: join(base, "phrases.toml"),
      OMARCHY_PATH: join(base, "omarchy"),
      TANDEM_SHIM_SCRIPT: join(base, "script.json"),
      TANDEM_SHIM_LOG: join(base, "calls.jsonl"),
    });
    const bin = join(import.meta.dir, "..", "bin", "tandem");
    const proc = Bun.spawn([bin, "say", "--text", text, "--dry-run", "--json"], { env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return { code, report: JSON.parse(stdout) as Record<string, unknown> };
  }

  function sayBase(): void {
    if (Bun.which("omarchy", { PATH: childPath }) !== join(shimsDir, "omarchy")) throw new Error("the omarchy double is not first on the test PATH");
    useBase();
    mkdirSync(join(base, "omarchy"), { recursive: true });
    mkdirSync(join(base, "run"), { recursive: true });
    writeFileSync(join(base, "omarchy", "version"), "test-omarchy-1\n");
    writeFileSync(join(base, "script.json"), JSON.stringify([{ match: ["omarchy", "commands", "--json"], stdout: catalogText }, { match: ["omarchy"] }]));
  }

  function omarchyCalls(): string[] {
    const log = join(base, "calls.jsonl");
    if (!existsSync(log)) return [];
    return readFileSync(log, "utf8").split("\n").filter((line) => line !== "").map((line) => (JSON.parse(line) as { argv: string[] }).argv.join(" "));
  }

  test("say --dry-run --json records via decider and its probability", async () => {
    sayBase();
    const server = serve(answering({ [RAISE]: 0.04, [LOWER]: 0.93, [NONE]: 0.03 }));
    writeRecord(`${server.endpoint}#host=127.0.0.1:18089`, server.port);
    expect(await sayDry(QUIETER)).toEqual({
      code: EXIT.OK,
      report: { ok: true, dry_run: true, kind: "instant", run: "command", argv: LOWER_ARGV, confirm: false, via: "decider", route: "omarchy audio output volume", probability: 0.93 },
    });
    expect(server.hosts).toEqual(["127.0.0.1:18089"]);
    expect(omarchyCalls()).toEqual(["commands --json"]);
  });

  test("with the tunnel down, an exact command stays exact and an ambiguous one hands off", async () => {
    sayBase();
    const { endpoint, port } = refusedEndpoint();
    writeRecord(`${endpoint}#host=127.0.0.1:18089`, port);
    expect(await sayDry(EXACT)).toMatchObject({ code: EXIT.OK, report: { kind: "instant", via: "exact", argv: LOWER_ARGV, dry_run: true } });
    // With no compositor to ask, the hand-off's card has no window and no Rex part.
    const noWindow = { class: null, stable_id: null, title_len: 0, rex_block_id: null, rex_tail_lines: 0 };
    expect(await sayDry(QUIETER)).toEqual({ code: EXIT.OK, report: { ok: true, dry_run: true, kind: "handoff", reason: "not_exact", context_shape: noWindow } });
    expect(omarchyCalls()).toEqual(["commands --json"]);
  });
});
