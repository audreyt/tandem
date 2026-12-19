import { readFileSync } from "node:fs";
import { startTicks } from "../core/state.ts";
import { HyprError, queryJson } from "./ipc.ts";
import type { IpcOptions } from "./ipc.ts";

// The window model, read from the compositor's `clients` reply. A window is
// named by its stable id inside one compositor instance; its address and its
// pid are facts about it, never its identity.

export interface HyprWindow {
  readonly stable_id: string;
  readonly address: string;
  readonly pid: number;
  readonly class: string;
  readonly initial_class: string;
  readonly title: string;
  readonly workspace: string;
  readonly floating: boolean;
  readonly hidden: boolean;
  readonly tags: readonly string[];
}

/** What must still hold for a window to be the one a reference was made
 * for. The pid with its start time names one process even after the pid
 * was given to another. */
export interface Fingerprint {
  readonly pid: number;
  /** Field 22 of /proc/<pid>/stat, as a decimal string. */
  readonly start_ticks: string;
  readonly initial_class: string;
}

/** Start time of a process in clock ticks, or null when it is gone. */
export type StartTicksReader = (pid: number) => string | null;

function bad(what: string): never {
  throw new HyprError("bad_reply", `the compositor's clients reply is malformed: ${what}`);
}

function text(client: Record<string, unknown>, key: string): string {
  const value = client[key];
  return typeof value === "string" ? value : bad(`${key} is not a string`);
}

function flag(client: Record<string, unknown>, key: string): boolean {
  const value = client[key];
  return typeof value === "boolean" ? value : bad(`${key} is not a boolean`);
}

function parseWindow(value: unknown): HyprWindow {
  if (typeof value !== "object" || value === null) bad("a client is not an object");
  const client = value as Record<string, unknown>;
  const { stableId, pid, workspace, tags } = client;
  const id = typeof stableId === "number" ? String(stableId) : stableId;
  if (typeof id !== "string" || id === "") bad("stableId is missing");
  if (typeof pid !== "number" || !Number.isSafeInteger(pid)) bad("pid is not an integer");
  if (typeof workspace !== "object" || workspace === null) bad("workspace is not an object");
  if (!Array.isArray(tags) || !tags.every((tag) => typeof tag === "string")) bad("tags is not a list of strings");
  return {
    stable_id: id,
    address: text(client, "address"),
    pid,
    class: text(client, "class"),
    initial_class: text(client, "initialClass"),
    title: text(client, "title"),
    workspace: text(workspace as Record<string, unknown>, "name"),
    floating: flag(client, "floating"),
    hidden: flag(client, "hidden"),
    tags,
  };
}

export function parseWindows(clients: unknown): HyprWindow[] {
  if (!Array.isArray(clients)) bad("it is not a list");
  return clients.map(parseWindow);
}

export async function listWindows(options: IpcOptions = {}): Promise<HyprWindow[]> {
  return parseWindows(await queryJson("clients", options));
}

/** The window's fingerprint now, or null when its process is gone. */
export function fingerprintOf(window: HyprWindow, readStartTicks: StartTicksReader = startTicks): Fingerprint | null {
  const ticks = readStartTicks(window.pid);
  return ticks === null ? null : { pid: window.pid, start_ticks: ticks, initial_class: window.initial_class };
}

// Linux fixes the clock tick it reports to user space (sysconf _SC_CLK_TCK) at 100.
const USER_HZ = 100;

/** Wall-clock start of a live process in ms, or null when it is gone. Its
 * start ticks and /proc/uptime read the same boot clock, so their difference
 * is its age. The mtime of /proc/<pid> is not: it records when that inode was
 * first looked up. */
export function processStartedAtMs(pid: number): number | null {
  const ticks = startTicks(pid);
  if (ticks === null) return null;
  const uptimeMs = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]) * 1000;
  return Date.now() - (uptimeMs - (Number(ticks) * 1000) / USER_HZ);
}

export function sameFingerprint(a: Fingerprint, b: Fingerprint): boolean {
  return a.pid === b.pid && a.start_ticks === b.start_ticks && a.initial_class === b.initial_class;
}
