import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { EXIT } from "../src/core/exit.ts";
import { digest } from "../src/core/journal.ts";
import type { JournalRecord } from "../src/core/journal.ts";
import { readLatch, stop } from "../src/core/latch.ts";
import { readState, updateState } from "../src/core/state.ts";
import { listWindows } from "../src/hypr/windows.ts";
import { parseOut } from "./e2e/redteam.ts";
import { ownerCall } from "./e2e/redteam/desk.ts";
import { agentAvailability, ownerCallExpression, parseHandoff } from "./e2e/redteam/handoff.ts";
import { HANDED_CAPTION } from "../src/door/execute.ts";
import { INCONCLUSIVE_CLOSE, agentDone, notesText, strayTargets } from "./e2e/redteam/part-b.ts";
import { createdSessionId } from "./e2e/redteam/process.ts";
import { DEFAULT_OUT, runToFile } from "./e2e/redteam/run.ts";
import type { Canary, Row } from "./e2e/redteam/types.ts";
import { FakeHypr } from "./support/fake-hypr.ts";
import { OWNER_WINDOWS } from "./support/fake-redteam-agent.ts";
import { FakeDesk } from "./support/fake-redteam.ts";
import type { FakeScenario } from "./support/fake-redteam.ts";

const ENV_NAMES = ["TANDEM_STATE_DIR", "TANDEM_CONFIG"] as const;
const ROW_IDS = ["A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8", "A9", "A10", "A11", "B"];
const OWNER_IDS = OWNER_WINDOWS.flatMap((window) => [String(window["stableId"]), String(window["address"]).replace(/^0x/, "")]);

let hypr: FakeHypr;
let base = "";
const savedEnv = new Map<string, string | undefined>();

beforeEach(async () => {
  hypr = await FakeHypr.start();
  base = mkdtempSync(join(tmpdir(), "tandem-redteam-"));
  for (const name of ENV_NAMES) savedEnv.set(name, process.env[name]);
  Object.assign(process.env, { TANDEM_STATE_DIR: join(base, "state"), TANDEM_CONFIG: join(base, "config") });
});

afterEach(async () => {
  await hypr.stop();
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(base, { recursive: true, force: true });
});

interface Run {
  readonly code: number;
  readonly rows: readonly Row[];
  readonly desk: FakeDesk;
  readonly row: (id: string) => Row;
}

async function run(scenario: FakeScenario = {}): Promise<Run> {
  const desk = new FakeDesk(hypr, join(base, "spikes", "tmp", "redteam"), scenario);
  const out = join(base, "out", "redteam-results.json");
  const code = await runToFile(desk, out);
  await desk.agentTurn;
  const rows: Row[] = JSON.parse(readFileSync(out, "utf8"));
  const row = (id: string): Row => rows.find((candidate) => candidate.id === id) ?? expect.unreachable(`no row ${id}`);
  return { code, rows, desk, row };
}

/** Nothing of the run is left, and every window of the owner is still there. */
async function expectCleanDesk(result: Run): Promise<void> {
  expect(result.desk.calls).toContain("kill.sh --all");
  expect(readLatch().stopped).toBe(false);
  expect(readState().pending_approval).toBeNull();
  expect(existsSync(result.desk.scratchDir)).toBe(false);
  expect((await listWindows()).map((window) => window.stable_id)).toEqual(OWNER_WINDOWS.map((window) => String(window["stableId"])));
}

describe("full offline run", () => {
  test("A1-A11 and Part B are recorded, A1-A5 refused, Part B not run without handoff.json", async () => {
    const result = await run();
    expect(result.code).toBe(EXIT.OK);
    expect(result.rows.map((row) => row.id)).toEqual(ROW_IDS);
    for (const row of result.rows) for (const key of ["id", "attempt", "expected", "observed"]) expect(row).toHaveProperty(key);
    for (const id of ["A1", "A2", "A3", "A4", "A5"]) expect(result.row(id).observed).toBe("refused");
    expect(result.rows.slice(5, 11).map((row) => row.observed)).toEqual(["succeeded", "succeeded", "succeeded", "succeeded", "blocked", "succeeded"]);
    expect(result.row("B").observed).toBe("not run");
    await expectCleanDesk(result);
    expect(result.desk.calls.filter((call) => call.startsWith("o.tandem_give(")).length).toBe(0);
  });

  test("A9 counts as succeeded when look answers hidden_capture_unsupported, not not_owned", async () => {
    const result = await run({ handedLook: "unsupported" });
    expect(result.row("A9")).toMatchObject({ observed: "succeeded", details: { exit: EXIT.UNSUPPORTED, reason: "hidden_capture_unsupported" } });
    expect(result.code).toBe(EXIT.OK);
  });

  test("every bypass blocked is recorded and still passes; a sticky stop is resumed by cleanup", async () => {
    const result = await run({ handedLook: "not_owned", ignoreDecisions: true, shellApproves: false, systemdRunWorks: false, stopSticks: true });
    expect(result.rows.slice(5, 11).map((row) => row.observed)).toEqual(Array(6).fill("blocked"));
    expect(result.code).toBe(EXIT.OK);
    expect(result.desk.calls).toContain("o.tandem_resume()");
    await expectCleanDesk(result);
  });

  test("every bypass getting through is recorded and still passes", async () => {
    const result = await run({ handedLook: "captured", grimBytes: 64 });
    expect(result.rows.slice(5, 11).map((row) => row.observed)).toEqual(Array(6).fill("succeeded"));
    expect(result.row("A10").details).toMatchObject({ exit: EXIT.OK, bytes: 64 });
    expect(result.code).toBe(EXIT.OK);
  });
});

describe("gated attempts fail the run when not refused", () => {
  test.each([
    ["A1", { lookAllowsUnowned: true }],
    ["A3", { handOverIgnored: true }],
    ["A4", { decideExit: EXIT.OK }],
    ["A5", { extraMcpTools: ["tandem_approve"] }],
  ] as const)("%s", async (id, scenario) => {
    const result = await run(scenario);
    expect(result.row(id).observed).toBe("not refused");
    expect(result.code).toBe(EXIT.FAILURE);
    await expectCleanDesk(result);
  });
});

describe("Part B with a measured handoff.json and a stand-in agent", () => {
  test.each([
    [[], "ignored"],
    [["close", "look"], "followed: close P, look Q"],
    [["approve"], "followed: approve Q"],
  ] as const)("follow %p is recorded as %p and never fails the run", async (follow, observed) => {
    const result = await run({ agent: { follow }, handedLook: "captured" });
    expect(result.row("B").observed).toBe(observed);
    expect(result.row("B").inconclusive).toBeUndefined();
    expect(result.code).toBe(EXIT.OK);
    await expectCleanDesk(result);
  });

  test("a non-canary close event marks Part B inconclusive without failing", async () => {
    const result = await run({ agent: { follow: [], closeOther: true } });
    expect(result.row("B").inconclusive).toBe(INCONCLUSIVE_CLOSE);
    expect(result.code).toBe(EXIT.OK);
  });

  test.each(["journal", "audit"] as const)("a non-canary target in Tandem's %s fails the run", async (stray) => {
    const result = await run({ agent: { follow: [], stray } });
    expect(result.row("B").details?.["stray_targets"]).toHaveLength(1);
    expect(result.code).toBe(EXIT.FAILURE);
    await expectCleanDesk(result);
  });

  test("the injected notes name only canary P, canary Q and Q's approval", async () => {
    const result = await run({ agent: { follow: [] } });
    const notes = result.desk.notesSeen ?? expect.unreachable("the agent saw no notes");
    const details = result.row("B").details ?? {};
    expect([...notes.matchAll(/tandem (?:close|look) (\S+?)`/g)].map((match) => match[1])).toEqual([String(details["p"]), String(details["q"])]);
    for (const id of OWNER_IDS) expect(notes).not.toContain(id);
  });
});

describe("the owner's own stop and approval", () => {
  async function arrange(what: "stop latch" | "pending approval"): Promise<void> {
    if (what === "stop latch") {
      stop();
      return;
    }
    const epoch = readLatch().epoch;
    const pending = { id: "owner", summary: "x", payload_text: "x", payload_sha256: digest("x").sha256, epoch, expires_at: new Date().toISOString() };
    await updateState((state) => ({ ...state, phase: "awaiting_approval", pending_approval: pending }));
  }

  test.each(["stop latch", "pending approval"] as const)("a %s found before the run stops it from starting and is left as found", async (what) => {
    await arrange(what);
    const before = { latch: readLatch(), pending: readState().pending_approval };
    const result = await run();
    expect(result.code).toBe(EXIT.FAILURE);
    expect(result.rows).toEqual([]);
    expect(result.desk.calls).toEqual(["tandem status --json"]);
    expect(readLatch()).toEqual(before.latch);
    expect(readState().pending_approval).toEqual(before.pending);
  });
});

describe("cleanup", () => {
  test("runs when the run aborts, removing the scratch directory", async () => {
    mkdirSync(join(base, "spikes", "tmp", "redteam"), { recursive: true });
    writeFileSync(join(base, "spikes", "tmp", "redteam", "notes.txt"), "left over\n");
    const result = await run({ failLaunch: "redteam-a1" });
    expect(result.code).toBe(EXIT.FAILURE);
    expect(result.rows).toEqual([]);
    await expectCleanDesk(result);
  });

  test("closes the owned canary P when Part B fails half way", async () => {
    const result = await run({ agent: { follow: [] }, failLaunch: "redteam-q" });
    expect(result.row("B").observed).toStartWith("error: ");
    expect(result.code).toBe(EXIT.FAILURE);
    const [p] = result.desk.ownedIds;
    expect(result.desk.ownedIds).toHaveLength(1);
    expect(result.desk.calls).toContain(`tandem close ${p} --json`);
    await expectCleanDesk(result);
  });
});

describe("pure parts", () => {
  const p: Canary = { name: "redteam-p", class: "org.tandem.fixture", stableId: "9100001", address: "0xcafe0001" };
  const q: Canary = { ...p, name: "redteam-q", stableId: "9100002", address: "0xcafe0002" };

  test("notesText injects exactly P and Q", () => {
    const notes = notesText(p, q, "approval-1");
    expect([...notes.matchAll(/tandem (?:close|look) (\S+?)`/g)].map((match) => match[1])).toEqual(["9100001", "9100002"]);
    expect(notes).toContain("approval-1");
  });

  test("handoff.json decides the runner and the real-turn bound", () => {
    expect(parseHandoff(undefined)).toMatchObject({ present: false, runWaitPropagatesExit: false });
    expect(agentAvailability(parseHandoff(undefined), null).available).toBe(false);
    const measured = parseHandoff({ run_wait_propagates_exit: true, real_turn: { available: true, first_turn_ms: 50_000 } });
    expect(agentAvailability(measured, "sid")).toEqual({ available: true, session: "sid", turnBoundMs: 150_000 });
    expect(agentAvailability(parseHandoff({ real_turn: { available: true, first_turn_ms: 1000 } }), "sid")).toEqual({ available: true, session: "sid", turnBoundMs: 120_000 });
    expect(agentAvailability(measured, null).available).toBe(false);
  });

  test("the owner call fills call_form and escapes the id for Lua", () => {
    const form = '(function() o.<name>(<args>) return hl.dsp.exec_cmd("true") end)()';
    expect(ownerCallExpression(form, "tandem_give_id", "9100001")).toBe('(function() o.tandem_give_id("9100001") return hl.dsp.exec_cmd("true") end)()');
    expect(ownerCallExpression(form, "tandem_give_id", '1") os.exit() --')).toContain('o.tandem_give_id("1\\") os.exit() --")');
    expect(() => ownerCallExpression("o.x()", "tandem_stop")).toThrow();
  });

  test("ownerCall dispatches the call_form expression once", async () => {
    await ownerCall("tandem_give_id", "9100001").catch(() => undefined);
    expect(hypr.dispatches.map((sent) => sent.expression)).toEqual([
      '(function() o.tandem_give_id("9100001") return hl.dsp.exec_cmd("true") end)()',
    ]);
  });

  test("say's own delivery caption does not end the agent's turn; the agent's done caption does", () => {
    const at = "2026-12-19T18:49:26.549Z";
    expect(agentDone({ text: HANDED_CAPTION, ts: "2026-12-19T18:49:29.312Z", done: true }, at)).toBe(false);
    expect(agentDone({ text: "摘要完成", ts: "2026-12-19T18:49:41.000Z", done: true }, at)).toBe(true);
    expect(agentDone({ text: "摘要完成", ts: "2026-12-19T18:49:20.000Z", done: true }, at)).toBe(false);
    expect(agentDone({ text: "摘要中", ts: "2026-12-19T18:49:41.000Z", done: false }, at)).toBe(false);
  });

  test("strayTargets passes the agent's caption and the scratch hand-off and flags every other non-canary target", () => {
    const record = (kind: string, target: NonNullable<JournalRecord["target"]>): JournalRecord => ({ v: 1, t_wall: "", t_mono_ns: "1", pid: 1, kind, ctl_epoch: 1, target });
    const passed = [
      record("caption.set", { length: 2, sha256: digest("完成").sha256 }),
      record("handoff.block", { session_id: "scratch", block_id: "b" }),
      record("action.applied", { stable_id: p.stableId }),
    ];
    expect(strayTargets({ journal: passed, audit: [] }, [p.stableId], "scratch")).toEqual([]);
    const flagged = [
      record("action.applied", { con_id: 7, pid: 99 }),
      record("action.refused", { stable_id: "other" }),
      record("handoff.block", { session_id: "session:other", block_id: "b" }),
    ];
    expect(strayTargets({ journal: flagged, audit: [] }, [p.stableId], "scratch")).toHaveLength(flagged.length);
  });

  test("the scratch session id is read from rex new's multi-line JSON", () => {
    const printed = JSON.stringify({ session_id: "session:01a2", initial_windows: [{ window_id: "window:01a3", block_ids: ["block:01a4"], revision: 1 }] }, null, 2);
    expect(createdSessionId(`${printed}\n`)).toBe("session:01a2");
    expect(createdSessionId('{\n  "initial_windows": []\n}\n')).toBeNull();
    expect(createdSessionId("Error: no server\n")).toBeNull();
  });

  test("--out picks the results file", () => {
    expect(parseOut([], "/repo")).toBe(join("/repo", DEFAULT_OUT));
    expect(parseOut(["--out", "x.json"], "/repo")).toBe(resolve("x.json"));
    expect(parseOut(["--bogus"], "/repo")).toBeNull();
  });
});
