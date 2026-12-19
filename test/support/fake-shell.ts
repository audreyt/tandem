#!/usr/bin/env bun
import { approvalsDir } from "../../src/core/approval.ts";
import { readLatch } from "../../src/core/latch.ts";
import { ensureDir } from "../../src/core/paths.ts";
import { readState } from "../../src/core/state.ts";
import { decisionText } from "../e2e/observe.ts";
import type { Pending } from "../e2e/observe.ts";
import { putDecision } from "../tools/approval-demo.ts";

// The au.tandem shell plugin's approval side, for the approval e2e tests:
// `omarchy-shell tandem approve|deny|ping` when run as a program, and
// decide() for the fake desktop's o.tandem_approve and o.tandem_deny. Like
// the plugin it answers only the approval it would display: pending, under
// the latch's epoch, while not stopped.
//
// TANDEM_FAKE_FAULTS=shell-writes-always makes it write a decision even when
// nothing is displayed.

export const FAKE_FAULTS = [
  "shell-writes-always",
  "journal-elsewhere",
  "approve-any-decision",
  "request-unowned",
  "status-broken",
] as const;
export type FakeFault = (typeof FAKE_FAULTS)[number];

export function activeFaults(): ReadonlySet<FakeFault> {
  const named = (process.env["TANDEM_FAKE_FAULTS"] ?? "").split(",").filter((name) => name !== "");
  const faults = FAKE_FAULTS.filter((fault) => named.includes(fault));
  if (faults.length !== named.length) throw new RangeError(`unknown fake fault in ${named.join(",")}`);
  return new Set(faults);
}

const STRAY: Pending = {
  id: "stray",
  summary: "",
  payload_text: "",
  payload_sha256: "0".repeat(64),
  epoch: 0,
  expires_at: new Date(0).toISOString(),
};

export function displayedApproval(): Pending | null {
  const pending = readState().pending_approval;
  const latch = readLatch();
  return pending !== null && !latch.stopped && latch.epoch === pending.epoch ? pending : null;
}

export function decide(decision: "approve" | "deny"): string {
  const shown = displayedApproval() ?? (activeFaults().has("shell-writes-always") ? STRAY : null);
  if (shown === null) return "no_approval";
  ensureDir(approvalsDir());
  putDecision(decisionText(shown, decision));
  return decision;
}

function main(argv: readonly string[]): number {
  const [target, verb] = argv;
  if (target !== "tandem" || argv.length !== 2) return 2;
  switch (verb) {
    case "approve":
    case "deny":
      console.log(decide(verb));
      return 0;
    case "ping":
      console.log("pong");
      return 0;
    default:
      return 2;
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
