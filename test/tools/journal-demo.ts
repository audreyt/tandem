import { appendJournal, digest } from "../../src/core/journal.ts";
import { createTiming } from "../../src/core/timing.ts";

// Writes four complete actions (dispatching, then a terminal record) into
// the journal under TANDEM_STATE_DIR, each with real monotonic stamps.

const TERMINALS = ["action.applied", "action.applied", "action.not_applied", "action.applied"] as const;

TERMINALS.forEach((terminal, index) => {
  const ids = { task_id: "demo-task", action_id: `demo-action-${index + 1}`, tool: "key", ctl_epoch: 0 };
  const before = createTiming();
  before.stamp("t_intent");
  before.stamp("t_understood");
  before.stamp("t_verify");
  before.stamp("t_gate");
  before.stamp("t_dispatch_call");
  appendJournal({
    ...ids,
    kind: "action.dispatching",
    target: { stable_id: `demo-window-${index + 1}` },
    payload_sha256: digest(`demo payload ${index + 1}`).sha256,
    timing: before.record(),
  });
  const after = createTiming();
  after.stamp("t_dispatch_return");
  after.stamp("t_effect_observed");
  appendJournal({ ...ids, kind: terminal, timing: after.record() });
});
