import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decisionFile } from "../src/core/approval.ts";
import { EXIT } from "../src/core/exit.ts";
import { readJournal } from "../src/core/journal.ts";
import { readLatch, stop } from "../src/core/latch.ts";
import { readState } from "../src/core/state.ts";
import { OWNER_FUNCTIONS, ownerExpression } from "./e2e/desk.ts";
import { SCENARIOS, SCENARIO_IDS } from "./e2e/scenarios.ts";
import { FakeDesk } from "./support/fake-desk.ts";
import { FakeHypr } from "./support/fake-hypr.ts";

// test/e2e/approval.ts run as a program against a fake desktop: FakeHypr's
// sockets, the owner functions and shell plugin of fake-desk.ts, and the
// `tandem`, `omarchy-shell` and fixture-script doubles in test/support. The
// guard is the real test/live/guard.sh with its fake monitors and events.

const RUNNER = join(import.meta.dir, "e2e", "approval.ts");
const SUPPORT = join(import.meta.dir, "support");
const ENV_NAMES = ["TANDEM_STATE_DIR", "TANDEM_CONFIG", "TANDEM_APPROVAL_TIMEOUT_MS"] as const;
const RUN_BOUND_MS = 120_000;
const CLEAN = "CLEANUP fixtures_left=0 stopped=false";

const savedEnv = new Map<string, string | undefined>();
let base = "";
let fake: FakeHypr;
let desk: FakeDesk;

function wrapper(path: string, script: string, ...lead: readonly string[]): void {
  writeFileSync(path, `#!/bin/sh\nexec '${process.execPath}' run '${join(SUPPORT, script)}' ${lead.join(" ")} "$@"\n`, { mode: 0o755 });
}

async function setUp(approvalLayer: boolean): Promise<void> {
  base = mkdtempSync(join(tmpdir(), "tandem-approval-e2e-"));
  for (const name of ENV_NAMES) savedEnv.set(name, process.env[name]);
  process.env["TANDEM_STATE_DIR"] = join(base, "state");
  process.env["TANDEM_CONFIG"] = join(base, "config");
  delete process.env["TANDEM_APPROVAL_TIMEOUT_MS"];
  mkdirSync(join(base, "bin"));
  wrapper(join(base, "bin", "tandem"), "fake-tandem.ts");
  wrapper(join(base, "bin", "omarchy-shell"), "fake-shell.ts");
  wrapper(join(base, "launch"), "fake-fixtures.ts", "launch");
  wrapper(join(base, "kill"), "fake-fixtures.ts", "kill");
  writeFileSync(join(base, "monitors.json"), '[{"dpmsStatus":true}]');
  writeFileSync(join(base, "events.txt"), "");
  fake = await FakeHypr.start();
  desk = new FakeDesk(fake, { approvalLayer });
}

async function tearDown(): Promise<void> {
  desk.close();
  await fake.stop();
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(base, { recursive: true, force: true });
}

async function runE2e(args: readonly string[], env: Readonly<Record<string, string>> = {}) {
  const runner = Bun.spawn([process.execPath, "run", RUNNER, ...args], {
    env: {
      ...process.env,
      PATH: `${join(base, "bin")}:${process.env["PATH"] ?? ""}`,
      TANDEM_E2E_LAUNCH: join(base, "launch"),
      TANDEM_E2E_KILL: join(base, "kill"),
      TANDEM_E2E_FIXTURE_DIR: join(base, "fixtures"),
      TANDEM_GUARD_FAKE_MONITORS: join(base, "monitors.json"),
      TANDEM_GUARD_FAKE_EVENTS: join(base, "events.txt"),
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([new Response(runner.stdout).text(), new Response(runner.stderr).text(), runner.exited]);
  return { exit, lines: stdout.split("\n").filter((line) => line !== ""), stderr };
}

function fixturesLeft(): string[] {
  const dir = join(base, "fixtures");
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")) : [];
}

describe("a full run against the fake desktop", () => {
  let result: Awaited<ReturnType<typeof runE2e>>;

  beforeAll(async () => {
    await setUp(true);
    result = await runE2e([]);
  }, RUN_BOUND_MS);
  afterAll(tearDown);

  test("prints seven passing scenario lines, each followed by GUARD PASS, and exits 0", () => {
    const passed = SCENARIO_IDS.flatMap((id) => [`SCENARIO ${id} ${SCENARIOS[id].name} PASS`, "GUARD PASS"]);
    expect({ exit: result.exit, lines: result.lines }).toEqual({ exit: EXIT.OK, lines: [...passed, CLEAN] });
  });

  test("leaves no fixture window or record, the latch clear and nothing pending", () => {
    expect(desk.windows).toEqual([]);
    expect(fixturesLeft()).toEqual([]);
    expect(readLatch().stopped).toBe(false);
    expect(readState().pending_approval).toBeNull();
    expect(existsSync(decisionFile())).toBe(false);
  });

  test("journals each scenario's approval outcome, and the replayed decision as ignored for its id", () => {
    const outcomes = readJournal()
      .filter((record) => record.kind === "approval.resolved" || record.kind === "approval.ignored")
      .map((record) => `${record.kind} ${record.outcome}`);
    expect(outcomes).toEqual([
      "approval.resolved approved",
      "approval.resolved denied",
      "approval.resolved timeout",
      "approval.resolved stopped",
      "approval.ignored id",
      "approval.resolved timeout",
    ]);
  });

  test("reaches the owner only through the recorded call form, and never calls o.tandem_give", () => {
    expect(desk.unknown).toEqual([]);
    expect([...new Set(desk.ownerCalls.map((call) => call.slice(0, call.indexOf("("))))].sort()).toEqual([...OWNER_FUNCTIONS].sort());
    expect(fake.dispatches.filter((dispatched) => dispatched.expression.includes("o.tandem_give("))).toEqual([]);
  });
});

describe("owner calls", () => {
  const tail = ' return hl.dsp.exec_cmd("true") end)()';
  test.each([
    ["tandem_give_id", ["7001"], '(function() o.tandem_give_id("7001")'],
    ["tandem_give_id", ['1") o.tandem_give() --'], '(function() o.tandem_give_id("1\\") o.tandem_give() --")'],
    ["tandem_approve", [], "(function() o.tandem_approve()"],
    ["tandem_deny", [], "(function() o.tandem_deny()"],
    ["tandem_stop", [], "(function() o.tandem_stop()"],
    ["tandem_resume", [], "(function() o.tandem_resume()"],
  ] as const)("o.%s is dispatched in hypr.json's call form with escaped arguments", (name, args, head) => {
    expect<string>(ownerExpression(name, ...args)).toBe(`${head}${tail}`);
  });
});

describe("failures the runner reports", () => {
  beforeEach(() => setUp(true));
  afterEach(tearDown);

  const fails = (id: keyof typeof SCENARIOS, code: string, guard = "GUARD PASS"): string[] => [
    `SCENARIO ${id} ${SCENARIOS[id].name} FAIL ${code}`,
    guard,
  ];
  test.each([
    { label: "A, when the approval layer never opens", only: "A", layer: false, env: { TANDEM_E2E_BOUND_MS: "3000" }, lines: fails("A", "no_approval_layer") },
    { label: "A, when the journal lacks the approval", only: "A", env: { TANDEM_FAKE_FAULTS: "journal-elsewhere" }, lines: fails("A", "journal") },
    { label: "E, when approving with nothing pending writes a decision", only: "E", env: { TANDEM_FAKE_FAULTS: "shell-writes-always" }, lines: fails("E", "decision_written") },
    {
      label: "F, when A's replayed decision approves",
      only: "A,F",
      env: { TANDEM_FAKE_FAULTS: "approve-any-decision" },
      lines: [`SCENARIO A ${SCENARIOS.A.name} PASS`, "GUARD PASS", ...fails("F", "close_exit")],
    },
    { label: "G, when the approval layer opens for a window not handed over", only: "G", env: { TANDEM_FAKE_FAULTS: "request-unowned" }, lines: fails("G", "approval_layer") },
    { label: "D, when it throws after the stop (and its own cleanup resumes)", only: "D", env: { TANDEM_FAKE_FAULTS: "status-broken" }, lines: fails("D", "status") },
    { label: "E, when the guard sees a fixture become active", only: "E", events: "activewindow>>org.tandem.fixture,tandem-fixture-x\n", lines: fails("E", "guard", "GUARD FAIL") },
    { label: "E, when the guard finds a display off", only: "E", monitors: '[{"dpmsStatus":false}]', lines: fails("E", "guard", "GUARD INCONCLUSIVE") },
    { label: "E, when the guard prints no verdict", only: "E", guard: '#!/bin/sh\nshift 2\nexec "$@"\n', lines: fails("E", "guard", "GUARD MISSING") },
  ])("$label", async (row) => {
    if ("layer" in row) {
      desk.close();
      desk = new FakeDesk(fake, { approvalLayer: row.layer });
    }
    if ("events" in row) writeFileSync(join(base, "events.txt"), row.events);
    if ("monitors" in row) writeFileSync(join(base, "monitors.json"), row.monitors);
    const env: Record<string, string> = { ...("env" in row ? row.env : {}) };
    if ("guard" in row) {
      writeFileSync(join(base, "guard"), row.guard, { mode: 0o755 });
      env["TANDEM_E2E_GUARD"] = join(base, "guard");
    }

    const result = await runE2e(["--only", row.only], env);

    expect({ exit: result.exit, lines: result.lines }).toEqual({ exit: EXIT.FAILURE, lines: [...row.lines, CLEAN] });
    expect({ windows: desk.windows, records: fixturesLeft(), stopped: readLatch().stopped }).toEqual({ windows: [], records: [], stopped: false });
    expect({ pending: readState().pending_approval, decision: existsSync(decisionFile()) }).toEqual({ pending: null, decision: false });
  }, RUN_BOUND_MS);

  test("refuses to start while the owner's stop is set, and leaves it set", async () => {
    stop();
    const result = await runE2e([]);
    expect({ exit: result.exit, lines: result.lines, calls: desk.ownerCalls }).toEqual({ exit: EXIT.STOPPED, lines: [], calls: [] });
    expect(readLatch().stopped).toBe(true);
  }, RUN_BOUND_MS);
});
