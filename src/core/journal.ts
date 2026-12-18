import { createHash } from "node:crypto";
import { closeSync, constants, fsyncSync, openSync, readFileSync, readdirSync, writeSync } from "node:fs";
import { join } from "node:path";
import { ensureDir, stateDir } from "./paths.ts";
import { STAMP_NAMES, monotonicNs, toMonoNs } from "./timing.ts";
import type { MonotonicClock, TimingRecord } from "./timing.ts";

// The journal: one JSON line per event in <state>/journal/YYYY-MM-DD.ndjson.
// Each line is one write(2) on an O_APPEND descriptor and is at most
// MAX_LINE_BYTES long, so concurrent writers never interleave and need no
// lock and no sequence counter. Readers order by (t_mono_ns, pid). Nothing
// here deletes or rewrites a journal file.

export const MAX_LINE_BYTES = 4096;

export const DISPATCHING = "action.dispatching";
export const TERMINAL_KINDS = ["action.applied", "action.not_applied", "action.unknown"] as const;

export type TargetRef = string | Readonly<Record<string, string | number | boolean>>;

/** What a caller supplies. Window titles, typed text and transcript text
 * never go in: pass `digest(text)` and keep the text out. */
export interface JournalEvent {
  readonly kind: string;
  readonly ctl_epoch: number;
  readonly task_id?: string;
  readonly action_id?: string;
  readonly tool?: string;
  readonly target?: TargetRef;
  readonly payload_sha256?: string;
  readonly outcome?: string;
  readonly timing?: TimingRecord;
}

export interface JournalRecord extends JournalEvent {
  readonly v: 1;
  readonly t_wall: string;
  /** Decimal nanoseconds of the system monotonic clock. */
  readonly t_mono_ns: string;
  readonly pid: number;
}

export type JournalErrorCode = "line_too_large" | "forbidden_field" | "invalid_event";

export class JournalError extends Error {
  constructor(
    readonly code: JournalErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "JournalError";
  }
}

export interface Digest {
  readonly sha256: string;
  readonly length: number;
}

/** The only form in which sensitive text may reach the journal. */
export function digest(text: string): Digest {
  return { sha256: createHash("sha256").update(text, "utf8").digest("hex"), length: text.length };
}

const EVENT_KEYS: ReadonlySet<string> = new Set([
  "kind", "ctl_epoch", "task_id", "action_id", "tool", "target", "payload_sha256", "outcome", "timing",
]);
const TIMING_KEYS: ReadonlySet<string> = new Set([...STAMP_NAMES, "remote"]);
const SENSITIVE_KEY = /title|text|transcript|typed|content/i;
const SHA256_HEX = /^[0-9a-f]{64}$/;

function assertEvent(event: JournalEvent): void {
  for (const key of Object.keys(event)) {
    if (!EVENT_KEYS.has(key)) {
      throw new JournalError("forbidden_field", `journal event has a field outside the schema: ${key}`);
    }
  }
  if (typeof event.target === "object") {
    for (const key of Object.keys(event.target)) {
      if (SENSITIVE_KEY.test(key)) {
        throw new JournalError("forbidden_field", `journal target carries raw text field: ${key}`);
      }
    }
  }
  for (const key of Object.keys(event.timing ?? {})) {
    if (!TIMING_KEYS.has(key)) {
      throw new JournalError("forbidden_field", `journal timing has a field outside the schema: ${key}`);
    }
  }
  if (event.payload_sha256 !== undefined && !SHA256_HEX.test(event.payload_sha256)) {
    throw new JournalError("invalid_event", "payload_sha256 is not a lowercase sha256 hex digest");
  }
  if (!Number.isSafeInteger(event.ctl_epoch)) {
    throw new JournalError("invalid_event", "ctl_epoch is not an integer");
  }
}

export function journalDir(): string {
  return join(stateDir(), "journal");
}

export interface JournalClocks {
  readonly mono?: MonotonicClock;
  readonly wall?: () => Date;
}

/** Appends one record. For `action.dispatching` the record is on disk
 * (fsync) before this returns, so the caller may dispatch afterwards. */
export function appendJournal(event: JournalEvent, clocks: JournalClocks = {}): JournalRecord {
  assertEvent(event);
  const wall = (clocks.wall ?? (() => new Date()))();
  const record: JournalRecord = {
    v: 1,
    t_wall: wall.toISOString(),
    t_mono_ns: toMonoNs((clocks.mono ?? monotonicNs)()).toString(),
    pid: process.pid,
    ...event,
  };
  const line = Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
  if (line.byteLength > MAX_LINE_BYTES) {
    throw new JournalError(
      "line_too_large",
      `journal line is ${line.byteLength} bytes; the limit is ${MAX_LINE_BYTES}`,
    );
  }
  const file = join(ensureDir(journalDir()), `${record.t_wall.slice(0, 10)}.ndjson`);
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND, 0o600);
  try {
    writeSync(fd, line);
    if (record.kind === DISPATCHING) fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return record;
}

export interface BadLine {
  readonly file: string;
  readonly line: number;
}

export type BadLineReporter = (bad: BadLine) => void;

function reportToStderr(bad: BadLine): void {
  process.stderr.write(`journal: skipping malformed line ${bad.file}:${bad.line}\n`);
}

function isJournalRecord(value: unknown): value is JournalRecord {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record["v"] === 1 &&
    typeof record["kind"] === "string" &&
    typeof record["pid"] === "number" &&
    typeof record["t_wall"] === "string" &&
    typeof record["t_mono_ns"] === "string" &&
    /^\d+$/.test(record["t_mono_ns"])
  );
}

function parseLines(file: string, onBadLine: BadLineReporter): JournalRecord[] {
  const records: JournalRecord[] = [];
  const lines = readFileSync(file, "utf8").split("\n");
  lines.forEach((text, index) => {
    if (text === "") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      if (!(e instanceof SyntaxError)) throw e;
      parsed = undefined;
    }
    if (isJournalRecord(parsed)) records.push(parsed);
    else onBadLine({ file, line: index + 1 });
  });
  return records;
}

function inOrder(records: JournalRecord[]): JournalRecord[] {
  return records.sort((a, b) => {
    const left = BigInt(a.t_mono_ns);
    const right = BigInt(b.t_mono_ns);
    if (left !== right) return left < right ? -1 : 1;
    return a.pid - b.pid;
  });
}

export function readJournalFile(file: string, onBadLine: BadLineReporter = reportToStderr): JournalRecord[] {
  return inOrder(parseLines(file, onBadLine));
}

/** Every record of every journal file, ordered by (t_mono_ns, pid). */
export function readJournal(onBadLine: BadLineReporter = reportToStderr): JournalRecord[] {
  const dir = journalDir();
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  const files = names.filter((name) => name.endsWith(".ndjson")).sort();
  return inOrder(files.flatMap((name) => parseLines(join(dir, name), onBadLine)));
}

function isTerminal(kind: string): boolean {
  return (TERMINAL_KINDS as readonly string[]).includes(kind);
}

/** Every `action.dispatching` record with no later terminal record for the
 * same action id: actions whose effect is unknown and must not be repeated. */
export function pendingUnknown(records: readonly JournalRecord[] = readJournal()): JournalRecord[] {
  const open = new Map<string, JournalRecord>();
  for (const record of records) {
    if (record.action_id === undefined) continue;
    if (record.kind === DISPATCHING) open.set(record.action_id, record);
    else if (isTerminal(record.kind)) open.delete(record.action_id);
  }
  return [...open.values()];
}
