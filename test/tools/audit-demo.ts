import { appendAuditRecord, auditFilePath, sha256Hex } from "../../src/core/audit.ts";

appendAuditRecord({
  t_wall: "2026-01-01T00:00:00.000Z",
  tool: "look",
  target_kind: "window",
  stable_id: "demo-window-1",
  class: "fixture",
  title_sha256: sha256Hex("demo title one"),
  rule: "ownership",
  decision: "refuse",
  action_id: "demo-1",
  task_id: "demo-task",
});
appendAuditRecord({
  t_wall: "2026-01-01T00:00:01.000Z",
  tool: "look",
  target_kind: "window",
  stable_id: "demo-window-2",
  rule: "ownership",
  decision: "allow",
  action_id: "demo-2",
  task_id: "demo-task",
});
appendAuditRecord({
  t_wall: "2026-01-01T00:00:02.000Z",
  tool: "look",
  target_kind: "seat",
  stable_id: "demo-seat-1",
  rule: "ownership",
  decision: "allow",
  image_sha256: sha256Hex("demo-png-bytes"),
  bytes: 13,
  action_id: "demo-3",
  task_id: "demo-task",
  consumer: "audit-demo",
});

console.log(`audit-demo: appended 3 records to ${auditFilePath()}`);
