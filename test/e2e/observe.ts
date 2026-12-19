import { watch } from "node:fs";
import { readJournal } from "../../src/core/journal.ts";
import type { JournalRecord } from "../../src/core/journal.ts";
import { ensureRuntimeDir } from "../../src/core/paths.ts";
import { readState } from "../../src/core/state.ts";
import type { TandemState } from "../../src/core/state.ts";
import { monotonicNs } from "../../src/core/timing.ts";
import type { EventFilter } from "../../src/hypr/events.ts";
import { listWindows } from "../../src/hypr/windows.ts";
import { E2eError } from "./outcome.ts";

// What a scenario reads back: the pending approval in state.json, the
// approval layer event, the journal and the window list. All of it is read
// from the same files and sockets the installed Tandem uses.

export type Pending = NonNullable<TandemState["pending_approval"]>;

export const APPROVAL_LAYER = "tandem-approval";

export const isApprovalLayer: EventFilter = (event) =>
  event.kind === "layer_open" && event.namespace === APPROVAL_LAYER;

/** Watches state.json for a pending approval. The watch is in place before
 * the first read, so the request may be started right after this returns. */
export function watchPending(): { readonly seen: Promise<Pending>; close(): void } {
  const watcher = watch(ensureRuntimeDir());
  const seen = new Promise<Pending>((resolve, reject) => {
    const check = (): void => {
      try {
        const pending = readState().pending_approval;
        if (pending !== null) resolve(pending);
      } catch (e) {
        reject(e);
      }
    };
    watcher.on("change", check);
    watcher.on("error", reject);
    check();
  });
  return { seen, close: () => watcher.close() };
}

/** The decision file the shell plugin writes for the approval it displays
 * (Model.decisionFor, then JSON plus a newline). */
export function decisionText(shown: Pending, decision: "approve" | "deny"): string {
  const content = { id: shown.id, decision, payload_sha256: shown.payload_sha256, epoch: shown.epoch };
  return `${JSON.stringify(content)}\n`;
}

export function journalMark(): bigint {
  return monotonicNs();
}

export function approvalRecords(since: bigint): JournalRecord[] {
  return readJournal().filter((record) => record.kind.startsWith("approval.") && BigInt(record.t_mono_ns) > since);
}

export function expectJournal(actionId: string, kind: string, outcome: string): void {
  const found = readJournal().some(
    (record) => record.kind === kind && record.action_id === actionId && record.outcome === outcome,
  );
  if (!found) throw new E2eError("journal", `the journal has no ${kind} ${outcome} for ${actionId}`);
}

export async function windowOpen(stableId: string): Promise<boolean> {
  return (await listWindows()).some((window) => window.stable_id === stableId);
}

export function expectPendingNone(): void {
  if (readState().pending_approval !== null) throw new E2eError("busy", "an approval is already pending");
}
