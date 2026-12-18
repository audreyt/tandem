// allow: SIZE_OK — hash-chain append, verify, lock, and record shape are one indivisible invariant unit; splitting them would scatter the chain contract across files.
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { ensureDir, ensureStateDir, stateDir } from "./paths.ts";

// Hash-chained audit log for capture attempts (plan todo 15, IS-6).
// Every capture attempt, including refusals, appends one NDJSON record to
// <state>/audit.ndjson. Records never carry a clear window title: callers
// store sha256Hex(title) in title_sha256 and sha256Hex(image) in
// image_sha256. hash = sha256(prev + canonicalLine), where canonicalLine is
// JSON with sorted keys and no hash field, so changing any field value
// breaks the chain at that line. Writers serialize through a brief mkdir
// lock whose pid file lets a later writer take over from a dead holder.

export const AUDIT_GENESIS_PREV: string = "0".repeat(64);

export type AuditTargetKind = "window" | "seat";

export interface AuditInput {
  readonly t_wall?: string;
  readonly tool: string;
  readonly target_kind: AuditTargetKind;
  readonly stable_id?: string;
  readonly class?: string;
  readonly title_sha256?: string;
  readonly rule: string;
  readonly decision: string;
  readonly image_sha256?: string;
  readonly bytes?: number;
  readonly path?: string;
  readonly task_id?: string;
  readonly action_id?: string;
  readonly consumer?: string;
}

export interface AuditRecord {
  readonly t_wall: string;
  readonly tool: string;
  readonly target_kind: AuditTargetKind;
  readonly stable_id?: string;
  readonly class?: string;
  readonly title_sha256?: string;
  readonly rule: string;
  readonly decision: string;
  readonly image_sha256?: string;
  readonly bytes?: number;
  readonly path?: string;
  readonly task_id?: string;
  readonly action_id?: string;
  readonly consumer?: string;
  readonly prev: string;
  readonly hash: string;
}

export type VerifyAuditResult =
  | { readonly ok: true; readonly count: number }
  | { readonly ok: false; readonly count: number; readonly badLine: number; readonly reason: string };

export interface AppendAuditOptions {
  readonly filePath?: string;
  readonly now?: () => Date;
}

const OPTIONAL_STRING_FIELDS: readonly string[] = [
  "stable_id",
  "class",
  "title_sha256",
  "image_sha256",
  "path",
  "task_id",
  "action_id",
  "consumer",
];

const ALLOWED_FIELDS: ReadonlySet<string> = new Set([
  "t_wall",
  "tool",
  "target_kind",
  ...OPTIONAL_STRING_FIELDS,
  "rule",
  "decision",
  "bytes",
]);

const LOCK_WAIT_MS = 5_000;
const LOCK_STALE_MS = 2_000;

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

export function auditFilePath(filePath?: string): string {
  return filePath ?? join(stateDir(), "audit.ndjson");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAuditRecord(value: unknown): value is AuditRecord {
  if (!isRecord(value)) return false;
  if (typeof value["t_wall"] !== "string") return false;
  if (typeof value["tool"] !== "string") return false;
  if (value["target_kind"] !== "window" && value["target_kind"] !== "seat") return false;
  if (typeof value["rule"] !== "string") return false;
  if (typeof value["decision"] !== "string") return false;
  if (typeof value["prev"] !== "string") return false;
  if (typeof value["hash"] !== "string") return false;
  for (const field of OPTIONAL_STRING_FIELDS) {
    const fieldValue = value[field];
    if (fieldValue !== undefined && typeof fieldValue !== "string") return false;
  }
  const bytes = value["bytes"];
  if (bytes !== undefined && typeof bytes !== "number") return false;
  return true;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  if (isRecord(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = canonicalize(value[key]);
    }
    return sorted;
  }
  return value;
}

function canonicalLine(record: Record<string, unknown>): string {
  const withoutHash: Record<string, unknown> = {};
  for (const key of Object.keys(record)) {
    if (key !== "hash") withoutHash[key] = record[key];
  }
  return JSON.stringify(canonicalize(withoutHash));
}

function errCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code: unknown = error.code;
  return typeof code === "string" ? code : undefined;
}

function sleepSyncMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function reapStaleLock(lockDir: string): boolean {
  const pidPath = join(lockDir, "pid");
  let pidText: string | undefined;
  try {
    pidText = readFileSync(pidPath, "utf8");
  } catch {
    pidText = undefined;
  }
  if (pidText === undefined) {
    // A fresh lock dir may not have its pid file yet; only reap old dirs.
    try {
      if (Date.now() - statSync(lockDir).mtimeMs > LOCK_STALE_MS) {
        rmSync(lockDir, { recursive: true, force: true });
        return true;
      }
    } catch {
      return true;
    }
    return false;
  }
  const pid = Number.parseInt(pidText.trim(), 10);
  if (!Number.isInteger(pid) || pid <= 0) {
    rmSync(lockDir, { recursive: true, force: true });
    return true;
  }
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (errCode(error) === "EPERM") return false;
    rmSync(lockDir, { recursive: true, force: true });
    return true;
  }
}

function acquireLock(lockDir: string): void {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      mkdirSync(lockDir, { mode: 0o700 });
      break;
    } catch (error) {
      if (errCode(error) !== "EEXIST") throw error;
      if (reapStaleLock(lockDir)) continue;
      if (Date.now() >= deadline) {
        throw new Error(`audit log lock busy: ${lockDir}`);
      }
      sleepSyncMs(LOCK_WAIT_MS / 1000);
    }
  }
  try {
    writeFileSync(join(lockDir, "pid"), `${process.pid}\n`, { mode: 0o600 });
  } catch (error) {
    rmSync(lockDir, { recursive: true, force: true });
    throw error;
  }
}

function releaseLock(lockDir: string): void {
  rmSync(lockDir, { recursive: true, force: true });
}

function validateInput(input: AuditInput): void {
  if (!isRecord(input)) throw new TypeError("audit input must be an object");
  if ("title" in input) {
    throw new Error(
      "audit record must not contain a clear window title; store title_sha256 (sha256Hex of the title) instead",
    );
  }
  for (const key of Object.keys(input)) {
    if (!ALLOWED_FIELDS.has(key)) {
      throw new Error(`audit record has unsupported field: ${key}`);
    }
  }
  if (typeof input.tool !== "string" || input.tool === "") {
    throw new TypeError("audit record requires a non-empty tool");
  }
  if (input.target_kind !== "window" && input.target_kind !== "seat") {
    throw new TypeError('audit record target_kind must be "window" or "seat"');
  }
  if (typeof input.rule !== "string" || input.rule === "") {
    throw new TypeError("audit record requires a non-empty rule");
  }
  if (typeof input.decision !== "string" || input.decision === "") {
    throw new TypeError("audit record requires a non-empty decision");
  }
  if (input.t_wall !== undefined && typeof input.t_wall !== "string") {
    throw new TypeError("audit record t_wall must be a string");
  }
  for (const field of OPTIONAL_STRING_FIELDS) {
    const fieldValue: unknown = input[field as keyof AuditInput];
    if (fieldValue !== undefined && typeof fieldValue !== "string") {
      throw new TypeError(`audit record ${field} must be a string`);
    }
  }
  if (input.bytes !== undefined && (!Number.isInteger(input.bytes) || input.bytes < 0)) {
    throw new TypeError("audit record bytes must be a non-negative integer");
  }
}

function readLastHash(filePath: string): string {
  if (!existsSync(filePath)) return AUDIT_GENESIS_PREV;
  const lines = readFileSync(filePath, "utf8")
    .split("\n")
    .filter((line) => line !== "");
  if (lines.length === 0) return AUDIT_GENESIS_PREV;
  const lastLine = lines[lines.length - 1];
  if (lastLine === undefined) return AUDIT_GENESIS_PREV;
  let parsed: unknown;
  try {
    parsed = JSON.parse(lastLine);
  } catch {
    throw new Error(`audit log is corrupt at line ${lines.length}: last line is not valid JSON`);
  }
  if (!isRecord(parsed) || typeof parsed["hash"] !== "string") {
    throw new Error(`audit log is corrupt at line ${lines.length}: last line has no hash`);
  }
  return parsed["hash"];
}

function splitLines(content: string): string[] {
  const lines = content.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export function appendAuditRecord(input: AuditInput, opts?: AppendAuditOptions): AuditRecord {
  validateInput(input);
  const filePath = auditFilePath(opts?.filePath);
  const dir = dirname(filePath);
  if (opts?.filePath === undefined) ensureStateDir();
  else ensureDir(dir);
  const lockDir = join(dir, "audit.lock.d");
  acquireLock(lockDir);
  try {
    const prev = readLastHash(filePath);
    const record: Record<string, unknown> = {
      t_wall: input.t_wall ?? (opts?.now ?? (() => new Date()))().toISOString(),
      tool: input.tool,
      target_kind: input.target_kind,
      rule: input.rule,
      decision: input.decision,
      prev,
    };
    for (const field of OPTIONAL_STRING_FIELDS) {
      const fieldValue: string | undefined = input[field as keyof AuditInput] as string | undefined;
      if (fieldValue !== undefined) record[field] = fieldValue;
    }
    if (record["consumer"] === undefined) {
      const envConsumer = process.env["TANDEM_CLIENT"];
      if (envConsumer !== undefined && envConsumer !== "") record["consumer"] = envConsumer;
    }
    if (input.bytes !== undefined) record["bytes"] = input.bytes;
    const hash = sha256Hex(prev + canonicalLine(record));
    const full: Record<string, unknown> = { ...record, hash };
    const line = `${JSON.stringify(canonicalize(full))}\n`;
    const fd = openSync(filePath, "a", 0o600);
    try {
      writeSync(fd, line);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    chmodSync(filePath, 0o600);
    if (!isAuditRecord(full)) throw new Error("internal error: built audit record failed its own shape check");
    return full;
  } finally {
    releaseLock(lockDir);
  }
}

const HEX64 = /^[0-9a-f]{64}$/;

function badReasonFor(record: Record<string, unknown>, expectedPrev: string): string | undefined {
  if ("title" in record) return "forbidden clear window title field";
  if (!isAuditRecord(record)) return "record is missing required fields or has wrong types";
  if (!HEX64.test(record.prev)) return "prev is not a sha256 hex string";
  if (!HEX64.test(record.hash)) return "hash is not a sha256 hex string";
  if (record.prev !== expectedPrev) return "prev does not continue the hash chain";
  const expected = sha256Hex(record.prev + canonicalLine(record));
  if (record.hash !== expected) return "hash does not match record contents";
  return undefined;
}

export function verifyAuditLog(filePath?: string): VerifyAuditResult {
  const path = auditFilePath(filePath);
  if (!existsSync(path)) return { ok: true, count: 0 };
  const lines = splitLines(readFileSync(path, "utf8"));
  let expectedPrev = AUDIT_GENESIS_PREV;
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const line = lines[i] ?? "";
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, count: lines.length, badLine: lineNo, reason: `invalid JSON: ${message}` };
    }
    if (!isRecord(parsed)) {
      return { ok: false, count: lines.length, badLine: lineNo, reason: "record is not a JSON object" };
    }
    const reason = badReasonFor(parsed, expectedPrev);
    if (reason !== undefined) {
      return { ok: false, count: lines.length, badLine: lineNo, reason };
    }
    if (!isAuditRecord(parsed)) {
      return { ok: false, count: lines.length, badLine: lineNo, reason: "record failed shape check" };
    }
    expectedPrev = parsed.hash;
  }
  return { ok: true, count: lines.length };
}

export function tailAuditLog(n: number, filePath?: string): AuditRecord[] {
  if (!Number.isInteger(n) || n < 0) {
    throw new TypeError("tailAuditLog: n must be a non-negative integer");
  }
  const path = auditFilePath(filePath);
  if (!existsSync(path)) return [];
  const lines = splitLines(readFileSync(path, "utf8"));
  const records: AuditRecord[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`audit log line ${i + 1} is not valid JSON: ${message}`);
    }
    if (!isAuditRecord(parsed)) {
      throw new Error(`audit log line ${i + 1} is not a valid audit record`);
    }
    records.push(parsed);
  }
  return n === 0 ? [] : records.slice(-n);
}
