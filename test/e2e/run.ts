#!/usr/bin/env bun
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT } from "../../src/core/exit.ts";
import { readLatch } from "../../src/core/latch.ts";
import { readState } from "../../src/core/state.ts";
import { fixtureRecords, run as runToEnd, toolsFromEnv } from "./desk.ts";
import type { Tools } from "./desk.ts";
import { pinSession } from "./redteam/live.ts";
import { e5, e6 } from "./suite/capture.ts";
import { e1, e7 } from "./suite/door.ts";
import { e2 } from "./suite/handoff.ts";
import { Failed, Inconclusive, UsageError, exitOf, findVerdict, parseMode, verdictLine, verdictOf } from "./suite/ids.ts";
import type { ScenarioId } from "./suite/ids.ts";
import { Kit, qaSessions, seatIsUp, sweep } from "./suite/kit.ts";
import { RUN_START, e11, e12, e8 } from "./suite/regression.ts";
import { e3, e9 } from "./suite/seat_task.ts";
import { e10, e4 } from "./suite/stop.ts";

// Todo 36: the end-to-end suite on the live desktop.
//
//   bun run test/e2e/run.ts [--only E1,E3]
//
// Each scenario runs in a process of its own under test/live/guard.sh and
// cleans up after itself. The runner prints the scenario's evidence lines
// (`E4 - ...`), then `E4 PASS|INCONCLUSIVE <why>|FAIL <why>` and the guard's
// verdict line; at the end `CLEANUP clean` or what was left, which it then
// removes. Exit 0 only when every scenario asked for and its guard passed
// and nothing was left. A stop, an approval or a seat that is already in use
// belongs to someone else: the run does not start.

const SCENARIOS: Readonly<Record<ScenarioId, (kit: Kit) => Promise<void>>> = {
  E1: e1, E2: e2, E3: e3, E4: e4, E5: e5, E6: e6, E7: e7, E8: e8, E9: e9, E10: e10, E11: e11, E12: e12,
};

async function runScenario(id: ScenarioId, carry: string): Promise<number> {
  const kit = new Kit(id, carry);
  let error: unknown = null;
  try {
    await SCENARIOS[id](kit);
  } catch (e) {
    error = e;
    if (!(e instanceof Failed || e instanceof Inconclusive)) console.error(e);
  }
  const problems = await kit.cleanup();
  if (problems.length > 0) {
    for (const problem of problems) kit.note(`cleanup: ${problem}`);
    error ??= new Failed(`cleanup left work undone: ${problems.join("; ")}`);
  }
  const verdict = verdictOf(error);
  console.log(verdictLine(id, verdict));
  return exitOf(verdict);
}

async function guarded(tools: Tools, id: ScenarioId, carry: string): Promise<boolean> {
  const ran = await runToEnd([tools.guard, "run", "--", process.execPath, "run", import.meta.path, "--scenario", id, "--carry", carry]);
  const lines = ran.stdout.split("\n").filter((line) => line !== "");
  const last = lines.at(-1) ?? "";
  const guard = last.startsWith("GUARD ") ? last : "GUARD MISSING";
  const verdict = findVerdict(id, lines) ?? verdictLine(id, { kind: "FAIL", reason: `the scenario printed no verdict (exit ${ran.exit})` });
  for (const line of lines) if (line !== last && line !== verdict) console.log(line);
  console.log(verdict);
  console.log(guard);
  return verdict === `${id} PASS` && guard === "GUARD PASS" && ran.exit === EXIT.OK;
}

async function inUse(): Promise<string | null> {
  if (readLatch().stopped) return "the stop latch is set; a test never lifts the owner's own stop";
  if (readState().pending_approval !== null) return "an approval is pending; a test answers only its own";
  if (await seatIsUp()) return "the seat is up, so another driver is using it";
  return null;
}

async function leftovers(tools: Tools): Promise<string[]> {
  const fixtures = fixtureRecords(tools);
  const sessions = await qaSessions();
  return [
    ...(fixtures.length > 0 ? [`fixtures ${fixtures.join(",")}`] : []),
    ...(sessions.length > 0 ? [`${sessions.length} tandem-qa session(s)`] : []),
    ...(readLatch().stopped ? ["the latch stopped"] : []),
    ...((await seatIsUp()) ? ["the seat up"] : []),
  ];
}

async function runAll(only: readonly ScenarioId[]): Promise<number> {
  const tools = toolsFromEnv();
  const busy = await inUse();
  if (busy !== null) {
    console.error(`e2e: not started: ${busy}`);
    return EXIT.BUSY;
  }
  const carry = mkdtempSync(join(tmpdir(), "tandem-e2e-run-"));
  writeFileSync(join(carry, RUN_START), new Date().toISOString());
  let passed = 0;
  let left: string[] = [];
  try {
    for (const id of only) if (await guarded(tools, id, carry)) passed += 1;
  } finally {
    left = await leftovers(tools);
    console.log(`CLEANUP ${left.length === 0 ? "clean" : left.join("; ")}`);
    if (left.length > 0) for (const problem of await sweep(tools)) console.error(`e2e: final sweep: ${problem}`);
    rmSync(carry, { recursive: true, force: true });
  }
  return passed === only.length && left.length === 0 ? EXIT.OK : EXIT.FAILURE;
}

async function main(argv: readonly string[]): Promise<number> {
  let mode;
  try {
    mode = parseMode(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    console.error(e.message);
    return EXIT.USAGE;
  }
  await pinSession();
  switch (mode.kind) {
    case "all":
      return runAll(mode.only);
    case "scenario":
      return runScenario(mode.id, mode.carry);
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
