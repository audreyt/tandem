import { SeatError } from "./error.ts";
import { run } from "./system.ts";
import type { SeatSystem } from "./system.ts";

// The seat's sway, asked through swaymsg on the seat's own socket, and its
// replies read into the few facts Tandem uses.

export type SwayQuery = "get_outputs" | "get_seats" | "get_tree";

export interface SwayDevice {
  readonly identifier: string;
  readonly type: string;
}

export interface SwaySeat {
  readonly name: string;
  readonly devices: readonly SwayDevice[];
}

export interface SwayOutput {
  readonly name: string;
  readonly width: number;
  readonly height: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function list(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function parseJson(text: string, what: string): unknown {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    throw new SeatError("seat_bad_reply", `sway's ${what} reply is not JSON: ${e.message}`);
  }
}

/** One read-only query, or null when sway does not answer on `sock`. */
export async function swayReply(system: SeatSystem, sock: string, query: SwayQuery): Promise<unknown | null> {
  const ran = await run(system, ["swaymsg", "-s", sock, "-r", "-t", query]);
  return ran.code === 0 ? parseJson(ran.stdout, query) : null;
}

export async function swayQuery(system: SeatSystem, sock: string, query: SwayQuery): Promise<unknown> {
  const reply = await swayReply(system, sock, query);
  if (reply === null) throw new SeatError("seat_call_failed", `sway did not answer ${query} on ${sock}`);
  return reply;
}

/** Runs one sway command and requires sway to report success for it. */
export async function swayCommand(system: SeatSystem, sock: string, command: string): Promise<void> {
  const ran = await run(system, ["swaymsg", "-s", sock, "-r", "--", command]);
  const replies = ran.code === 0 ? list(parseJson(ran.stdout, "command")) : [];
  if (replies.length === 0 || !replies.every((reply) => isRecord(reply) && reply["success"] === true)) {
    throw new SeatError("seat_call_failed", `sway refused a command: ${(ran.stderr || ran.stdout).trim()}`);
  }
}

function parseDevices(value: unknown): readonly SwayDevice[] {
  return list(value).flatMap((entry) => {
    if (!isRecord(entry)) return [];
    const { identifier, type } = entry;
    return typeof identifier === "string" && typeof type === "string" ? [{ identifier, type }] : [];
  });
}

export function parseSeats(reply: unknown): readonly SwaySeat[] {
  return list(reply).flatMap((entry) => {
    if (!isRecord(entry)) return [];
    const { name } = entry;
    return typeof name === "string" ? [{ name, devices: parseDevices(entry["devices"]) }] : [];
  });
}

/** The seat's one active output, with the size of its current mode. */
export function activeOutput(reply: unknown): SwayOutput {
  const active = list(reply).filter((entry) => isRecord(entry) && entry["active"] === true);
  const [only] = active;
  if (active.length !== 1 || !isRecord(only)) {
    throw new SeatError("seat_bad_reply", `the seat has ${active.length} active outputs, expected one`);
  }
  const mode = only["current_mode"];
  const { name } = only;
  if (!isRecord(mode) || typeof name !== "string") throw new SeatError("seat_bad_reply", "sway reported an output without a mode");
  const { width, height } = mode;
  if (typeof width !== "number" || typeof height !== "number") {
    throw new SeatError("seat_bad_reply", "sway reported an output mode without a size");
  }
  return { name, width, height };
}

/** How many application windows the tree holds: the containers with a pid. */
export function countWindows(tree: unknown): number {
  if (!isRecord(tree)) return 0;
  const own = typeof tree["pid"] === "number" ? 1 : 0;
  const children = [...list(tree["nodes"]), ...list(tree["floating_nodes"])];
  return children.reduce<number>((total, child) => total + countWindows(child), own);
}
