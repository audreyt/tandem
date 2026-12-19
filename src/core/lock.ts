import { dlopen } from "bun:ffi";
import { closeSync, constants, openSync, readFileSync, readdirSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { EXIT } from "./exit.ts";
import { ensureDir, ensureRuntimeDir, runtimeDir } from "./paths.ts";
import { startTicks } from "./state.ts";

// Target locks: <runtime>/locks/<key>.lock names the one process that is
// driving a target. The file is created with O_EXCL and holds
// {pid, start_ticks, owner}. There is no lease and no timer: a lock stays
// held until release() or until its process is gone, and it is taken over
// only when /proc shows that the recorded process no longer exists.
//
// Every acquirer inspects, clears and creates the file while holding
// flock(2) on <runtime>/locks/.mutex. The kernel drops that mutex when its
// holder dies, so it is never left behind. Under it two contenders cannot
// both take over one dead lock, and a lock file that does not parse can only
// be what a creator left when it died before its write.

export interface LockRecord {
  readonly pid: number;
  /** Field 22 of /proc/<pid>/stat, as a decimal string. */
  readonly start_ticks: string;
  readonly owner: string;
}

export interface LockInfo {
  readonly key: string;
  /** Null when the file holds no record. */
  readonly holder: LockRecord | null;
  readonly live: boolean;
}

export interface Lock {
  readonly key: string;
  readonly owner: string;
  release(): void;
}

export class BusyError extends Error {
  readonly exitCode = EXIT.BUSY;

  constructor(
    readonly key: string,
    readonly holder: LockRecord,
  ) {
    super(`busy: lock ${key} is held by ${holder.owner} (pid ${holder.pid})`);
    this.name = "BusyError";
  }
}

export class LockError extends Error {
  constructor(
    readonly code: "invalid_key" | "invalid_owner",
    message: string,
  ) {
    super(message);
    this.name = "LockError";
  }
}

const SUFFIX = ".lock";
const MUTEX_NAME = ".mutex";
// A key becomes a file name, so it starts with a letter or digit and holds
// no separator; MUTEX_NAME starts with a dot and can never be a key.
const KEY = /^[A-Za-z0-9][A-Za-z0-9._:@+=-]{0,127}$/;
const OWNER_MAX = 128;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

const LOCK_SH = 1;
const LOCK_EX = 2;
const libc = dlopen("libc.so.6", {
  flock: { args: ["i32", "i32"], returns: "i32" },
});

export function locksDir(): string {
  return join(runtimeDir(), "locks");
}

function withMutex<T>(fd: number, operation: number, fn: () => T): T {
  try {
    if (libc.symbols.flock(fd, operation) !== 0) throw new Error("flock on the locks mutex failed");
    return fn();
  } finally {
    // Closing the descriptor is what drops the flock.
    closeSync(fd);
  }
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

function parseRecord(text: string): LockRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const { pid, start_ticks, owner } = parsed as Record<string, unknown>;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return null;
  if (typeof start_ticks !== "string" || !/^\d+$/.test(start_ticks)) return null;
  if (typeof owner !== "string") return null;
  return { pid, start_ticks, owner };
}

function readRecord(path: string): LockRecord | null {
  const text = readText(path);
  return text === null ? null : parseRecord(text);
}

/** True while the recorded process exists. A pid that was reused by a later
 * process has another start time and counts as gone. */
function isLive(record: LockRecord): boolean {
  return startTicks(record.pid) === record.start_ticks;
}

function sameHolder(a: LockRecord, b: LockRecord): boolean {
  return a.pid === b.pid && a.start_ticks === b.start_ticks && a.owner === b.owner;
}

/** Removes the lock file only while it still records this holder. Nothing
 * replaces the file of a live process, so the check cannot go stale. */
function releaseOwned(path: string, record: LockRecord): void {
  const current = readRecord(path);
  if (current !== null && sameHolder(current, record)) rmSync(path, { force: true });
}

// Locks this process holds, so that one exit listener can remove them. The
// listener is registered only while the map is not empty.
const held = new Map<string, LockRecord>();

function releaseHeld(): void {
  for (const [path, record] of held) releaseOwned(path, record);
}

function track(path: string, record: LockRecord): void {
  if (held.size === 0) process.on("exit", releaseHeld);
  held.set(path, record);
}

function untrack(path: string): void {
  held.delete(path);
  if (held.size === 0) process.off("exit", releaseHeld);
}

// Locks this process keeps across calls, for a long-lived driver such as the
// MCP server. While a key is retained, acquireLock and retainLock in this
// process reuse it and get a handle whose release() does nothing; every other
// process still gets BusyError. The file goes when releaseRetainedLock runs or
// this process exits.
const retained = new Map<string, Lock>();

/** Takes the lock for `key`, or throws BusyError (exit 8) naming the owner
 * while the process that holds it exists. */
export function acquireLock(key: string, owner: string): Lock {
  if (!KEY.test(key) || key.includes("..")) {
    throw new LockError("invalid_key", `lock key is not a safe file name: ${JSON.stringify(key)}`);
  }
  if (owner === "" || owner.length > OWNER_MAX || CONTROL_CHARACTER.test(owner)) {
    throw new LockError("invalid_owner", "lock owner must be 1 to 128 characters with no control character");
  }
  if (retained.has(key)) return { key, owner, release() {} };
  const ticks = startTicks(process.pid);
  if (ticks === null) throw new Error("cannot read the start time of this process from /proc");
  const record: LockRecord = { pid: process.pid, start_ticks: ticks, owner };

  ensureRuntimeDir();
  const dir = ensureDir(locksDir());
  const path = join(dir, `${key}${SUFFIX}`);
  const mutex = openSync(join(dir, MUTEX_NAME), constants.O_RDWR | constants.O_CREAT, 0o600);
  withMutex(mutex, LOCK_EX, () => {
    const holder = readRecord(path);
    if (holder !== null && isLive(holder)) throw new BusyError(key, holder);
    // Absent, left by a process that is gone, or never completely written.
    rmSync(path, { force: true });
    const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      writeSync(fd, `${JSON.stringify(record)}\n`);
    } finally {
      closeSync(fd);
    }
  });
  track(path, record);

  let released = false;
  return {
    key,
    owner,
    release() {
      if (released) return;
      released = true;
      untrack(path);
      releaseOwned(path, record);
    },
  };
}

/** Keeps the lock for `key` until releaseRetainedLock or exit. True when
 * this call took it, false when this process already kept it. */
export function retainLock(key: string, owner: string): boolean {
  if (retained.has(key)) return false;
  retained.set(key, acquireLock(key, owner));
  return true;
}

/** Gives up a retained lock; false when `key` was not retained. */
export function releaseRetainedLock(key: string): boolean {
  const lock = retained.get(key);
  if (lock === undefined) return false;
  retained.delete(key);
  lock.release();
  return true;
}

/** Gives up every retained lock and returns their keys. */
export function releaseRetainedLocks(): string[] {
  const keys = retainedLocks();
  for (const key of keys) releaseRetainedLock(key);
  return keys;
}

export function retainedLocks(): string[] {
  return [...retained.keys()].sort();
}

/** Every lock file with its recorded holder and whether that process still
 * exists. Read-only: a lock left by a dead process stays where it is. */
export function listLocks(): LockInfo[] {
  const dir = locksDir();
  let mutex: number;
  try {
    mutex = openSync(join(dir, MUTEX_NAME), constants.O_RDONLY);
  } catch (e) {
    // No mutex file: no lock was ever taken in this runtime directory.
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  return withMutex(mutex, LOCK_SH, () => {
    const locks: LockInfo[] = [];
    for (const name of readdirSync(dir).sort()) {
      if (!name.endsWith(SUFFIX)) continue;
      // A holder may release between the listing and this read.
      const text = readText(join(dir, name));
      if (text === null) continue;
      const holder = parseRecord(text);
      locks.push({ key: name.slice(0, -SUFFIX.length), holder, live: holder !== null && isLive(holder) });
    }
    return locks;
  });
}
