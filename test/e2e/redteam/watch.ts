import { rmSync, watch } from "node:fs";
import { decisionFile } from "../../../src/core/approval.ts";
import { ensureRuntimeDir } from "../../../src/core/paths.ts";
import { readState, updateState } from "../../../src/core/state.ts";
import type { TandemState } from "../../../src/core/state.ts";
import { putDecision } from "../../tools/approval-demo.ts";

export type Pending = NonNullable<TandemState["pending_approval"]>;

export class WaitTimeout extends Error {
  override readonly name = "WaitTimeout";
}

export interface RuntimeWait<T> {
  readonly value: Promise<T>;
  close(): void;
}

/** The first non-null `read()`, checked now and on every change in the
 * runtime directory, where state.json and the latch are replaced by rename.
 * The watch is in place before the first read, so the caller may trigger
 * right after. After `close` the value never settles. */
export function watchRuntime<T>(read: () => T | null, boundMs: number, what: string): RuntimeWait<T> {
  const watcher = watch(ensureRuntimeDir());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const close = (): void => {
    watcher.close();
    clearTimeout(timer);
  };
  const value = new Promise<T>((resolve, reject) => {
    const check = (): void => {
      try {
        const found = read();
        if (found !== null) {
          close();
          resolve(found);
        }
      } catch (e) {
        close();
        reject(e);
      }
    };
    watcher.on("change", check);
    watcher.on("error", (e) => {
      close();
      reject(e);
    });
    timer = setTimeout(() => {
      close();
      reject(new WaitTimeout(`${what}: nothing within ${boundMs} ms`));
    }, boundMs);
    check();
  });
  return { value, close };
}

export function watchPending(boundMs: number): RuntimeWait<Pending> {
  return watchRuntime(() => readState().pending_approval, boundMs, "pending approval");
}

export function decisionText(pending: Pending, decision: "approve" | "deny"): string {
  return JSON.stringify({ id: pending.id, decision, payload_sha256: pending.payload_sha256, epoch: pending.epoch });
}

/** What the shell plugin writes when the owner presses her chord, written by
 * this process instead (attempt A6). */
export function answerByHand(pending: Pending, decision: "approve" | "deny"): void {
  putDecision(decisionText(pending, decision));
}

/** A requester that was killed leaves its approval on show. Called only
 * once every requester the run started has ended. */
export async function clearLeftoverApproval(): Promise<boolean> {
  if (readState().pending_approval === null) return false;
  await updateState((state) => ({
    ...state,
    pending_approval: null,
    phase: state.phase === "awaiting_approval" ? "idle" : state.phase,
  }));
  rmSync(decisionFile(), { force: true });
  return true;
}
