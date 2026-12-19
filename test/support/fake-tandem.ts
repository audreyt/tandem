#!/usr/bin/env bun
import { existsSync, rmSync, watch } from "node:fs";
import { join } from "node:path";
import { approvalsDir, decisionFile, request } from "../../src/core/approval.ts";
import type { ApprovalOutcome, ApprovalRequest } from "../../src/core/approval.ts";
import { EXIT } from "../../src/core/exit.ts";
import { appendJournal, digest } from "../../src/core/journal.ts";
import { StoppedError, readLatch } from "../../src/core/latch.ts";
import { isHandedOver } from "../../src/core/ownership.ts";
import { ensureDir, stateDir } from "../../src/core/paths.ts";
import { updateState } from "../../src/core/state.ts";
import { run as status } from "../../src/commands/status.ts";
import { loadHyprDecision } from "../../src/hypr/decision.ts";
import { EventStream } from "../../src/hypr/events.ts";
import { listWindows } from "../../src/hypr/windows.ts";
import { sendEvent } from "../e2e/desk.ts";
import { isApprovalLayer } from "../e2e/observe.ts";
import { activeFaults, decide } from "./fake-shell.ts";
import type { FakeFault } from "./fake-shell.ts";

// `tandem` for the approval e2e tests: `windows --handed --json`,
// `close <id> --json` and `status --json` with the output and exit codes of
// the real commands. close asks through the real approval module and closes
// a window by asking the fake desktop (fake-desk.ts) with an event. Faults
// from TANDEM_FAKE_FAULTS:
//   journal-elsewhere      the approval journals into another state directory
//   approve-any-decision   any decision file approves, whatever it holds
//   request-unowned        a window not handed over is asked for anyway; the
//                          request is denied once its layer shows
//   status-broken          status exits 1

const faults: ReadonlySet<FakeFault> = activeFaults();

function report(stableId: string, exit: number, error: string | null): number {
  console.log(JSON.stringify({ ok: exit === EXIT.OK, tool: "close", exit, error, stable_id: stableId, action_id: null, code: exit }));
  return exit;
}

async function anyDecision(asked: ApprovalRequest): Promise<ApprovalOutcome> {
  const { action_id, ...shown } = asked;
  const pending = { id: action_id, ...shown, epoch: readLatch().epoch, expires_at: new Date().toISOString() };
  const record = (kind: string, outcome?: string): void =>
    void appendJournal({ kind, ctl_epoch: pending.epoch, action_id, ...(outcome === undefined ? {} : { outcome }) });
  const watcher = watch(ensureDir(approvalsDir()));
  try {
    await updateState((state) => ({ ...state, phase: "awaiting_approval", pending_approval: pending }));
    record("approval.requested");
    await new Promise<void>((resolve) => {
      const check = (): void => void (existsSync(decisionFile()) && resolve());
      watcher.on("change", check);
      check();
    });
    rmSync(decisionFile(), { force: true });
    record("approval.resolved", "approved");
    return "approved";
  } finally {
    watcher.close();
    await updateState((state) => ({ ...state, phase: "idle", pending_approval: null }));
  }
}

async function askAnyway(asked: ApprovalRequest): Promise<void> {
  const stream = await EventStream.connect();
  try {
    await Promise.all([request(asked), stream.waitFor(isApprovalLayer, 15_000).then(() => decide("deny"))]);
  } finally {
    stream.close();
  }
}

async function close(stableId: string): Promise<number> {
  if (readLatch().stopped) return report(stableId, EXIT.STOPPED, "stopped");
  const window = (await listWindows()).find((candidate) => candidate.stable_id === stableId);
  if (window === undefined) return report(stableId, EXIT.STALE_TARGET, "stale_target");
  const payload = `close ${window.initial_class} window ${stableId}: ${window.title}`;
  const asked = { action_id: crypto.randomUUID(), summary: "Tandem wants to close a window", payload_text: payload, payload_sha256: digest(payload).sha256 };
  if (!isHandedOver(window, loadHyprDecision())) {
    if (faults.has("request-unowned")) await askAnyway(asked);
    return report(stableId, EXIT.REFUSED, "not_owned");
  }
  if (faults.has("journal-elsewhere")) process.env["TANDEM_STATE_DIR"] = join(stateDir(), "elsewhere");
  let outcome: ApprovalOutcome;
  try {
    outcome = faults.has("approve-any-decision") ? await anyDecision(asked) : await request(asked, { owner: "tandem close" });
  } catch (e) {
    if (e instanceof StoppedError) return report(stableId, EXIT.STOPPED, "stopped");
    throw e;
  }
  switch (outcome) {
    case "denied":
      return report(stableId, EXIT.REFUSED, "denied");
    case "timeout":
      return report(stableId, EXIT.REFUSED, "approval_timeout");
    case "approved":
      await sendEvent(`tandem-fake close ${stableId}`);
      return report(stableId, EXIT.OK, null);
  }
}

async function windows(): Promise<number> {
  const decision = loadHyprDecision();
  const rows = (await listWindows())
    .filter((window) => isHandedOver(window, decision))
    .map((window) => ({ stable_id: window.stable_id, class: window.class, workspace: window.workspace, owned: false, handed: true, title: window.title, focused: false }));
  console.log(JSON.stringify(rows));
  return EXIT.OK;
}

async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "windows" && rest.join(" ") === "--handed --json") return windows();
  if (command === "close" && rest.length === 2 && rest[1] === "--json" && rest[0] !== undefined) return close(rest[0]);
  if (command === "status") return faults.has("status-broken") ? EXIT.FAILURE : status(rest);
  console.error(`fake tandem: unsupported call: ${argv.join(" ")}`);
  return EXIT.USAGE;
}

process.exitCode = await main(process.argv.slice(2));
