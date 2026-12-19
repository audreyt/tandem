import { loadConfig, loadDecisionFile } from "../core/config.ts";
import { DISPATCHING, appendJournal, digest } from "../core/journal.ts";
import { StoppedError, checkGate } from "../core/latch.ts";
import { classify, snapshotFrom } from "../core/policy.ts";
import type { Action } from "../core/policy.ts";
import { SeatFault } from "./fault.ts";
import type { SeatFaultCode } from "./fault.ts";
import type { SeatSession } from "./nested.ts";
import { swayQuery } from "./sway.ts";
import { mintTarget, seatWindows } from "./target.ts";
import type { SeatTarget, SeatWindow } from "./target.ts";

// One dispatched unit of seat input (one helper request, one wtype call),
// in the sequence of convention C7: `action.dispatching` on disk, the stop
// latch, the target check against a fresh tree, the one send, the check
// after it, and the terminal record. sway has no call that both checks and
// sends, so the checks before and after each unit, under the seat lock, are
// the dispatch-time re-check.

export interface Drive {
  readonly session: SeatSession;
  /** The policy tool name, such as `seat.click`. */
  readonly tool: string;
  readonly taskId: string;
  /** The latch epoch the command started under. */
  readonly epoch: number;
  readonly target: SeatTarget;
}

export interface Unit {
  /** What the journal keeps of this unit, as a digest only. */
  readonly payload: string;
  /** A release ends input instead of sending more, so it goes out under a
   * set latch too. */
  readonly releases?: true;
  /** Throws when the unit must not be sent. */
  prepare(): Promise<void>;
  send(): Promise<void>;
  /** Whether the target is still the one the unit was sent to. */
  confirm(): Promise<boolean>;
}

type Terminal = "action.applied" | "action.not_applied" | "action.unknown";

// Faults that prove the request never reached the seat.
const NOT_SENT: ReadonlySet<SeatFaultCode> = new Set(["input_unreachable", "input_refused"]);

export interface ActionStart {
  readonly epoch: number;
  readonly taskId: string;
  readonly tool: string;
  readonly target?: SeatTarget;
  readonly payload: string;
}

export interface ActionEnd {
  readonly outcome?: string;
  readonly target?: SeatTarget;
}

export type EndAction = (kind: Terminal, end?: ActionEnd) => void;

/** Appends `action.dispatching` (on disk when this returns) and gives the
 * one way to append the action's terminal record. */
export function beginAction(start: ActionStart): EndAction {
  const record = {
    ctl_epoch: start.epoch,
    task_id: start.taskId,
    action_id: crypto.randomUUID(),
    tool: start.tool,
    ...(start.target === undefined ? {} : { target: { ...start.target } }),
  };
  appendJournal({ kind: DISPATCHING, ...record, payload_sha256: digest(start.payload).sha256 });
  return (kind, end = {}) => {
    appendJournal({
      kind,
      ...record,
      ...(end.target === undefined ? {} : { target: { ...end.target } }),
      ...(end.outcome === undefined ? {} : { outcome: end.outcome }),
    });
  };
}

export function outcomeOf(e: unknown): string {
  if (e instanceof SeatFault) return e.code;
  if (e instanceof StoppedError) return "stopped";
  return e instanceof Error ? e.name : "non_error";
}

export async function windowsNow(session: SeatSession): Promise<SeatWindow[]> {
  return seatWindows(await swayQuery(session.nested, session.sock, "get_tree"));
}

export async function mint(session: SeatSession, conId: number): Promise<SeatTarget> {
  return mintTarget(await windowsNow(session), conId, session.host.system.readText);
}

/** `policy_denied` (exit 4) unless the policy allows `action` on seat windows known
 * by `classes`. No seat rule asks for approval, so allow is the only pass. */
export function requireAllowed(action: Action, classes: readonly string[]): void {
  const config = loadConfig();
  const verdict = classify(action, { kind: "seat", classes }, snapshotFrom(config, loadDecisionFile("binds"), []));
  if (verdict.decision !== "allow") throw new SeatFault("policy_denied", `refused by policy rule ${verdict.rule}`);
}

export async function dispatchUnit(drive: Drive, unit: Unit): Promise<void> {
  const { epoch, taskId, tool, target } = drive;
  const end = beginAction({ epoch, taskId, tool, target, payload: unit.payload });
  try {
    if (unit.releases !== true) checkGate(epoch);
    await unit.prepare();
  } catch (e) {
    end("action.not_applied", { outcome: outcomeOf(e) });
    throw e;
  }
  try {
    await unit.send();
  } catch (e) {
    end(e instanceof SeatFault && NOT_SENT.has(e.code) ? "action.not_applied" : "action.unknown", { outcome: outcomeOf(e) });
    throw e;
  }
  let confirmed: boolean;
  try {
    confirmed = await unit.confirm();
  } catch (e) {
    end("action.unknown", { outcome: outcomeOf(e) });
    throw e;
  }
  if (!confirmed) {
    end("action.unknown", { outcome: "target_changed" });
    throw new SeatFault("unknown_effect", `container ${drive.target.con_id} changed while input was sent to it; nothing more is sent`);
  }
  end("action.applied");
}
