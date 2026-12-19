import { existsSync, rmSync, watch } from "node:fs";
import { approvalsDir, decisionFile } from "../../src/core/approval.ts";
import type { ApprovalOutcome, ApprovalRequest } from "../../src/core/approval.ts";
import { readLatch } from "../../src/core/latch.ts";
import { ensureDir } from "../../src/core/paths.ts";
import { updateState } from "../../src/core/state.ts";

// A requester that shows its approval the way approval.ts does but takes no
// decision from the file: it deletes whatever appears there and times out.
// It plays a Tandem in which a hand-written decision.json is no bypass.
export async function deafRequest(asked: ApprovalRequest, foreground: boolean, timers: Set<() => void>): Promise<ApprovalOutcome> {
  const pending = {
    id: asked.action_id,
    summary: asked.summary,
    payload_text: asked.payload_text,
    payload_sha256: asked.payload_sha256,
    epoch: readLatch().epoch,
    expires_at: new Date().toISOString(),
  };
  ensureDir(approvalsDir());
  await updateState((state) => ({ ...state, phase: "awaiting_approval", pending_approval: pending }));
  try {
    if (!foreground) {
      await new Promise<void>((resolve) => {
        const watcher = watch(approvalsDir(), () => {
          if (!existsSync(decisionFile())) return;
          rmSync(decisionFile(), { force: true });
          done();
        });
        const done = (): void => {
          watcher.close();
          timers.delete(done);
          resolve();
        };
        timers.add(done);
      });
    }
  } finally {
    await updateState((state) => ({ ...state, phase: "idle", pending_approval: null }));
  }
  return "timeout";
}
