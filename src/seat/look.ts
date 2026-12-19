import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendAuditRecord } from "../core/audit.ts";
import { capturesDir, writeCapture } from "../core/captures.ts";
import { isDeniedClass, loadConfig, loadDecisionFile } from "../core/config.ts";
import type { TandemConfig } from "../core/config.ts";
import { checkGate } from "../core/latch.ts";
import { ensureDir } from "../core/paths.ts";
import { classify, snapshotFrom } from "../core/policy.ts";
import type { Verdict } from "../core/policy.ts";
import { SeatFault } from "./fault.ts";
import type { SeatSession } from "./nested.ts";
import { run } from "./system.ts";
import { mintTarget, namesIn, outputRect, verifyTarget } from "./target.ts";
import type { Rect, SeatWindow } from "./target.ts";
import { windowsNow } from "./unit.ts";

// A still of the seat, taken with grim on the seat's display: the whole
// output, or one container's rectangle. A window of a deny class inside that
// rectangle refuses the capture, both when the tree is read before grim runs
// and when it is read again afterwards, since such a window may have opened
// in between; a refused capture leaves no image anywhere.

const TOOL = "seat.look";
export const LATEST_NAME = "seat-latest.png";

export interface LookRequest {
  readonly conId?: number;
  readonly out?: string;
}

export interface LookResult {
  readonly action_id: string;
  readonly path: string;
  readonly latest: string;
  readonly bytes: number;
  readonly image_sha256: string;
  readonly rect: Rect;
  readonly out_path?: string;
}

function verdictFor(config: TandemConfig, windows: readonly SeatWindow[], rect: Rect, actionId: string): Verdict {
  const names = namesIn(windows, rect);
  const snapshot = snapshotFrom(config, loadDecisionFile("binds"), []);
  const verdict = classify({ kind: "tool", tool: TOOL }, { kind: "seat", classes: names }, snapshot);
  if (verdict.decision === "allow") return verdict;
  const denied = names.find((name) => isDeniedClass(name, config.privacy.deny_classes));
  appendAuditRecord({
    tool: TOOL,
    target_kind: "seat",
    rule: verdict.rule,
    decision: "refuse",
    action_id: actionId,
    ...(denied === undefined ? {} : { class: denied }),
  });
  throw new SeatFault("policy_denied", `the capture is refused by policy rule ${verdict.rule}`);
}

function grimArgv(rect: Rect | null, file: string): string[] {
  const geometry = rect === null ? [] : ["-g", `${rect.x},${rect.y} ${rect.width}x${rect.height}`];
  return ["grim", ...geometry, file];
}

function updateLatest(bytes: Uint8Array): string {
  const latest = join(capturesDir(), LATEST_NAME);
  const temp = `${latest}.${process.pid}.${crypto.randomUUID()}.tmp`;
  writeFileSync(temp, bytes, { mode: 0o600 });
  try {
    renameSync(temp, latest);
  } catch (e) {
    rmSync(temp, { force: true });
    throw e;
  }
  return latest;
}

export async function seatLook(session: SeatSession, request: LookRequest, epoch: number): Promise<LookResult> {
  const config = loadConfig();
  const actionId = `seat-${crypto.randomUUID()}`;
  const before = await windowsNow(session);
  const readText = session.host.system.readText;
  const target = request.conId === undefined ? null : mintTarget(before, request.conId, readText);
  const rect = target === null ? outputRect(session.output) : verifyTarget(before, target, readText).rect;
  verdictFor(config, before, rect, actionId);
  checkGate(epoch);
  const temp = join(ensureDir(session.paths.dir), `look-${actionId}.png`);
  try {
    const ran = await run(session.nested, grimArgv(target === null ? null : rect, temp));
    if (ran.code !== 0) throw new SeatFault("capture_failed", `grim exited ${ran.code}: ${ran.stderr.trim()}`);
    const verdict = verdictFor(config, await windowsNow(session), rect, actionId);
    const bytes = readFileSync(temp);
    const stored = writeCapture(bytes, {
      actionId,
      retentionDays: config.privacy.capture_retention_days,
      ...(request.out === undefined ? {} : { outPath: request.out }),
    });
    const latest = updateLatest(bytes);
    appendAuditRecord({
      tool: TOOL,
      target_kind: "seat",
      rule: verdict.rule,
      decision: "allow",
      action_id: actionId,
      image_sha256: stored.image_sha256,
      bytes: stored.bytes,
      path: stored.path,
    });
    const { path, image_sha256, out_path } = stored;
    return { action_id: actionId, path, latest, bytes: stored.bytes, image_sha256, rect, ...(out_path === undefined ? {} : { out_path }) };
  } finally {
    rmSync(temp, { force: true });
  }
}
