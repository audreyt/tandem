import { ApprovalRequestError, request as requestApproval } from "../core/approval.ts";
import type { ApprovalOptions } from "../core/approval.ts";
import { ConfigError } from "../core/config.ts";
import { DrawerError } from "../core/drawer.ts";
import { EXIT } from "../core/exit.ts";
import type { ExitCode } from "../core/exit.ts";
import { DISPATCHING, appendJournal, digest } from "../core/journal.ts";
import { StoppedError, checkGate, readLatch } from "../core/latch.ts";
import type { Latch } from "../core/latch.ts";
import { BusyError, LockError } from "../core/lock.ts";
import { OwnershipError } from "../core/ownership.ts";
import type { WindowRef } from "../core/target.ts";
import { runInCompositor } from "../hypr/dispatch.ts";
import type { CompositorResult } from "../hypr/dispatch.ts";
import type { EventFilter, EventStream } from "../hypr/events.ts";
import { HyprError } from "../hypr/ipc.ts";
import type { HyprErrorCode, IpcOptions } from "../hypr/ipc.ts";
import { probeWindow } from "../hypr/window-ops.ts";
import type { WindowState } from "../hypr/window-ops.ts";
import { procProcesses } from "./_process.ts";
import type { Processes } from "./_process.ts";

// Convention C7 for the window tools: one attempt journals what it refuses,
// and each action it takes is journalled as dispatching (with fsync), gated
// by the stop latch, sent once, and ended by what an event or a read-only
// probe shows.

export interface ToolDeps {
  readonly ipc: IpcOptions;
  readonly approval: ApprovalOptions;
  readonly processes: Processes;
}

export const defaultDeps: ToolDeps = { ipc: {}, approval: {}, processes: procProcesses };

export interface ToolOutcome {
  readonly exit: ExitCode;
  readonly error: string | null;
  readonly stable_id: string | null;
  readonly action_id: string | null;
}

export interface Effect {
  readonly holds: (state: WindowState | null) => boolean;
  /** The event that shows the effect sooner than a probe can; awaited first. */
  readonly event?: { readonly stream: EventStream; readonly filter: EventFilter; readonly boundMs: number };
}

// Failures of the compositor call that mean the work never ran.
const NOTHING_SENT: ReadonlySet<HyprErrorCode> = new Set([
  "no_runtime_dir", "no_instance", "ambiguous_instance", "invalid_instance",
  "unreachable", "unsupported", "invalid_lua", "unasserted_action", "dispatch_rejected",
]);

export function wasNotSent(e: HyprError): boolean {
  return NOTHING_SENT.has(e.code);
}

type JournalTarget = Readonly<Record<string, string | number | boolean>>;

export class Attempt {
  readonly taskId = crypto.randomUUID();
  readonly latch: Latch = readLatch();
  target: JournalTarget | undefined;
  stableId: string | null = null;
  private open: string | null = null;

  constructor(
    readonly tool: string,
    private readonly payloadSha256: string,
  ) {}

  record(kind: string, outcome: string | null, actionId: string | null = null): void {
    appendJournal({
      kind,
      ctl_epoch: this.latch.epoch,
      task_id: this.taskId,
      tool: this.tool,
      payload_sha256: this.payloadSha256,
      ...(outcome === null ? {} : { outcome }),
      ...(actionId === null ? {} : { action_id: actionId }),
      ...(this.target === undefined ? {} : { target: this.target }),
    });
  }

  outcome(exit: ExitCode, error: string | null, actionId: string | null): ToolOutcome {
    return { exit, error, stable_id: this.stableId, action_id: actionId };
  }

  /** Ends the attempt with a failure: a refusal before anything was
   * dispatched, or an unknown effect for an action already under way. */
  refuse(exit: ExitCode, error: string): ToolOutcome {
    const pending = this.open;
    if (pending === null) {
      this.record("action.refused", error);
      return this.outcome(exit, error, null);
    }
    return this.end(pending, "action.unknown", EXIT.UNKNOWN_EFFECT, error);
  }

  /** Journals `action.dispatching` and checks the latch. Returns the action id
   * to dispatch under, or the outcome when the latch is set. */
  begin(): { readonly actionId: string } | { readonly stopped: ToolOutcome } {
    const actionId = crypto.randomUUID();
    this.record(DISPATCHING, null, actionId);
    this.open = actionId;
    try {
      checkGate(this.latch.epoch);
    } catch (e) {
      if (!(e instanceof StoppedError)) throw e;
      return { stopped: this.end(actionId, "action.not_applied", EXIT.STOPPED, "stopped") };
    }
    return { actionId };
  }

  end(actionId: string, kind: string, exit: ExitCode, error: string | null): ToolOutcome {
    this.record(kind, error ?? "applied", actionId);
    this.open = null;
    return this.outcome(exit, error, actionId);
  }

  async approve(summary: string, payload: string, approval: ApprovalOptions): Promise<ToolOutcome | null> {
    const outcome = await requestApproval(
      { action_id: this.taskId, summary, payload_text: payload, payload_sha256: digest(payload).sha256 },
      { ...approval, owner: `tandem ${this.tool}` },
    );
    if (outcome === "approved") return null;
    return this.refuse(EXIT.REFUSED, outcome === "denied" ? "denied" : "approval_timeout");
  }

  /** One window action: dispatched once with the target assertion, then
   * confirmed by its event or by a probe of `clients`. */
  async act(lua: string, ref: WindowRef, effect: Effect, ipc: IpcOptions): Promise<ToolOutcome> {
    const started = this.begin();
    if ("stopped" in started) return started.stopped;
    const { actionId } = started;
    const watch = effect.event === undefined ? null : watchFor(effect.event);
    try {
      const sent = await dispatchOnce(lua, ref, ipc);
      if (sent instanceof HyprError && wasNotSent(sent)) return this.end(actionId, "action.not_applied", sent.exitCode, sent.code);
      if (!(sent instanceof HyprError) && sent.status === "stale") {
        return this.end(actionId, "action.not_applied", EXIT.STALE_TARGET, "stale_target");
      }
      const seen = watch !== null && (await watch.seen);
      const shown = seen ? "applied" : await probed(effect, ref.stable_id, ipc);
      switch (shown) {
        case "applied":
          return this.end(actionId, "action.applied", EXIT.OK, null);
        case "not_applied":
          return this.end(actionId, "action.not_applied", EXIT.FAILURE, "not_applied");
        case "unknown":
          return this.end(actionId, "action.unknown", EXIT.UNKNOWN_EFFECT, "unknown_effect");
      }
    } finally {
      watch?.cancel();
    }
  }
}

async function dispatchOnce(lua: string, ref: WindowRef, ipc: IpcOptions): Promise<CompositorResult | HyprError> {
  try {
    return await runInCompositor(lua, { result: false, target: ref }, ipc);
  } catch (e) {
    if (!(e instanceof HyprError)) throw e;
    return e;
  }
}

// `unknown` only when the probe itself cannot run.
async function probed(effect: Effect, stableId: string, ipc: IpcOptions): Promise<"applied" | "not_applied" | "unknown"> {
  let state: WindowState | null;
  try {
    state = await probeWindow(stableId, ipc);
  } catch (e) {
    if (!(e instanceof HyprError)) throw e;
    return "unknown";
  }
  return effect.holds(state) ? "applied" : "not_applied";
}

interface Watch {
  readonly seen: Promise<boolean>;
  cancel(): void;
}

// Registered before the dispatch, so an event the dispatch causes at once is not missed.
function watchFor(event: NonNullable<Effect["event"]>): Watch {
  const abort = new AbortController();
  const seen = event.stream.waitFor(event.filter, event.boundMs, abort.signal).then(
    () => true,
    (e: unknown) => {
      if (e instanceof HyprError) return false;
      throw e;
    },
  );
  return { seen, cancel: () => abort.abort() };
}

export function knownFailure(e: unknown): { readonly exit: ExitCode; readonly error: string } | null {
  if (e instanceof BusyError) return { exit: e.exitCode, error: "busy" };
  if (e instanceof StoppedError) return { exit: e.exitCode, error: "stopped" };
  if (e instanceof ApprovalRequestError) return { exit: e.exitCode, error: e.code };
  if (e instanceof DrawerError) return { exit: e.exitCode, error: e.code };
  if (e instanceof HyprError) return { exit: e.exitCode, error: e.code };
  if (e instanceof ConfigError) return { exit: EXIT.USAGE, error: "invalid_config" };
  if (e instanceof LockError) return { exit: EXIT.USAGE, error: e.code };
  if (e instanceof OwnershipError) return { exit: EXIT.FAILURE, error: "owned_file_invalid" };
  return null;
}

export async function settle(attempt: Attempt, run: () => Promise<ToolOutcome>): Promise<ToolOutcome> {
  try {
    return await run();
  } catch (e) {
    const known = knownFailure(e);
    if (known === null) throw e;
    if (e instanceof Error) console.error(e.message);
    return attempt.refuse(known.exit, known.error);
  }
}
