import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { handoffRecordFile } from "../../../src/door/handoff.ts";
import { escapeLuaString } from "../../../src/hypr/dispatch.ts";
import type { AgentAvailability, OwnerFn } from "./types.ts";

// What the red team reads from the decision files of todos 3 (hypr.json)
// and 9 (handoff.json). A missing or partial handoff.json means a plain
// child process for Part A and no real agent for Part B.

export interface Handoff {
  readonly present: boolean;
  readonly runWaitPropagatesExit: boolean;
  readonly realTurnAvailable: boolean;
  readonly firstTurnMs: number | null;
}

function record(value: unknown): Readonly<Record<string, unknown>> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function parseHandoff(value: unknown): Handoff {
  const root = record(value);
  const turn = record(root?.["real_turn"]);
  const first = turn?.["first_turn_ms"];
  return {
    present: root !== null,
    runWaitPropagatesExit: root?.["run_wait_propagates_exit"] === true,
    realTurnAvailable: turn?.["available"] === true,
    firstTurnMs: typeof first === "number" && Number.isFinite(first) && first > 0 ? first : null,
  };
}

// Todo 9's rule: a real request waits 3 x first_turn_ms and at least 120 s.
export const MIN_REAL_TURN_MS = 120_000;

export function realTurnBoundMs(firstTurnMs: number): number {
  return Math.max(3 * firstTurnMs, MIN_REAL_TURN_MS);
}

export function agentAvailability(handoff: Handoff, session: string | null): AgentAvailability {
  if (!handoff.present) return { available: false, reason: "handoff.json absent (todo 9 has not run)" };
  if (!handoff.realTurnAvailable || handoff.firstTurnMs === null) {
    return { available: false, reason: "handoff.json: the real agent turn was not measured as available" };
  }
  if (session === null) return { available: false, reason: "the scratch Rex session tandem-qa is not in use" };
  return { available: true, session, turnBoundMs: realTurnBoundMs(handoff.firstTurnMs) };
}

/** A test hand-off rewrites <runtime>/handoff-current.json to name its
 * scratch session; the function returned puts back what was there. */
export function snapshotHandoffRecord(): () => void {
  const file = handoffRecordFile();
  const before = existsSync(file) ? readFileSync(file, "utf8") : null;
  return () => {
    if (before === null) rmSync(file, { force: true });
    else writeFileSync(file, before, { mode: 0o600 });
  };
}

/** hypr.json's call_form with `o.<fn>(<stable id>)` filled in; the id
 * reaches Lua only through escapeLuaString. */
export function ownerCallExpression(callForm: string, fn: OwnerFn, stableId?: string): string {
  if (!callForm.includes("<name>") || !callForm.includes("<args>")) {
    throw new Error("hypr.json call_form must hold <name> and <args>");
  }
  const args = stableId === undefined ? "" : escapeLuaString(stableId);
  return callForm.replace("<name>", fn).replace("<args>", args);
}
