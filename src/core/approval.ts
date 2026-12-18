import { readFileSync, rmSync, watch } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { EXIT } from "./exit.ts";
import { appendJournal, digest } from "./journal.ts";
import { StoppedError, checkGate, readLatch } from "./latch.ts";
import { acquireLock } from "./lock.ts";
import { ensureDir, runtimeDir } from "./paths.ts";
import { updateState } from "./state.ts";
import type { TandemState } from "./state.ts";

// The approval protocol. A requester shows one pending approval in
// <runtime>/state.json and waits for <runtime>/approvals/decision.json =
// {id, decision: "approve"|"deny", payload_sha256, epoch}. Only the shell
// plugin writes that file, when the owner presses her approve or deny chord;
// it copies id, hash and epoch from the request it is displaying.
//
// Nothing in the TypeScript code writes a decision: there is no command and
// no tool that approves. The protocol guards against a cooperative agent and
// against accidents, not against a program of the same user that writes the
// file itself.

export const PAYLOAD_MAX_CHARS = 400;

export type ApprovalOutcome = "approved" | "denied" | "timeout";

export interface ApprovalRequest {
  readonly action_id: string;
  readonly summary: string;
  /** The exact thing that will happen, in full: the argv, the chord or text
   * to be typed, or the class and title of the window to be closed. */
  readonly payload_text: string;
  /** SHA-256 of the UTF-8 bytes of `payload_text`, as lowercase hex. */
  readonly payload_sha256: string;
}

export interface ApprovalClock {
  now(): Date;
  /** Calls `fire` once after `ms` milliseconds; the result cancels it. */
  after(ms: number, fire: () => void): () => void;
}

export interface ApprovalOptions {
  /** Defaults to `approval.timeout_ms` of the loaded configuration, which
   * TANDEM_APPROVAL_TIMEOUT_MS overrides. */
  readonly timeoutMs?: number;
  readonly clock?: ApprovalClock;
  /** Who is asking, as recorded in the `approval` lock. */
  readonly owner?: string;
}

export class ApprovalRequestError extends Error {
  readonly exitCode = EXIT.REFUSED;

  constructor(
    readonly code: "payload_too_long" | "payload_hash_mismatch",
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "ApprovalRequestError";
  }
}

type Pending = NonNullable<TandemState["pending_approval"]>;
type IgnoredReason = "stale" | "malformed" | "id" | "payload_sha256" | "epoch";

interface Decision {
  readonly id: string;
  readonly decision: "approve" | "deny";
  readonly payload_sha256: string;
  readonly epoch: number;
}

const SYSTEM_CLOCK: ApprovalClock = {
  now: () => new Date(),
  after(ms, fire) {
    const timer = setTimeout(fire, ms);
    return () => clearTimeout(timer);
  },
};

export function approvalsDir(): string {
  return join(runtimeDir(), "approvals");
}

export function decisionFile(): string {
  return join(approvalsDir(), "decision.json");
}

/** A payload is shown to the owner in full or not at all: one that is too
 * long is refused instead of being cut or summarised. */
function assertPayload(asked: ApprovalRequest): void {
  const length = [...asked.payload_text].length;
  if (length > PAYLOAD_MAX_CHARS) {
    throw new ApprovalRequestError("payload_too_long", `the payload is ${length} characters; the limit is ${PAYLOAD_MAX_CHARS}`);
  }
  if (digest(asked.payload_text).sha256 !== asked.payload_sha256) {
    throw new ApprovalRequestError("payload_hash_mismatch", "payload_sha256 is not the hash of payload_text");
  }
}

function record(kind: "requested" | "resolved" | "ignored", pending: Pending, outcome?: string): void {
  appendJournal({
    kind: `approval.${kind}`,
    ctl_epoch: pending.epoch,
    action_id: pending.id,
    payload_sha256: pending.payload_sha256,
    ...(outcome === undefined ? {} : { outcome }),
  });
}

/** The text of decision.json, or null when there is none. Anything at that
 * path that cannot be read as a file is an empty, and so malformed, decision. */
function readDecisionText(): string | null {
  try {
    return readFileSync(decisionFile(), "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? null : "";
  }
}

function parseDecision(text: string): Decision | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const { id, decision, payload_sha256, epoch } = parsed as Record<string, unknown>;
  if (typeof id !== "string" || typeof payload_sha256 !== "string" || typeof epoch !== "number") return null;
  if (decision !== "approve" && decision !== "deny") return null;
  return { id, decision, payload_sha256, epoch };
}

function mismatch(decision: Decision, pending: Pending): IgnoredReason | null {
  if (decision.id !== pending.id) return "id";
  if (decision.payload_sha256 !== pending.payload_sha256) return "payload_sha256";
  if (decision.epoch !== pending.epoch) return "epoch";
  return null;
}

function discard(pending: Pending, reason: IgnoredReason): void {
  rmSync(decisionFile(), { recursive: true, force: true });
  record("ignored", pending, reason);
}

/** Consumes decision.json when there is one. The file is deleted whatever it
 * holds; only a decision for this request, this payload and this epoch is
 * returned, and any other is journalled as ignored. */
function takeDecision(pending: Pending): ApprovalOutcome | null {
  const text = readDecisionText();
  if (text === null) return null;
  const decision = parseDecision(text);
  const reason = decision === null ? "malformed" : mismatch(decision, pending);
  if (decision === null || reason !== null) {
    discard(pending, reason ?? "malformed");
    return null;
  }
  rmSync(decisionFile(), { force: true });
  return decision.decision === "approve" ? "approved" : "denied";
}

/** Waits for a decision, the timeout or a stop. The watches are in place
 * before the first check, so nothing written in between is missed; every
 * event re-reads the latch first, so a stop outranks a decision. */
function awaitDecision(pending: Pending, timeoutMs: number, clock: ApprovalClock): Promise<ApprovalOutcome> {
  return new Promise<ApprovalOutcome>((resolve, reject) => {
    const cancels: (() => void)[] = [];
    let settled = false;
    const settle = (finish: () => void): void => {
      if (settled) return;
      settled = true;
      for (const cancel of cancels) cancel();
      finish();
    };
    const check = (): void => {
      if (settled) return;
      try {
        checkGate(pending.epoch);
        const outcome = takeDecision(pending);
        if (outcome !== null) settle(() => resolve(outcome));
      } catch (e) {
        settle(() => reject(e));
      }
    };
    try {
      for (const dir of [approvalsDir(), runtimeDir()]) {
        const watcher = watch(dir, check);
        cancels.push(() => watcher.close());
        watcher.on("error", (e) => settle(() => reject(e)));
      }
      cancels.push(
        clock.after(timeoutMs, () => {
          check();
          settle(() => resolve("timeout"));
        }),
      );
      check();
    } catch (e) {
      settle(() => reject(e));
    }
  });
}

/** Asks the owner to approve one action and waits for her chord. Returns
 * `approved`, `denied`, or `timeout` (which counts as denied). Throws
 * ApprovalRequestError (exit 4) before anything is written when the payload
 * cannot be shown in full, BusyError (exit 8) while another approval is
 * pending, and StoppedError (exit 6) when the latch is set or its epoch
 * moves while waiting. */
export async function request(asked: ApprovalRequest, opts: ApprovalOptions = {}): Promise<ApprovalOutcome> {
  assertPayload(asked);
  const clock = opts.clock ?? SYSTEM_CLOCK;
  const timeoutMs = opts.timeoutMs ?? loadConfig().approval.timeout_ms;
  const lock = acquireLock("approval", opts.owner ?? "tandem");
  try {
    const latch = readLatch();
    if (latch.stopped) throw new StoppedError(latch, latch.epoch);
    const pending: Pending = {
      id: asked.action_id,
      summary: asked.summary,
      payload_text: asked.payload_text,
      payload_sha256: asked.payload_sha256,
      epoch: latch.epoch,
      expires_at: new Date(clock.now().getTime() + timeoutMs).toISOString(),
    };
    ensureDir(approvalsDir());
    // A decision written before this request was displayed cannot answer it,
    // even when a late chord for an earlier, identical request left it there.
    if (readDecisionText() !== null) discard(pending, "stale");

    let phaseBefore: TandemState["phase"] = "idle";
    await updateState((state) => {
      if (state.phase !== "awaiting_approval") phaseBefore = state.phase;
      return { ...state, phase: "awaiting_approval", pending_approval: pending };
    });
    try {
      record("requested", pending);
      const outcome = await awaitDecision(pending, timeoutMs, clock);
      record("resolved", pending, outcome);
      return outcome;
    } catch (e) {
      if (e instanceof StoppedError) record("resolved", pending, "stopped");
      throw e;
    } finally {
      await updateState((state) => ({
        ...state,
        pending_approval: null,
        phase: state.phase === "awaiting_approval" ? phaseBefore : state.phase,
      }));
    }
  } finally {
    lock.release();
  }
}
