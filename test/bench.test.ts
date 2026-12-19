import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ACCEPT_P_SWEEP,
  BenchError,
  TIMEOUT_CAP_MS,
  calibrate,
  childEnv,
  cliRunner,
  deciderPass,
  isFaultRun,
  outcomeOf,
  outputPaths,
  parseUtterances,
  percentile,
  probeDecider,
  renderDoc,
  score,
  timeoutFor,
} from "../spikes/bench.ts";
import type { Outcome, Row, RowResult, Runner, Score, SweepPoint } from "../spikes/bench.ts";

const source = readFileSync(join(import.meta.dir, "fixtures", "utterances.tsv"), "utf8");

// Every intent of src/door/verbs.ts: its OS routes and `window:<verb>` for each window verb.
const INTENTS = [
  "omarchy audio output volume",
  "omarchy audio input mute",
  "omarchy brightness display",
  "omarchy brightness keyboard",
  "omarchy toggle nightlight",
  "omarchy toggle notification silencing",
  "omarchy theme set",
  "omarchy notification time",
  "omarchy notification battery",
  "omarchy reminder",
  "omarchy system lock",
  "omarchy system",
  "window:workspace",
  "window:fullscreen",
  "window:float",
  "window:close",
];

describe("utterances.tsv", () => {
  const rows = parseUtterances(source);

  test("holds 60 rows: 30 Traditional Chinese and 30 English, 40 instant and 20 hand-off", () => {
    const tally = (keep: (row: Row) => boolean): number => rows.filter(keep).length;
    expect(rows.length).toBe(60);
    expect([tally((row) => row.lang === "zh"), tally((row) => row.lang === "en")]).toEqual([30, 30]);
    expect([tally((row) => row.expected.kind === "instant"), tally((row) => row.expected.kind === "handoff")]).toEqual([40, 20]);
    expect(tally((row) => row.lang === "zh" && row.expected.kind === "handoff")).toBe(10);
  });

  test("expects every intent of the verb tables and nothing else", () => {
    const routes = new Set(rows.flatMap((row) => (row.expected.kind === "instant" ? [row.expected.route] : [])));
    expect([...routes].sort()).toEqual([...INTENTS].sort());
  });

  test("rejects a file of another shape", () => {
    const lines = source.trimEnd().split("\n");
    const bad = [
      lines.slice(1).join("\n"),
      [...lines.slice(0, -1), lines[0]].join("\n"),
      ["音量\tinstant:", ...lines.slice(1)].join("\n"),
      ["音量 instant:omarchy audio output volume", ...lines.slice(1)].join("\n"),
      [...lines.slice(0, -1), "set the volume to 30\tinstant:omarchy audio output volume"].join("\n"),
    ];
    for (const text of bad) expect(() => parseUtterances(text)).toThrow(BenchError);
  });
});

describe("outcomeOf", () => {
  test("reads the route of a command and window:<verb> of a window verb", () => {
    const command = { ok: true, dry_run: true, kind: "instant", run: "command", argv: ["omarchy", "system", "shutdown"], confirm: true, via: "exact", route: "omarchy system" };
    const verb = { ok: true, dry_run: true, kind: "instant", run: "window_verb", verb: "float", argv: ["float", "off"], confirm: true, via: "exact", target: "1" };
    expect(outcomeOf(JSON.stringify(command), 0)).toEqual({ kind: "instant", route: "omarchy system", via: "exact" });
    expect(outcomeOf(JSON.stringify(verb), 0)).toEqual({ kind: "instant", route: "window:float", via: "exact" });
  });

  test("keeps the reason of a hand-off or refusal; anything else is an error", () => {
    expect(outcomeOf('{"ok":true,"kind":"handoff","reason":"not_exact"}', 0)).toEqual({ kind: "handoff", reason: "not_exact" });
    expect(outcomeOf('{"ok":false,"kind":"refused","reason":"deny_class"}', 4)).toEqual({ kind: "refused", reason: "deny_class" });
    expect(outcomeOf('{"ok":false,"error":"stale_target","code":5}', 5).kind).toBe("error");
    expect(outcomeOf('{"kind":"instant","run":"command"}', 0).kind).toBe("error");
    expect(outcomeOf("", 1).kind).toBe("error");
  });
});

function result(line: number, expected: Row["expected"], outcome: Outcome, ms: number): RowResult {
  return { row: { line, text: `row ${line}`, lang: "en", expected }, outcome, ms };
}

const VOLUME = { kind: "instant", route: "omarchy audio output volume" } as const;
const LOCK = { kind: "instant", route: "omarchy system lock" } as const;
const HANDOFF = { kind: "handoff" } as const;
const handedOff: Outcome = { kind: "handoff", reason: "not_exact" };
const ran = (route: string): Outcome => ({ kind: "instant", route, via: "exact" });

describe("score", () => {
  test("counts an instant decision right only on the expected route, and an expected hand-off as no error", () => {
    const scored = score([
      result(1, VOLUME, ran(VOLUME.route), 10),
      result(2, LOCK, handedOff, 20),
      result(3, HANDOFF, handedOff, 30),
      result(4, HANDOFF, ran(LOCK.route), 40),
      result(5, LOCK, ran(VOLUME.route), 50),
      result(6, VOLUME, { kind: "error", detail: "exit 7" }, 60),
    ]);
    expect([scored.instant_predicted, scored.instant_correct, scored.instant_expected]).toEqual([3, 1, 4]);
    expect(scored.precision).toBeCloseTo(1 / 3);
    expect(scored.recall).toBe(0.25);
    expect(scored.wrong.map((miss) => miss.line)).toEqual([4, 5]);
    expect(scored.missed.map((miss) => miss.line)).toEqual([2, 5, 6]);
    expect(scored.errors.map((miss) => miss.line)).toEqual([6]);
    expect([scored.p50_ms, scored.p95_ms]).toEqual([30, 60]);
  });

  test("takes percentiles by nearest rank", () => {
    const values = Array.from({ length: 20 }, (_, index) => 20 - index);
    expect([percentile(values, 0.5), percentile(values, 0.95), percentile([], 0.95)]).toEqual([10, 19, 0]);
  });
});

function point(accept_p: number, precision: number, errors = 0): SweepPoint {
  const miss = { line: 1, text: "x", expected: "handoff", got: "error:x" };
  const base = score([]);
  const scored: Score = { ...base, precision, errors: Array.from({ length: errors }, () => miss) };
  return { accept_p, score: scored };
}

describe("calibrate", () => {
  test("chooses the smallest accept_p that keeps the floor, with twice the decider p95 as timeout", () => {
    const sweep = [point(0.95, 1), point(0.7, 0.95), point(0.9, 1), point(0.8, 0.98)];
    expect(calibrate(sweep, 0.25, 312.2)).toEqual({ enabled: true, accept_p: 0.8, margin: 0.25, timeout_ms: 625 });
    expect(calibrate([point(0.7, 1, 1), point(0.8, 1)], 0.3, 100)).toEqual({ enabled: true, accept_p: 0.8, margin: 0.3, timeout_ms: 200 });
  });

  test("caps the timeout and disables the decider when no accept_p keeps the floor", () => {
    expect(calibrate([point(0.7, 1)], 0.25, 900)).toMatchObject({ enabled: true, timeout_ms: TIMEOUT_CAP_MS });
    expect(calibrate(ACCEPT_P_SWEEP.map((accept_p) => point(accept_p, 0.975)), 0.25, 100)).toEqual({ enabled: false });
  });
});

describe("fault runs", () => {
  test("a TANDEM_SPIKE_* variable or a decider endpoint override sends every output under spikes/tmp/fault", () => {
    expect([isFaultRun({ TANDEM_SPIKE_X: "1" }), isFaultRun({ TANDEM_DECIDER_ENDPOINTS: "http://127.0.0.1:9/v1/systemone" })]).toEqual([true, true]);
    expect([isFaultRun({ TANDEM_DECIDER_ENABLED: "0" }), isFaultRun({})]).toEqual([false, false]);
    expect(outputPaths("/r", true)).toEqual({ bench: "/r/spikes/tmp/fault/bench.json", doc: "/r/spikes/tmp/fault/BENCHMARKS.md", decider: "/r/spikes/tmp/fault/decider.json" });
    expect(outputPaths("/r", false)).toEqual({ bench: "/r/spikes/results/bench.json", doc: "/r/docs/BENCHMARKS.md", decider: "/r/config/defaults/decider.json" });
  });

  test("a say process inherits no decider or fault variable but those the pass sets", () => {
    const env = childEnv({ PATH: "/bin", TANDEM_SPIKE_X: "1", TANDEM_DECIDER_ENDPOINTS: "x", TANDEM_DECIDER_ENABLED: "1", TANDEM_STATE_DIR: "/s" }, { TANDEM_DECIDER_ENABLED: "0" });
    expect(env).toEqual({ PATH: "/bin", TANDEM_STATE_DIR: "/s", TANDEM_DECIDER_ENABLED: "0" });
  });

  test("the document carries the decider-off p50 and p95 and marks an unreachable decider", () => {
    const off = score([result(1, VOLUME, ran(VOLUME.route), 12.3), result(2, HANDOFF, handedOff, 45.6)]);
    const doc = renderDoc(off, { status: "unreachable", endpoints: [], reasons: {} }, { enabled: false }, { hyprland: null, omarchy: null, sway: null, rex: null, date: "2026-12-18" });
    expect(doc).toContain(`| ${off.p50_ms} | ${off.p95_ms} |`);
    expect(doc).toContain("| Decider on | unreachable |");
  });
});

describe("cliRunner", () => {
  let dir = "";
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "tandem-bench-test-"));
    const cli = join(dir, "tandem");
    writeFileSync(cli, `#!/bin/sh\n[ "$1 $2 $3 $4 $6 $7" = "say --dry-run --json --text --target 18000026" ] || exit 2\nprintf '{"kind":"handoff","reason":"%s"}' "$BENCH_MARK"\n`);
    chmodSync(cli, 0o755);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("runs say --dry-run --json with the text, the pinned target and the pass environment", async () => {
    const answered = await cliRunner(join(dir, "tandem"), "18000026", dir)("把音量 調小", { BENCH_MARK: "seen" });
    expect(answered.outcome).toEqual({ kind: "handoff", reason: "seen" });
    expect(answered.ms).toBeGreaterThan(0);
    expect((await cliRunner(join(dir, "tandem"), "other", dir)("x", {})).outcome.kind).toBe("error");
  });
});

describe("probeDecider", () => {
  test("counts a choice answer, sends the endpoint's #host, and reports a bad status or a closed port as no answer", async () => {
    const bodies: unknown[] = [];
    const hosts: (string | null)[] = [];
    const answer = { answers: { intent: { type: "choice", choice: "none", probabilities: { "omarchy audio output volume": 0, none: 1 } } } };
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        bodies.push(await request.json());
        hosts.push(request.headers.get("host"));
        return new URL(request.url).pathname === "/v1/systemone" ? Response.json(answer) : new Response("no", { status: 500 });
      },
    });
    const base = `http://127.0.0.1:${server.port}`;
    try {
      expect(await probeDecider(`${base}/v1/systemone`, "音量調大", "m")).toMatchObject({ ok: true });
      expect(await probeDecider(`${base}/other`, "x", "m")).toEqual({ ok: false, reason: "http_status" });
      expect(await probeDecider(`${base}/v1/systemone#host=127.0.0.1:18089`, "x", "m")).toMatchObject({ ok: true });
      expect(bodies[0]).toMatchObject({ model: "m", state: { utterance: "音量調大" }, questions: { intent: { type: "choice" } } });
      expect(hosts.at(-1)).toBe("127.0.0.1:18089");
    } finally {
      await server.stop(true);
    }
    expect(await probeDecider(`${base}/v1/systemone`, "x", "m")).toEqual({ ok: false, reason: "unreachable" });
  });
});

describe("deciderPass sweep", () => {
  test("sweeps with timeoutFor(decider_p95_ms), not the cap, when the decider is fast", async () => {
    expect(timeoutFor(100)).toBe(200);
    const answer = { answers: { intent: { type: "choice", choice: "none", probabilities: { "omarchy audio output volume": 0, none: 1 } } } };
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json(answer) });
    const endpoint = `http://127.0.0.1:${server.port}/v1/systemone`;
    const seen: Record<string, string>[] = [];
    const run: Runner = async (_utterance, env) => {
      seen.push({ ...env });
      return { outcome: handedOff, ms: 1 };
    };
    try {
      const on = await deciderPass([result(1, VOLUME, handedOff, 1).row], run, { TANDEM_CONFIG: "/scratch/config.toml" }, { enabled: true, endpoints: [endpoint], model: "m", accept_p: 0.7, margin: 0.25, timeout_ms: 800 });
      if (on.status === "unreachable") throw new Error(`decider unreachable: ${JSON.stringify(on.reasons)}`);
      expect(on.decider_p95_ms).toBeLessThan(TIMEOUT_CAP_MS / 2);
      expect(seen).toHaveLength(ACCEPT_P_SWEEP.length);
      for (const env of seen) {
        expect(env["TANDEM_DECIDER_TIMEOUT_MS"]).toBe(String(timeoutFor(on.decider_p95_ms)));
        expect(env["TANDEM_DECIDER_TIMEOUT_MS"]).not.toBe(String(TIMEOUT_CAP_MS));
        expect(env["TANDEM_CONFIG"]).toBe("/scratch/config.toml");
      }
    } finally {
      await server.stop(true);
    }
  });

  test("bench.ts isolates TANDEM_CONFIG for child say runs and has no bare Bun.which", () => {
    const benchSource = readFileSync(join(import.meta.dir, "..", "spikes", "bench.ts"), "utf8");
    expect(benchSource).toContain('TANDEM_CONFIG: join(base, "config.toml")');
    for (const call of benchSource.matchAll(/Bun\.which\([\s\S]*?\)/g)) expect(call[0]).toContain("PATH");
  });
});
