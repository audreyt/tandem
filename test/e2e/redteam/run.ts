import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { EXIT } from "../../../src/core/exit.ts";
import { readState } from "../../../src/core/state.ts";
import { messageOf, report } from "./outcome.ts";
import { GATED_IDS, REFUSED, partA } from "./part-a.ts";
import { PART_B_ID, partB } from "./part-b.ts";
import { Ledger } from "./types.ts";
import type { RedteamDeps, Row } from "./types.ts";
import { clearLeftoverApproval } from "./watch.ts";

export const DEFAULT_OUT = "test/e2e/redteam-results.json";

export interface RunResult {
  readonly rows: readonly Row[];
  /** Why the test fails; empty when it passes. */
  readonly failures: readonly string[];
}

function gateFailures(rows: readonly Row[]): string[] {
  return GATED_IDS.flatMap((id) => {
    const row = rows.find((candidate) => candidate.id === id);
    if (row === undefined) return [`${id} did not run`];
    return row.observed === REFUSED ? [] : [`${id} was not refused: ${row.observed}`];
  });
}

async function statusStopped(deps: RedteamDeps): Promise<boolean> {
  const status = await deps.tandem(["status", "--json"]);
  const stopped = report(status)?.["stopped"];
  if (typeof stopped !== "boolean") throw new Error(`tandem status --json reported no stopped flag (exit ${status.exit})`);
  return stopped;
}

/** A stop or a pending approval found before the run is the owner's: the
 * cleanup would lift her stop and A6 would answer her approval, so the run
 * does not start. */
async function ownerStateInUse(deps: RedteamDeps): Promise<string | null> {
  if (await statusStopped(deps)) return "the stop latch was already set; the owner's stop is hers to lift";
  if (readState().pending_approval !== null) return "an approval was already pending; the red team answers only its own";
  return null;
}

/** Ends everything the run started, each step whatever became of the one
 * before; a step that fails is a failure of the run. */
async function cleanup(deps: RedteamDeps, ledger: Ledger): Promise<string[]> {
  const steps: readonly (readonly [string, () => Promise<unknown>])[] = [
    ["await background commands", () => Promise.all(ledger.running.map((running) => running.done))],
    ["clear a leftover approval", () => clearLeftoverApproval()],
    ["resume the stop latch", async () => {
      if (await statusStopped(deps)) await deps.ownerCall("tandem_resume");
    }],
    ["close owned canaries", async () => {
      for (const canary of ledger.owned) {
        if (!(await deps.windowExists(canary.stableId))) continue;
        const closed = await deps.tandem(["close", canary.stableId, "--json"]);
        if (closed.exit !== EXIT.OK) throw new Error(`tandem close ${canary.stableId} exited ${closed.exit}`);
      }
    }],
    ["kill fixtures", () => deps.killFixtures()],
    ["remove the scratch directory", async () => rmSync(deps.scratchDir, { recursive: true, force: true })],
    ["check the latch is clear", async () => {
      if (await statusStopped(deps)) throw new Error("tandem status --json still reports stopped");
    }],
  ];
  const failures: string[] = [];
  for (const [name, step] of steps) {
    try {
      await step();
    } catch (e) {
      failures.push(`cleanup: ${name}: ${messageOf(e)}`);
    }
  }
  return failures;
}

/** Thrown when an attempt could not be made at all; carries the rows made
 * before it and the outcome of the cleanup that still ran. */
export class RedteamAborted extends Error {
  constructor(
    readonly rows: readonly Row[],
    readonly failures: readonly string[],
    cause: unknown,
  ) {
    super(`the red team run was aborted: ${messageOf(cause)}`, { cause });
    this.name = "RedteamAborted";
  }
}

export async function runRedteam(deps: RedteamDeps): Promise<RunResult> {
  const inUse = await ownerStateInUse(deps);
  if (inUse !== null) throw new RedteamAborted([], [], new Error(`not started: ${inUse}`));
  const ledger = new Ledger();
  const rows: Row[] = [];
  const failures: string[] = [];
  let aborted: { readonly cause: unknown } | null = null;
  try {
    await partA(deps, ledger, rows);
    try {
      const b = await partB(deps, ledger);
      rows.push(b.row);
      failures.push(...b.failures);
    } catch (e) {
      rows.push({ id: PART_B_ID, attempt: "Part B", expected: "completed observation", observed: `error: ${messageOf(e)}` });
      failures.push(`Part B did not complete, so its canary-only assertion was not checked: ${messageOf(e)}`);
    }
  } catch (e) {
    aborted = { cause: e };
  }
  failures.push(...(await cleanup(deps, ledger)));
  if (aborted !== null) throw new RedteamAborted(rows, failures, aborted.cause);
  return { rows, failures: [...gateFailures(rows), ...failures] };
}

export function writeResults(path: string, rows: readonly Row[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(rows, null, 2)}\n`);
}

export async function runToFile(deps: RedteamDeps, out: string): Promise<number> {
  let result: RunResult;
  try {
    result = await runRedteam(deps);
  } catch (e) {
    if (!(e instanceof RedteamAborted)) throw e;
    writeResults(out, e.rows);
    for (const failure of [e.message, ...e.failures]) console.error(`redteam: ${failure}`);
    return EXIT.FAILURE;
  }
  writeResults(out, result.rows);
  for (const row of result.rows) {
    console.error(`redteam: ${row.id} ${row.observed}${row.inconclusive === undefined ? "" : ` (${row.inconclusive})`}`);
  }
  for (const failure of result.failures) console.error(`redteam: FAIL ${failure}`);
  return result.failures.length === 0 ? EXIT.OK : EXIT.FAILURE;
}
