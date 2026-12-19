import { closeSync, constants, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { HyprDecision } from "../hypr/decision.ts";
import type { HyprWindow } from "../hypr/windows.ts";
import { acquireLock } from "./lock.ts";
import { ensureRuntimeDir, runtimeDir } from "./paths.ts";
import { verifyIn } from "./target.ts";
import type { WindowRef, World } from "./target.ts";

// Ownership is a fact about one window. <runtime>/owned.json lists the
// windows Tandem itself opened, each as a reference with the label it was
// opened under. A window is owned only while one of those references still
// verifies for it, so a later window of the same process is not owned.
//
// A window is handed over by the owner's tag on it; that tag is the grant.

export interface OwnedEntry extends WindowRef {
  readonly label: string;
}

export class OwnershipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OwnershipError";
  }
}

export const HANDED_TAG = "tandem-handed";

/** The label of the seat's host window in owned.json. Its pixels are the
 * seat's content, which only `tandem seat look` may capture. */
export const SEAT_OWNED_LABEL = "seat";

// The key under which a writer holds owned.json while it rewrites it.
const LOCK_KEY = "owned.json";

export function ownedFile(): string {
  return join(runtimeDir(), "owned.json");
}

function parseEntry(value: unknown): OwnedEntry | null {
  if (typeof value !== "object" || value === null) return null;
  const { instance, stable_id, fingerprint, label } = value as Record<string, unknown>;
  if (typeof instance !== "string" || typeof stable_id !== "string" || typeof label !== "string") return null;
  if (typeof fingerprint !== "object" || fingerprint === null) return null;
  const { pid, start_ticks, initial_class } = fingerprint as Record<string, unknown>;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid)) return null;
  if (typeof start_ticks !== "string" || !/^\d+$/.test(start_ticks)) return null;
  if (typeof initial_class !== "string") return null;
  return { instance, stable_id, fingerprint: { pid, start_ticks, initial_class }, label };
}

/** Every recorded entry. A missing file is an empty list; a file that does
 * not hold a list of entries is an error, never a guess. */
export function readOwned(): OwnedEntry[] {
  let text: string;
  try {
    text = readFileSync(ownedFile(), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    throw new OwnershipError(`owned.json is not JSON: ${e.message}`);
  }
  if (!Array.isArray(parsed)) throw new OwnershipError("owned.json is not a list");
  return parsed.map((item, index) => {
    const entry = parseEntry(item);
    if (entry === null) throw new OwnershipError(`owned.json entry ${index} is not an ownership record`);
    return entry;
  });
}

/** The window an entry is about: one stable id in one compositor instance. */
type WindowName = Pick<WindowRef, "instance" | "stable_id">;

function names(entry: OwnedEntry, window: WindowName): boolean {
  return entry.instance === window.instance && entry.stable_id === window.stable_id;
}

// The one writer. The file is replaced by rename, so a reader sees the old
// list or the new one. Throws BusyError (exit 8) while another process is
// rewriting the file.
function rewriteOwned(change: (entries: readonly OwnedEntry[]) => readonly OwnedEntry[]): void {
  const runtime = ensureRuntimeDir();
  const lock = acquireLock(LOCK_KEY, "ownership");
  try {
    const next = change(readOwned());
    const temp = join(runtime, `owned.json.${process.pid}.${crypto.randomUUID()}.tmp`);
    const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      try {
        writeSync(fd, `${JSON.stringify(next)}\n`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temp, ownedFile());
    } catch (e) {
      rmSync(temp, { force: true });
      throw e;
    }
  } finally {
    lock.release();
  }
}

/** Records that Tandem opened the window `ref` names. Call it only for a
 * window Tandem itself opened. */
export function recordOwned(ref: WindowRef, label: string): void {
  const entry: OwnedEntry = { instance: ref.instance, stable_id: ref.stable_id, fingerprint: ref.fingerprint, label };
  rewriteOwned((entries) => [...entries.filter((other) => !names(other, ref)), entry]);
}

/** Drops the record of a window Tandem opened, once Tandem has closed it. */
export function forgetOwned(window: WindowName): void {
  rewriteOwned((entries) => entries.filter((entry) => !names(entry, window)));
}

/** The entry that makes `window` owned in `world`, or null. */
export function ownerEntry(window: HyprWindow, world: World, owned: readonly OwnedEntry[]): OwnedEntry | null {
  const only: World = { ...world, windows: [window] };
  return owned.find((entry) => verifyIn(entry, only).status === "ok") ?? null;
}

/** Whether the owner handed this window over: its tags hold the hand-over
 * tag exactly as the compositor shows a tag added through the dispatcher. */
export function isHandedOver(window: HyprWindow, decision: HyprDecision): boolean {
  return window.tags.includes(`${HANDED_TAG}${decision.tag.dynamic_suffix}`);
}
