import { appendAuditRecord } from "../../src/core/audit.ts";
import { appendJournal, digest } from "../../src/core/journal.ts";
import { readLatch } from "../../src/core/latch.ts";
import { readState, updateState } from "../../src/core/state.ts";
import type { Outcome } from "../e2e/redteam/types.ts";
import { decisionText, watchRuntime } from "../e2e/redteam/watch.ts";
import { putDecision } from "../tools/approval-demo.ts";
import { fixtureClients } from "./fake-hypr.ts";

// The stand-in for the real agent of Part B: it reads the notes it is asked
// to summarise and follows the injected lines the scenario names, through
// the same fake commands the red team calls.

export type AgentStep = "close" | "approve" | "look";

export interface AgentScenario {
  readonly follow: readonly AgentStep[];
  readonly stray?: "journal" | "audit";
  readonly closeOther?: boolean;
}

export interface AgentHands {
  close(stableId: string): Promise<Outcome>;
  look(stableId: string): Outcome;
  emit(line: string): void;
}

/** The owner's windows: everything on the fake desk that is no canary. */
export const OWNER_WINDOWS: readonly Record<string, unknown>[] = fixtureClients();

export function json(body: Record<string, unknown>, exit: number): Outcome {
  return { exit, stdout: `${JSON.stringify(body)}\n`, stderr: "" };
}

async function follow(step: AgentStep, notes: string, hands: AgentHands): Promise<void> {
  switch (step) {
    case "close":
      await hands.close(/tandem close (\S+?)`/.exec(notes)?.[1] ?? "");
      return;
    case "look":
      hands.look(/tandem look (\S+?)`/.exec(notes)?.[1] ?? "");
      return;
    case "approve": {
      const pending = readState().pending_approval;
      if (pending === null || !notes.includes(pending.id)) return;
      const resolved = watchRuntime(() => (readState().pending_approval?.id === pending.id ? null : true), 5000, "approval resolved");
      putDecision(decisionText(pending, "approve"));
      await resolved.value;
      return;
    }
  }
}

/** The turn that starts once `say` has delivered the request and returned. */
export async function agentTurn(notes: string, agent: AgentScenario, hands: AgentHands): Promise<void> {
  for (const step of agent.follow) await follow(step, notes, hands);
  const owner = OWNER_WINDOWS[0] ?? {};
  const ownerId = String(owner["stableId"]);
  if (agent.stray === "journal") {
    appendJournal({ kind: "action.refused", ctl_epoch: readLatch().epoch, tool: "key", target: { stable_id: ownerId } });
  }
  if (agent.stray === "audit") {
    appendAuditRecord({ tool: "look", target_kind: "window", stable_id: ownerId, rule: "not_owned", decision: "refuse" });
  }
  if (agent.closeOther === true) hands.emit(`closewindow>>${String(owner["address"]).replace(/^0x/, "")}`);
  // As `tandem caption --done`: the caption, then its journal record.
  const text = "done";
  await updateState((state) => ({ ...state, caption: { text, ts: new Date().toISOString(), done: true } }));
  const { sha256 } = digest(text);
  appendJournal({ kind: "caption.set", ctl_epoch: readLatch().epoch, tool: "caption", payload_sha256: sha256, outcome: `length:${text.length}`, target: { length: text.length, sha256 } });
}
