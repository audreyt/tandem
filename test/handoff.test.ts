import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { defaultConfig } from "../src/core/config.ts";
import { DrawerError } from "../src/core/drawer.ts";
import { EXIT } from "../src/core/exit.ts";
import { readJournal } from "../src/core/journal.ts";
import { StoppedError, stop } from "../src/core/latch.ts";
import { readState } from "../src/core/state.ts";
import { cardFromFile } from "../src/door/context.ts";
import {
  FIRST_MESSAGE_PREAMBLE,
  handOff,
  handoffRecordFile,
  loadMechanics,
  messageLine,
  parseRexEvent,
  readHandoffRecord,
} from "../src/door/handoff.ts";
import type { HandoffDeps, Mechanics } from "../src/door/handoff.ts";
import { interruptHandoff } from "../src/stop/effects/handoff.ts";
import { FakeHypr, fixtureClients } from "./support/fake-hypr.ts";
import type { FakeAction } from "./support/fake-hypr.ts";
import { FakeRex } from "./support/fake-rex.ts";
import type { FakeSession } from "./support/fake-rex.ts";

const repoRoot = join(import.meta.dir, "..");
const binPath = join(repoRoot, "bin", "tandem");
const shimsDir = join(import.meta.dir, "shims", "bin");
const noRexDir = join(import.meta.dir, "shims", "presets", "no-rex");
const cardFile = join(import.meta.dir, "fixtures", "context", "card.json");
const catalogText = readFileSync(join(import.meta.dir, "fixtures", "omarchy-commands.json"), "utf8");
const recorded: unknown = JSON.parse(readFileSync(join(repoRoot, "config", "defaults", "handoff.json"), "utf8"));

function measured(): Mechanics {
  const mechanics = loadMechanics(recorded);
  if (mechanics === null) throw new Error("config/defaults/handoff.json does not record working hand-off mechanics");
  return mechanics;
}

const MECHANICS = measured();
const CARD = cardFromFile(cardFile);
const STANDIN = ["sh", "-c", "while IFS= read -r l; do echo GOT:$l; done"];
const ID = "0123456789ab";
const LABEL = "tandem-qa";

let base = "";
const saved = new Map<string, string | undefined>();

function setEnv(name: string, value: string): void {
  if (!saved.has(name)) saved.set(name, process.env[name]);
  process.env[name] = value;
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "tandem-handoff-"));
  setEnv("TANDEM_RUNTIME_DIR", join(base, "run"));
  setEnv("TANDEM_STATE_DIR", join(base, "state"));
});

afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  saved.clear();
  rmSync(base, { recursive: true, force: true });
});

type Handoff = HandoffDeps["config"]["handoff"];
type Drawer = HandoffDeps["config"]["drawer"];

function deps(fake: FakeRex, handoff: Partial<Handoff> = {}, drawer: Partial<Drawer> = {}, mechanics: Mechanics = MECHANICS): HandoffDeps {
  return {
    rex: fake,
    config: {
      handoff: { ...defaultConfig.handoff, session_label: LABEL, command: STANDIN, first_message: "stdin", cwd: "/tmp", ...handoff },
      drawer: { ...defaultConfig.drawer, ...drawer },
    },
    mechanics,
    now: fake.now,
    newId: () => ID,
  };
}

function journal(): string[] {
  return readJournal().map((entry) => [entry.kind, entry.outcome].filter(Boolean).join(" "));
}

function standinBlock(fake: FakeRex, session: FakeSession): string {
  return fake.addTab(session, [], "tandem").block.block_id;
}

describe("hand-off", () => {
  test("a missing block is created, its first message goes in through stdin once the program has started, and is confirmed", async () => {
    const fake = new FakeRex();
    const session = fake.addSession(LABEL);
    const result = await handOff("請回覆收到", CARD, 0, deps(fake));

    const [block] = fake.blocksLabelled("tandem");
    expect(block).toBeDefined();
    const blockId = block?.block_id ?? "";
    expect(result).toEqual({
      code: EXIT.OK,
      report: { outcome: "delivered", utterance_id: ID, session_id: session.session_id, block_id: blockId, block: "created" },
    });
    expect(fake.callsOf("run")).toEqual([
      ["run", "-s", session.session_id, "--label", "tandem", "--focus=false", "-c", "/tmp", "--json", "--", "env", "TANDEM_CLIENT=handoff", ...STANDIN],
    ]);
    const line = messageLine(ID, "請回覆收到", CARD, true);
    expect(line.startsWith(`[tandem ${ID}] ${FIRST_MESSAGE_PREAMBLE} 請回覆收到 [context] `)).toBe(true);
    expect(fake.callsOf("send")).toEqual([["send", "-b", blockId, line]]);
    expect(fake.callsOf("send-key")).toEqual([["send-key", "-b", blockId, "enter"]]);
    // Subscribed to the session before the block was started and the message sent.
    const order = fake.calls.map((call) => call.join(" "));
    expect(order.indexOf(`events -s ${session.session_id} --json`)).toBeLessThan(order.findIndex((call) => call.startsWith("run ")));
    expect(block?.screen).toContain(`GOT:${line}`);
    expect(readHandoffRecord()).toMatchObject({ session_id: session.session_id, block_id: blockId });
    expect(journal()).toEqual(["action.dispatching", "handoff.block created", "action.applied delivered"]);
  });

  test("a labelled block that exists is reused: no new block, and the message has no preamble", async () => {
    const fake = new FakeRex();
    const session = fake.addSession(LABEL);
    const blockId = standinBlock(fake, session);
    const result = await handOff("再一次", CARD, 0, deps(fake));

    expect(result.report).toMatchObject({ outcome: "delivered", block: "reused", block_id: blockId });
    expect(fake.callsOf("run")).toEqual([]);
    expect(fake.callsOf("send")).toEqual([["send", "-b", blockId, messageLine(ID, "再一次", CARD, false)]]);
    expect(fake.blocksLabelled("tandem").length).toBe(1);
    expect(journal()).toEqual(["action.dispatching", "handoff.block reused", "action.applied delivered"]);
  });

  test("when the screen never shows the id the hand-off is unknown, exit 9, and nothing is sent twice", async () => {
    const fake = new FakeRex();
    const session = fake.addSession(LABEL);
    const blockId = standinBlock(fake, session);
    fake.responsive = false;
    const result = await handOff("請回覆收到", CARD, 0, deps(fake));

    expect(result).toMatchObject({ code: EXIT.UNKNOWN_EFFECT, report: { outcome: "unknown", block_id: blockId } });
    expect(fake.callsOf("send").length).toBe(1);
    expect(fake.callsOf("send-key").length).toBe(1);
    // Read until three times the measured echo time had passed, and no longer.
    const bound = 3 * MECHANICS.echo_ms;
    expect(fake.callsOf("capture").length).toBe(Math.ceil(bound / fake.captureMs));
    expect(journal()).toEqual(["action.dispatching", "handoff.block reused", "action.unknown unknown"]);
  });

  test("a missing session with no seed exits 7 drawer_not_seeded and creates nothing", async () => {
    const fake = new FakeRex();
    const failed = await handOff("x", CARD, 0, deps(fake)).then(
      () => null,
      (e: unknown) => e,
    );
    expect(failed).toBeInstanceOf(DrawerError);
    expect((failed as DrawerError).exitCode).toBe(EXIT.UNSUPPORTED);
    expect(fake.calls).toEqual([["ls", "--json"]]);
    expect(fake.sessions).toEqual([]);
    expect(existsSync(handoffRecordFile())).toBe(false);
    expect(journal()).toEqual(["action.dispatching", "action.not_applied drawer_not_seeded"]);
  });

  test("a missing session with a seed: the seed is launched silently on the drawer and the session it makes is used", async () => {
    const hypr = await FakeHypr.start({ clients: [] });
    try {
      const fake = new FakeRex();
      const launched: FakeAction[] = [];
      hypr.onDispatch((sent) => {
        for (const action of sent.actions) {
          if (action.name !== "exec_cmd" || action.args[0] === "true") continue;
          launched.push(action);
          fake.addSession(LABEL);
        }
      });
      const result = await handOff("x", CARD, 0, deps(fake, {}, { seed: ["rex-drawer"], workspace: "special:scratchpad" }));
      expect(launched.map((action) => action.args)).toEqual([["rex-drawer", { workspace: "special:scratchpad silent" }]]);
      expect(result.report).toMatchObject({ outcome: "delivered", block: "created", session_id: fake.session(LABEL)?.session_id });
      // The server's events were followed before the seed started.
      expect(fake.calls.findIndex((call) => call[0] === "events" && call[1] === "--all")).toBe(1);
    } finally {
      await hypr.stop();
    }
  });

  test("prompt-flag: the Omarchy launcher gets the first message as --prompt, and nothing is typed", async () => {
    const fake = new FakeRex();
    const session = fake.addSession(LABEL);
    const result = await handOff("請回覆收到", CARD, 0, deps(fake, { command: ["omarchy-agent", "--inline"], first_message: "prompt-flag" }));
    const first = messageLine(ID, "請回覆收到", CARD, true);
    expect(fake.callsOf("run")).toEqual([
      ["run", "-s", session.session_id, "--label", "tandem", "--focus=false", "-c", "/tmp", "--json", "--", "env", "TANDEM_CLIENT=handoff", "omarchy-agent", "--inline", "--prompt", first],
    ]);
    expect(fake.callsOf("send")).toEqual([]);
    expect(fake.callsOf("send-key")).toEqual([]);
    expect(result.report).toMatchObject({ outcome: "delivered", block: "created" });
  });

  test("prompt-flag is stdin for any program but the launcher, and for a launcher without the flag", async () => {
    for (const [command, mechanics] of [
      [STANDIN, MECHANICS],
      [["omarchy-agent", "--inline"], { ...MECHANICS, launcher_has_prompt: false }],
    ] as const) {
      const fake = new FakeRex();
      fake.addSession(LABEL);
      const result = await handOff("x", CARD, 0, deps(fake, { command: [...command], first_message: "prompt-flag" }, {}, mechanics));
      expect(fake.callsOf("run")[0]).not.toContain("--prompt");
      expect(fake.callsOf("send").length).toBe(1);
      expect(result.report.outcome).toBe("delivered");
    }
  });

  test("a block closed between two hand-offs is recreated exactly once, journaled recreated", async () => {
    const fake = new FakeRex();
    fake.addSession(LABEL);
    const first = await handOff("one", CARD, 0, deps(fake));
    fake.closeBlock(first.report.block_id ?? "");
    const second = await handOff("two", CARD, 0, deps(fake));
    const third = await handOff("three", CARD, 0, deps(fake));

    expect([first.report.block, second.report.block, third.report.block]).toEqual(["created", "recreated", "reused"]);
    expect(fake.callsOf("run").length).toBe(2);
    expect(fake.blocksLabelled("tandem").map((block) => block.block_id)).toEqual([second.report.block_id ?? ""]);
    expect(journal().filter((entry) => entry.startsWith("handoff.block"))).toEqual([
      "handoff.block created",
      "handoff.block recreated",
      "handoff.block reused",
    ]);
  });

  test("the recorded block is the one used when the session holds two with the label", async () => {
    const fake = new FakeRex();
    const session = fake.addSession(LABEL);
    standinBlock(fake, session);
    const second = standinBlock(fake, session);
    expect((await handOff("x", CARD, 0, deps(fake))).report).toMatchObject({ outcome: "not_applied", detail: "block_ambiguous" });
    expect(fake.callsOf("send")).toEqual([]);

    writeFileSync(handoffRecordFile(), JSON.stringify({ session_id: session.session_id, block_id: second, t_wall: "" }));
    expect((await handOff("x", CARD, 0, deps(fake))).report).toMatchObject({ outcome: "delivered", block_id: second });
    expect(fake.callsOf("send").map((call) => call[2])).toEqual([second]);
  });

  test("the message is one line whatever the text holds", () => {
    const line = messageLine("id", "第一行\n第二行\r\n第三\u0003行\t完", CARD, false);
    expect(line).toBe(`[tandem id] 第一行 第二行 第三 行 完 [context] ${JSON.stringify(CARD)}`);
    expect(/[\u0000-\u001f\u007f]/.test(line)).toBe(false);
  });

  test("a stop before the block is started types nothing and is journaled not_applied stopped", async () => {
    const fake = new FakeRex();
    fake.addSession(LABEL);
    fake.onCall = (args) => {
      if (args[0] === "block" && args[1] === "ls") stop();
    };
    const failed = await handOff("x", CARD, 0, deps(fake)).then(
      () => null,
      (e: unknown) => e,
    );
    expect(failed).toBeInstanceOf(StoppedError);
    expect(fake.callsOf("run")).toEqual([]);
    expect(fake.callsOf("send")).toEqual([]);
    expect(journal()).toEqual(["action.dispatching", "action.not_applied stopped"]);
  });

  test("a stop after the text was typed leaves the hand-off unknown and presses no enter", async () => {
    const fake = new FakeRex();
    const session = fake.addSession(LABEL);
    standinBlock(fake, session);
    fake.onCall = (args) => {
      if (args[0] === "send") stop();
    };
    const failed = await handOff("x", CARD, 0, deps(fake)).then(
      () => null,
      (e: unknown) => e,
    );
    expect(failed).toBeInstanceOf(StoppedError);
    expect(fake.callsOf("send").length).toBe(1);
    expect(fake.callsOf("send-key")).toEqual([]);
    expect(journal()).toEqual(["action.dispatching", "handoff.block reused", "action.unknown stopped"]);
  });

  test("rex missing: not applied, exit 1, nothing typed", async () => {
    const fake = new FakeRex();
    fake.unavailable = true;
    expect(await handOff("x", CARD, 0, deps(fake))).toEqual({
      code: EXIT.FAILURE,
      report: { outcome: "not_applied", utterance_id: ID, detail: "rex_unavailable" },
    });
    expect(journal()).toEqual(["action.dispatching", "action.not_applied rex_unavailable"]);
  });

  test("a new block whose program never reports its start gets nothing typed: exit 3", async () => {
    const fake = new FakeRex();
    fake.addSession(LABEL);
    fake.reportsStart = false;
    expect(await handOff("x", CARD, 0, deps(fake))).toMatchObject({ code: EXIT.TIMEOUT, report: { outcome: "not_applied", detail: "start_not_seen" } });
    expect(fake.callsOf("send")).toEqual([]);
  });

  test("events of the real stream are unwrapped to what the hand-off awaits", () => {
    const session = "session:01";
    const started = parseRexEvent(JSON.stringify({
      type: "session_event",
      payload: { session_id: session, event: { type: "block_event", payload: { block_id: "block:1", name: "process_changed", payload: { generation: 2 } } } },
    }));
    expect(started).toMatchObject({ type: "block_event", name: "process_changed", block_id: "block:1", generation: 2, session_id: session });
    const created = parseRexEvent(JSON.stringify({ type: "session_created", payload: { session: { session_id: session, label: LABEL } } }));
    expect(created).toMatchObject({ type: "session_created", session_id: session, label: LABEL });
    const joined = parseRexEvent(JSON.stringify({ type: "client_joined", payload: { client: { principal: { pid: 42 } } } }));
    expect(joined).toMatchObject({ type: "client_joined", pid: 42 });
    expect(parseRexEvent("not json")).toBeNull();
  });
});

describe("stop effect", () => {
  function recordBlock(session: string, block: string): void {
    mkdirSync(dirname(handoffRecordFile()), { recursive: true });
    writeFileSync(handoffRecordFile(), JSON.stringify({ session_id: session, block_id: block, t_wall: "" }));
  }

  function world(): { fake: FakeRex; session: FakeSession; current: string; bystander: string } {
    const fake = new FakeRex();
    const session = fake.addSession(LABEL);
    const current = standinBlock(fake, session);
    const other = fake.addSession("another");
    const bystander = standinBlock(fake, other);
    return { fake, session, current, bystander };
  }

  test("the recorded interrupt key goes to the recorded block and to no other", async () => {
    const { fake, session, current } = world();
    recordBlock(session.session_id, current);
    expect(await interruptHandoff(fake, MECHANICS)).toEqual({ acted_on: current });
    expect(fake.callsOf("send-key")).toEqual([["send-key", "-b", current, MECHANICS.interrupt_key ?? ""]]);
    expect(fake.callsOf("send")).toEqual([]);
    expect(fake.callsOf("block", "close")).toEqual([]);
  });

  test("with no interrupt key recorded the recorded block is closed, and only it", async () => {
    const { fake, session, current, bystander } = world();
    recordBlock(session.session_id, current);
    expect(await interruptHandoff(fake, { ...MECHANICS, interrupt_key: null })).toEqual({ acted_on: current });
    expect(fake.callsOf("block", "close")).toEqual([["block", "close", "-s", session.session_id, current]]);
    expect(fake.blocksLabelled("tandem").map((block) => block.block_id)).toEqual([bystander]);
  });

  test("with no record, a record that does not parse, or a stale record, nothing is done", async () => {
    const { fake, session, current } = world();
    expect(await interruptHandoff(fake, MECHANICS)).toBeUndefined();
    expect(fake.calls).toEqual([]);

    mkdirSync(dirname(handoffRecordFile()), { recursive: true });
    writeFileSync(handoffRecordFile(), "{not json");
    expect(await interruptHandoff(fake, MECHANICS)).toBeUndefined();
    expect(fake.calls).toEqual([]);

    recordBlock(session.session_id, "block:gone");
    expect(await interruptHandoff(fake, MECHANICS)).toBeUndefined();
    recordBlock("session:gone", current);
    expect(await interruptHandoff(fake, MECHANICS)).toBeUndefined();
    expect(fake.calls.map((call) => call.slice(0, 2).join(" "))).toEqual(["block ls", "block ls"]);
  });
});

// The real `tandem` CLI, with the doubles first on PATH and the fake compositor.
describe("say and stop through the CLI", () => {
  const [clientA] = fixtureClients();
  // This process stands in for the Rexy window, so the window's fingerprint is real.
  const rexy = { ...clientA, pid: process.pid, class: "org.tandem.rexy", initialClass: "org.tandem.rexy", title: "tandem-fixture-rexy" };
  const SESSION = "session:00000000-0000-0000-0000-0000000000s1";
  const TAB1 = "window:00000000-0000-0000-0000-0000000000t1";
  const TAB2 = "window:00000000-0000-0000-0000-0000000000t2";
  const BLOCK1 = "block:00000000-0000-0000-0000-0000000000b1";
  const BLOCK2 = "block:00000000-0000-0000-0000-0000000000b2";
  let hypr: FakeHypr;

  beforeEach(async () => {
    hypr = await FakeHypr.start({ clients: [rexy] });
    // The child is given this runtime directory; readState() here must read the same one.
    process.env["TANDEM_RUNTIME_DIR"] = join(base, "run");
    hypr.setReply("activewindow", JSON.stringify(rexy));
    mkdirSync(join(base, "omarchy"), { recursive: true });
    writeFileSync(join(base, "omarchy", "version"), "test-omarchy-1\n");
  });

  afterEach(async () => {
    await hypr.stop();
  });

  function script(rules: readonly unknown[]): void {
    writeFileSync(join(base, "script.json"), JSON.stringify([{ match: ["omarchy", "commands", "--json"], stdout: catalogText }, ...rules]));
  }

  async function tandem(args: readonly string[], path: string, extra: Readonly<Record<string, string>> = {}): Promise<{ code: number; stdout: string }> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !key.startsWith("TANDEM_")) env[key] = value;
    Object.assign(env, {
      PATH: `${path}:${dirname(process.execPath)}:/usr/bin:/bin`,
      XDG_RUNTIME_DIR: hypr.runtimeDir,
      HYPRLAND_INSTANCE_SIGNATURE: hypr.instance,
      TANDEM_RUNTIME_DIR: join(base, "run"),
      TANDEM_STATE_DIR: join(base, "state"),
      TANDEM_CONFIG: join(base, "config"),
      TANDEM_PHRASES: join(base, "phrases.toml"),
      OMARCHY_PATH: join(base, "omarchy"),
      TANDEM_SHIM_SCRIPT: join(base, "script.json"),
      TANDEM_SHIM_LOG: join(base, "calls.jsonl"),
      TANDEM_HANDOFF_SESSION_LABEL: LABEL,
      ...extra,
    });
    const proc = Bun.spawn([binPath, ...args], { cwd: repoRoot, env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return { code, stdout };
  }

  function rexCalls(): string[] {
    const log = join(base, "calls.jsonl");
    if (!existsSync(log)) return [];
    return readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as { cmd: string; argv: string[] })
      .filter((call) => call.cmd === "rex")
      .map((call) => call.argv.join(" "));
  }

  // A Rexy client for this window, attached to two sessions, showing tab 2 of
  // the first while the server's active window of that session is tab 1.
  const REXY_RULES = [
    { match: ["rex", "client", "ls", "--json"], stdout: JSON.stringify({ clients: [{ client_id: "client:rexy", principal: { pid: process.pid }, session_ids: [SESSION, "session:other"] }] }) },
    { match: ["rex", "api", "call", "client.perform"], stdout: JSON.stringify({ result: { session_id: SESSION, tab_id: TAB2, pane_id: BLOCK2 } }) },
    {
      match: ["rex", "window", "ls", "-s", SESSION, "--json"],
      stdout: JSON.stringify({
        session_id: SESSION,
        active_window_id: TAB1,
        windows: [
          { window_id: TAB1, focused_block_id: BLOCK1, label: "t1", layers: [] },
          { window_id: TAB2, focused_block_id: BLOCK2, label: "t2", layers: [] },
        ],
      }),
    },
    { match: ["rex", "capture", "-b", BLOCK2], stdout: "S1-T2-MARKER\n" },
    { match: ["rex", "capture", "-b", BLOCK1], stdout: "S1-T1-MARKER\n" },
  ];

  test("a dry run prints the card's shape and never its title or pane text", async () => {
    script(REXY_RULES);
    const ran = await tandem(["say", "--text", "幫我看一下這個", "--dry-run", "--json"], shimsDir);
    expect(ran.code).toBe(EXIT.OK);
    const report = JSON.parse(ran.stdout) as Record<string, unknown>;
    expect(report).toMatchObject({ kind: "handoff", dry_run: true });
    expect(report["context_shape"]).toEqual({
      class: "org.tandem.rexy",
      stable_id: String(clientA?.["stableId"]),
      title_len: [...rexy.title].length,
      rex_block_id: BLOCK2,
      rex_tail_lines: 1,
    });
    expect(ran.stdout).not.toContain(rexy.title);
    expect(ran.stdout).not.toContain("MARKER");
    expect(ran.stdout).not.toContain('"title"');
    expect(ran.stdout).not.toContain('"tail"');
    // One read of the view on show, and only its tab's block was captured.
    expect(rexCalls().filter((call) => call.startsWith("api call"))).toHaveLength(1);
    expect(rexCalls().filter((call) => call.startsWith("capture"))).toEqual([`capture -b ${BLOCK2} --trim`]);
    expect(rexCalls().some((call) => call.includes("session:other"))).toBe(false);
  });

  test("--print-context adds the whole card, and needs --dry-run", async () => {
    script(REXY_RULES);
    const ran = await tandem(["say", "--text", "看一下這個", "--target", String(clientA?.["stableId"]), "--dry-run", "--json", "--print-context"], shimsDir);
    const report = JSON.parse(ran.stdout) as { context: { active_window: Record<string, unknown>; rex: { block_id: string; tail: string } } };
    expect(report.context.active_window).toEqual({ class: "org.tandem.rexy", title: rexy.title, stable_id: String(clientA?.["stableId"]), handed: false });
    expect(report.context.rex).toEqual({ block_id: BLOCK2, tail: "S1-T2-MARKER" });

    const refused = await tandem(["say", "--text", "看一下這個", "--json", "--print-context"], shimsDir);
    expect(refused.code).toBe(EXIT.USAGE);
  });

  test("with rex missing, say exits 1, shows 無法交給代理 and journals not_applied", async () => {
    script([{ match: ["rex"], stderr: "rex: command not found\n", exit: 127 }]);
    const ran = await tandem(["say", "--text", "x", "--json"], `${noRexDir}:${shimsDir}`);
    expect(ran.code).toBe(EXIT.FAILURE);
    expect(JSON.parse(ran.stdout)).toMatchObject({ ok: false, kind: "handoff", outcome: "not_applied", detail: "rex_unavailable" });
    expect(readState()).toMatchObject({ phase: "idle", caption: { text: "無法交給代理", done: true } });
    expect(journal()).toEqual(["action.dispatching", "action.not_applied rex_unavailable"]);
  });

  test("tandem stop interrupts the recorded hand-off block and names it in control.stop", async () => {
    const rules = [
      { match: ["rex", "block", "ls", "-s", SESSION, "--json"], stdout: JSON.stringify({ blocks: [{ block_id: BLOCK1, label: "tandem" }, { block_id: BLOCK2, label: "tandem" }] }) },
      { match: ["rex", "send-key", "-b", BLOCK2] },
    ];
    script(rules);
    mkdirSync(join(base, "run"), { recursive: true });
    writeFileSync(join(base, "run", "handoff-current.json"), JSON.stringify({ session_id: SESSION, block_id: BLOCK2, t_wall: "" }));
    const ran = await tandem(["stop", "--json"], shimsDir);
    expect(ran.code).toBe(EXIT.OK);
    const handoff = { name: "handoff", ok: true, acted_on: BLOCK2, t_done_mono_ns: expect.any(String) };
    expect((JSON.parse(ran.stdout) as { effects: unknown[] }).effects).toContainEqual(handoff);
    expect(rexCalls()).toEqual([`block ls -s ${SESSION} --json`, `send-key -b ${BLOCK2} ${MECHANICS.interrupt_key ?? ""}`]);
    const stops = readJournal().filter((entry) => entry.kind === "control.stop");
    expect(stops.map((entry) => (JSON.parse(entry.outcome ?? "") as { effects: unknown[] }).effects)).toEqual([[handoff, expect.objectContaining({ name: "listen" }), expect.objectContaining({ name: "seat" })]]);
  });
});
