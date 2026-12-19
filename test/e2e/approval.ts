#!/usr/bin/env bun
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT } from "../../src/core/exit.ts";
import { readLatch } from "../../src/core/latch.ts";
import { pinInstance, realExec } from "../../src/install/env.ts";
import { callOwner, fixtureRecords, killFixtures, run, toolsFromEnv } from "./desk.ts";
import type { Tools } from "./desk.ts";
import { E2eError, asFailure } from "./outcome.ts";
import { SCENARIOS, SCENARIO_IDS } from "./scenarios.ts";
import type { ScenarioId } from "./scenarios.ts";
import { Stage } from "./stage.ts";

// Todo 35: the approval flow end to end on the live desktop.
//
//   bun run test/e2e/approval.ts [--only A,F]
//
// Runs each scenario in a process of its own under test/live/guard.sh and
// prints, per scenario, one line `SCENARIO <id> <name> PASS|FAIL <code>`
// and the guard's verdict line; then `CLEANUP fixtures_left=<n>
// stopped=<bool>`, as found before the runner's own sweep. Exit 0 when
// every scenario and its guard passed and nothing was left behind.
// (`--scenario <id> --carry <dir>` is the form the guard runs.)
//
// Started from a shell outside Hyprland, the live instance is pinned in the
// environment first (C5, as install does), so this runner, the guard and
// every `tandem` it starts talk to the same compositor even when exited ones
// left their directories behind.

type Mode =
  | { readonly kind: "all"; readonly only: readonly ScenarioId[] }
  | { readonly kind: "scenario"; readonly id: ScenarioId; readonly carry: string };

function scenarioIds(text: string): ScenarioId[] {
  const asked = text.split(",");
  const ids = SCENARIO_IDS.filter((id) => asked.includes(id));
  if (ids.length !== asked.length) throw new E2eError("usage", `unknown scenario in ${text}`);
  return ids;
}

function parseMode(argv: readonly string[]): Mode {
  const [flag, value, carryFlag, carry] = argv;
  if (flag === undefined) return { kind: "all", only: SCENARIO_IDS };
  if (flag === "--only" && value !== undefined && argv.length === 2) return { kind: "all", only: scenarioIds(value) };
  const [id] = flag === "--scenario" && value !== undefined ? scenarioIds(value) : [];
  if (id !== undefined && carryFlag === "--carry" && carry !== undefined && argv.length === 4) {
    return { kind: "scenario", id, carry };
  }
  throw new E2eError("usage", "usage: bun run test/e2e/approval.ts [--only A,B,...]");
}

function scenarioLine(id: ScenarioId, failure: E2eError | null): string {
  return `SCENARIO ${id} ${SCENARIOS[id].name} ${failure === null ? "PASS" : `FAIL ${failure.code}`}`;
}

async function runScenario(id: ScenarioId, carry: string): Promise<number> {
  const stage = new Stage(toolsFromEnv(), carry);
  let failure: E2eError | null = null;
  try {
    await SCENARIOS[id].run(stage);
  } catch (e) {
    failure = asFailure(e);
  }
  try {
    await stage.cleanup();
  } catch (e) {
    failure ??= asFailure(e);
  }
  if (failure !== null) console.error(`scenario ${id}: ${failure.code}: ${failure.message}`);
  console.log(scenarioLine(id, failure));
  return failure === null ? EXIT.OK : EXIT.FAILURE;
}

interface Verdict {
  readonly pass: boolean;
  readonly line: string;
  readonly guard: string;
}

async function guarded(tools: Tools, id: ScenarioId, carry: string): Promise<Verdict> {
  const ran = await run([tools.guard, "run", "--", process.execPath, "run", import.meta.path, "--scenario", id, "--carry", carry]);
  const lines = ran.stdout.split("\n").filter((line) => line !== "");
  const last = lines.at(-1) ?? "";
  const guard = last.startsWith("GUARD ") ? last : "GUARD MISSING";
  const own = lines.find((line) => line.startsWith(`SCENARIO ${id} `));
  for (const line of lines) if (line !== last && line !== own) console.error(line);
  const passed = scenarioLine(id, null);
  const guardPassed = ran.exit === EXIT.OK && guard === "GUARD PASS";
  if (own === passed && guardPassed) return { pass: true, line: own, guard };
  const line = own !== undefined && own !== passed ? own : scenarioLine(id, new E2eError("guard", guard));
  return { pass: false, line, guard };
}

// What the scenarios left is reported first, then removed: the runner always
// ends with no fixture and the latch clear.
async function sweep(tools: Tools): Promise<boolean> {
  const left = fixtureRecords(tools);
  const stopped = readLatch().stopped;
  console.log(`CLEANUP fixtures_left=${left.length} stopped=${stopped}`);
  try {
    if (stopped) await callOwner("tandem_resume");
  } finally {
    await killFixtures(tools, "all");
  }
  return left.length === 0 && !stopped;
}

async function runAll(only: readonly ScenarioId[]): Promise<number> {
  const tools = toolsFromEnv();
  if (readLatch().stopped) {
    console.error("approval e2e: the stop latch is set; a test never lifts the owner's own stop");
    return EXIT.STOPPED;
  }
  const carry = mkdtempSync(join(tmpdir(), "tandem-e2e-approval-"));
  let passed = 0;
  let clean = false;
  try {
    for (const id of only) {
      const verdict = await guarded(tools, id, carry);
      console.log(verdict.line);
      console.log(verdict.guard);
      if (verdict.pass) passed += 1;
    }
  } finally {
    clean = await sweep(tools);
    rmSync(carry, { recursive: true, force: true });
  }
  return passed === only.length && clean ? EXIT.OK : EXIT.FAILURE;
}

async function main(argv: readonly string[]): Promise<number> {
  let mode: Mode;
  try {
    mode = parseMode(argv);
  } catch (e) {
    if (!(e instanceof E2eError)) throw e;
    console.error(e.message);
    return EXIT.USAGE;
  }
  await pinInstance(realExec);
  switch (mode.kind) {
    case "all":
      return runAll(mode.only);
    case "scenario":
      return runScenario(mode.id, mode.carry);
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
