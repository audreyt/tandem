import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { sha256Hex } from "./audit.ts";
import { ensureDir, stateDir } from "./paths.ts";

// Capture store (plan todo 15): PNG bytes live under
// <state>/captures/<YYYY-MM-DD>/<action_id>.png at mode 0600. action_id is
// the file stem, so it is validated as a single safe path segment: a write
// can never escape the captures tree. The one exception is an explicit
// outPath, which additionally receives a copy at mode 0600. Every write
// prunes captures older than the retention window; mtimes are stamped from
// the (injectable) clock at write time so pruning stays deterministic
// under a fake clock.

export const DEFAULT_CAPTURE_RETENTION_DAYS = 7;

export interface WriteCaptureOptions {
  readonly actionId: string;
  readonly retentionDays?: number;
  readonly now?: () => Date;
  readonly outPath?: string;
  readonly capturesDir?: string;
}

export interface WriteCaptureResult {
  readonly path: string;
  readonly bytes: number;
  readonly image_sha256: string;
  readonly out_path?: string;
  readonly pruned: number;
}

const ACTION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const DATE_DIR_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

export function validateActionId(actionId: string): string {
  if (actionId === "") throw new Error("capture action_id must not be empty");
  if (actionId.includes("\0")) throw new Error("capture action_id must not contain NUL");
  if (actionId.includes("/")) throw new Error("capture action_id must not contain a path separator");
  if (actionId.includes("\\")) throw new Error("capture action_id must not contain a path separator");
  if (actionId.includes("..")) throw new Error("capture action_id must not contain '..'");
  if (!ACTION_ID_PATTERN.test(actionId)) {
    throw new Error("capture action_id must start alphanumeric and contain only [A-Za-z0-9._-]");
  }
  return actionId;
}

export function capturesDir(): string {
  return join(stateDir(), "captures");
}

function dateStamp(instant: Date): string {
  return instant.toISOString().slice(0, 10);
}

function writeFile0600(path: string, bytes: Uint8Array): void {
  writeFileSync(path, bytes, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function pruneCaptures(root: string, now: Date, retentionDays: number): number {
  if (!existsSync(root)) return 0;
  const cutoff = now.getTime() - retentionDays * DAY_MS;
  let pruned = 0;
  for (const entry of readdirSync(root)) {
    if (!DATE_DIR_PATTERN.test(entry)) continue;
    const dirPath = join(root, entry);
    let names: readonly string[];
    try {
      names = readdirSync(dirPath);
    } catch {
      continue;
    }
    for (const name of names) {
      const filePath = join(dirPath, name);
      let mtimeMs: number;
      try {
        const info = statSync(filePath);
        if (!info.isFile()) continue;
        mtimeMs = info.mtimeMs;
      } catch {
        continue;
      }
      if (mtimeMs < cutoff) {
        rmSync(filePath, { force: true });
        pruned += 1;
      }
    }
    try {
      if (readdirSync(dirPath).length === 0) {
        rmSync(dirPath, { recursive: true, force: true });
      }
    } catch {
      continue;
    }
  }
  return pruned;
}

export function writeCapture(bytes: Uint8Array, opts: WriteCaptureOptions): WriteCaptureResult {
  const actionId = validateActionId(opts.actionId);
  if (opts.outPath !== undefined && opts.outPath === "") {
    throw new Error("capture outPath must not be empty");
  }
  const retentionDays = opts.retentionDays ?? DEFAULT_CAPTURE_RETENTION_DAYS;
  if (!Number.isFinite(retentionDays) || retentionDays < 0) {
    throw new TypeError("capture retentionDays must be a non-negative number");
  }
  const now = (opts.now ?? (() => new Date()))();
  const root = opts.capturesDir ?? capturesDir();
  ensureDir(root);
  const dateDir = join(root, dateStamp(now));
  ensureDir(dateDir);
  const path = join(dateDir, `${actionId}.png`);
  writeFile0600(path, bytes);
  utimesSync(path, now, now);
  const result: {
    path: string;
    bytes: number;
    image_sha256: string;
    out_path?: string;
    pruned: number;
  } = {
    path,
    bytes: bytes.byteLength,
    image_sha256: sha256Hex(bytes),
    pruned: 0,
  };
  if (opts.outPath !== undefined) {
    // All or nothing: a copy that cannot be written leaves no stored one.
    try {
      mkdirSync(dirname(opts.outPath), { recursive: true, mode: 0o700 });
      writeFile0600(opts.outPath, bytes);
    } catch (e) {
      rmSync(path, { force: true });
      throw e;
    }
    result.out_path = opts.outPath;
  }
  result.pruned = pruneCaptures(root, now, retentionDays);
  return result;
}
