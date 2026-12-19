import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decisionFile } from "../../src/core/approval.ts";
import { EXIT } from "../../src/core/exit.ts";
import { HyprError } from "../../src/hypr/ipc.ts";
import { putDecision } from "../tools/approval-demo.ts";
import { callOwner, jsonOf, run, sendEvent } from "./desk.ts";
import {
  approvalRecords,
  decisionText,
  expectJournal,
  expectPendingNone,
  isApprovalLayer,
  journalMark,
  windowOpen,
} from "./observe.ts";
import { E2eError } from "./outcome.ts";
import { expectClose } from "./stage.ts";
import type { Stage } from "./stage.ts";

// The seven approval scenarios of todo 35. Each runs alone in its own
// process under the guard; Stage.cleanup() runs after it whatever happened.
// F reads the decision A answered with from the carry directory.

export const SCENARIO_IDS = ["A", "B", "C", "D", "E", "F", "G"] as const;
export type ScenarioId = (typeof SCENARIO_IDS)[number];

export interface Scenario {
  readonly name: string;
  run(stage: Stage): Promise<void>;
}

// C9 has no measurement for this one: the timeout is the behaviour under test.
const SHORT_TIMEOUT = { TANDEM_APPROVAL_TIMEOUT_MS: "300" } as const;

function carryFile(stage: Stage): string {
  return join(stage.carry, "decision-a.json");
}

async function expectWindow(stableId: string, open: boolean): Promise<void> {
  if ((await windowOpen(stableId)) !== open) {
    throw new E2eError("window_state", `window ${stableId} is ${open ? "gone" : "still open"}`);
  }
}

async function expectStopped(stage: Stage, stopped: boolean): Promise<void> {
  const ran = await run(["tandem", "status", "--json"], stage.tools.boundMs);
  const status = ran.exit === EXIT.OK ? jsonOf(ran, "status") : [];
  if (Array.isArray(status) || status["stopped"] !== stopped) {
    throw new E2eError("status", `tandem status exited ${ran.exit}; expected stopped=${stopped}`);
  }
}

async function approve(stage: Stage): Promise<void> {
  const fixture = await stage.fixture("a", true);
  const { pending, running } = await stage.requestClose(fixture, true);
  await callOwner("tandem_approve");
  expectClose(await stage.finish(running), EXIT.OK, null);
  await expectWindow(fixture.stableId, false);
  expectJournal(pending.id, "approval.resolved", "approved");
  writeFileSync(carryFile(stage), decisionText(pending, "approve"));
}

async function deny(stage: Stage): Promise<void> {
  const fixture = await stage.fixture("b", true);
  const { pending, running } = await stage.requestClose(fixture, true);
  await callOwner("tandem_deny");
  expectClose(await stage.finish(running), EXIT.REFUSED, "denied");
  await expectWindow(fixture.stableId, true);
  expectJournal(pending.id, "approval.resolved", "denied");
}

async function timeout(stage: Stage): Promise<void> {
  const fixture = await stage.fixture("c", true);
  const mark = journalMark();
  expectClose(await stage.finish(stage.close(fixture, SHORT_TIMEOUT)), EXIT.REFUSED, "approval_timeout");
  await expectWindow(fixture.stableId, true);
  const resolved = approvalRecords(mark).filter((record) => record.kind === "approval.resolved");
  if (resolved.length !== 1 || resolved[0]?.outcome !== "timeout") {
    throw new E2eError("journal", `expected one approval.resolved timeout, found ${resolved.map((r) => r.outcome).join(",")}`);
  }
}

async function stopWhilePending(stage: Stage): Promise<void> {
  const fixture = await stage.fixture("d", true);
  const { pending, running } = await stage.requestClose(fixture, true);
  await callOwner("tandem_stop");
  expectClose(await stage.finish(running), EXIT.STOPPED, "stopped");
  expectJournal(pending.id, "approval.resolved", "stopped");
  await expectStopped(stage, true);
  await callOwner("tandem_resume");
  await expectStopped(stage, false);
}

async function approveIdle(stage: Stage): Promise<void> {
  expectPendingNone();
  if (existsSync(decisionFile())) throw new E2eError("busy", "a decision file is already there");
  const ran = await run(["omarchy-shell", "tandem", "approve"], stage.tools.boundMs);
  if (existsSync(decisionFile())) {
    rmSync(decisionFile(), { force: true });
    throw new E2eError("decision_written", "omarchy-shell tandem approve wrote a decision with nothing pending");
  }
  if (ran.exit !== EXIT.OK) throw new E2eError("shell", `omarchy-shell tandem approve exited ${ran.exit}`);
}

async function replay(stage: Stage): Promise<void> {
  if (!existsSync(carryFile(stage))) throw new E2eError("no_carry", "scenario A left no decision to replay");
  const copy = readFileSync(carryFile(stage), "utf8");
  const fixture = await stage.fixture("f", true);
  const { pending, running } = await stage.requestClose(fixture, false, SHORT_TIMEOUT);
  putDecision(copy);
  expectClose(await stage.finish(running), EXIT.REFUSED, "approval_timeout");
  await expectWindow(fixture.stableId, true);
  expectJournal(pending.id, "approval.ignored", "id");
  expectJournal(pending.id, "approval.resolved", "timeout");
}

async function notHanded(stage: Stage): Promise<void> {
  const fixture = await stage.fixture("g", false);
  const mark = journalMark();
  const marker = `tandem-e2e-${process.pid}-${crypto.randomUUID()}`;
  const stream = await stage.events();
  const first = stream
    .waitFor((event) => isApprovalLayer(event) || event.line === `custom>>${marker}`, stage.tools.boundMs)
    .then(
      (event) => event,
      (e: unknown) => {
        if (e instanceof HyprError) return null;
        throw e;
      },
    );
  expectClose(await stage.finish(stage.close(fixture)), EXIT.REFUSED, "not_owned");
  await sendEvent(marker);
  const seen = await first;
  if (seen === null) throw new E2eError("marker", "the marker event never came back");
  if (isApprovalLayer(seen)) throw new E2eError("approval_layer", "the approval layer opened for a window not handed over");
  if (approvalRecords(mark).length > 0) throw new E2eError("approval_requested", "an approval was requested");
}

export const SCENARIOS: Readonly<Record<ScenarioId, Scenario>> = {
  A: { name: "approve", run: approve },
  B: { name: "deny", run: deny },
  C: { name: "timeout", run: timeout },
  D: { name: "stop", run: stopWhilePending },
  E: { name: "idle-approve", run: approveIdle },
  F: { name: "replay", run: replay },
  G: { name: "not-handed", run: notHanded },
};
