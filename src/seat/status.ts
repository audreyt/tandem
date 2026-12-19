import { join } from "node:path";
import { loadConfig } from "../core/config.ts";
import { runtimeDir } from "../core/paths.ts";
import { parseSeatDecision } from "./decision.ts";
import type { SeatBackend, SeatDecision } from "./decision.ts";
import { activeOutput, countWindows, parseSeats, swayQuery, swayReply } from "./sway.ts";
import type { SwayDevice, SwaySeat } from "./sway.ts";
import { readTextFile, realSystem, run } from "./system.ts";
import type { SeatSystem } from "./system.ts";

// What "the seat is up" means, and how an up seat is described. The seat is
// up while its display is recorded, its scope unit is active, its sway
// answers on its socket and a pointer of Tandem's own sits on the seat
// Tandem drives. `seat up` reports success by this same test.

export const SEAT_UNIT = "tandem-seat";
export const SEAT_SCOPE = `${SEAT_UNIT}.scope`;

export interface SeatPaths {
  /** <runtime>/seat */
  readonly dir: string;
  readonly display: string;
  readonly swaySock: string;
  readonly inputSock: string;
  readonly swayPid: string;
  readonly swayLog: string;
}

export function seatPaths(): SeatPaths {
  const dir = join(runtimeDir(), "seat");
  return {
    dir,
    display: join(dir, "display"),
    swaySock: join(dir, "sway.sock"),
    inputSock: join(dir, "input.sock"),
    swayPid: join(dir, "sway.pid"),
    swayLog: join(dir, "sway.log"),
  };
}

export interface SeatUp {
  readonly up: true;
  readonly backend: SeatBackend;
  readonly display: string;
  readonly sock: string;
  readonly width: number;
  readonly height: number;
  /** How many application windows are open inside the seat. */
  readonly windows: number;
  /** A headless seat has no host window to watch; it is seen through stills. */
  readonly viewer?: "stills";
}

export type SeatStatus = { readonly up: false } | SeatUp;

export const SEAT_DOWN: SeatStatus = { up: false };

/** One seat as the lifecycle works on it. */
export interface Seat {
  readonly system: SeatSystem;
  readonly decision: SeatDecision;
  readonly paths: SeatPaths;
}

/** The display sway recorded, or null. A name must be one path component,
 * and it is never the display this process itself runs on. */
export function readDisplay(paths: SeatPaths): string | null {
  const name = readTextFile(paths.display)?.trim() ?? "";
  return /^[A-Za-z0-9._-]+$/.test(name) && name !== process.env["WAYLAND_DISPLAY"] ? name : null;
}

/** What systemd calls the scope's state: `active`, `inactive`, ... */
export async function scopeState(system: SeatSystem): Promise<string> {
  return (await run(system, ["systemctl", "--user", "is-active", SEAT_SCOPE])).stdout.trim();
}

export type OwnDevice = (device: SwayDevice) => boolean;

export function hasPointer(seats: readonly SwaySeat[], seatName: string, isOwn: OwnDevice): boolean {
  const seat = seats.find((candidate) => candidate.name === seatName);
  return seat?.devices.some((device) => device.type === "pointer" && isOwn(device)) === true;
}

export async function describeSeat(seat: Seat, display: string, outputs: unknown): Promise<SeatUp> {
  const { system, decision, paths } = seat;
  const output = activeOutput(outputs);
  const windows = countWindows(await swayQuery(system, paths.swaySock, "get_tree"));
  return {
    up: true,
    backend: decision.backend,
    display,
    sock: paths.swaySock,
    width: output.width,
    height: output.height,
    windows,
    ...(decision.backend === "headless" ? { viewer: "stills" as const } : {}),
  };
}

/** Whether the seat that recorded `display` is still up. */
export async function probeSeat(seat: Seat, display: string): Promise<SeatStatus> {
  const { system, decision, paths } = seat;
  if ((await scopeState(system)) !== "active") return SEAT_DOWN;
  const outputs = await swayReply(system, paths.swaySock, "get_outputs");
  if (outputs === null) return SEAT_DOWN;
  const seats = parseSeats(await swayQuery(system, paths.swaySock, "get_seats"));
  const isOwn: OwnDevice = (device) => !decision.host_input_identifiers.includes(device.identifier);
  if (!hasPointer(seats, decision.pointer_seat, isOwn)) return SEAT_DOWN;
  return describeSeat(seat, display, outputs);
}

/** The seat's state now. With no display recorded nothing is running, and
 * nothing is asked. */
export async function seatStatus(system: SeatSystem = realSystem): Promise<SeatStatus> {
  const paths = seatPaths();
  const display = readDisplay(paths);
  if (display === null) return SEAT_DOWN;
  return probeSeat({ system, decision: parseSeatDecision(loadConfig().seat), paths }, display);
}
