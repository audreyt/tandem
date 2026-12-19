import { existsSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { loadConfig } from "../core/config.ts";
import { OPEN_BOUND_MS, awaitWindow, ensureDrawerSeeded, launchSilently, shellCommand, shellQuote } from "../core/drawer.ts";
import { acquireLock } from "../core/lock.ts";
import { forgetOwned, readOwned, recordOwned } from "../core/ownership.ts";
import { ensureDir, ensureRuntimeDir, runtimeDir } from "../core/paths.ts";
import { readState, updateState } from "../core/state.ts";
import { mintRef } from "../core/target.ts";
import { EventStream } from "../hypr/events.ts";
import { parseSeatDecision, verifiedSeatConfig } from "./decision.ts";
import { SeatError } from "./error.ts";
import { SEAT_DOWN, SEAT_SCOPE, SEAT_UNIT, describeSeat, hasPointer, probeSeat, readDisplay, scopeState, seatPaths } from "./status.ts";
import type { OwnDevice, Seat, SeatPaths, SeatUp } from "./status.ts";
import { parseSeats, swayCommand, swayQuery } from "./sway.ts";
import type { SwaySeat } from "./sway.ts";
import { CALL_BOUND_MS, readTextFile, realSystem, run, watchDir } from "./system.ts";
import type { DirWatch, SeatSystem } from "./system.ts";

// Bringing the seat up and down. The seat is sway in the scope unit
// tandem-seat, started from the configuration the spike measured, with the
// input helper running as a child of that sway and so inside the same scope.
// Stopping the scope therefore ends everything the seat started.
//
// Nothing here focuses the seat's host window or shows its workspace, and
// nothing starts the seat at login.

/** The lock every command that drives the seat holds. */
export const SEAT_LOCK = "seat";
// The label of the seat's host window in owned.json.
const SEAT_OWNED_LABEL = "seat";

// The helper allows 10 s for the keymap and 5 s for the compositor.
const HELPER_READY_BOUND_MS = 15_000;
// `systemctl stop` returns once systemd has ended the scope's processes.
const STOP_BOUND_MS = 15_000;
const HELPER_SCRIPT = join(import.meta.dir, "..", "..", "helpers", "seat_input.py");
const CGROUP_ROOT = "/sys/fs/cgroup";

export interface SeatUpRequest {
  /** Where the host window goes; the drawer workspace when not given. */
  readonly workspace?: string;
}

export type SeatUpReport = SeatUp & { readonly already_up: boolean };

interface SeatLaunch {
  readonly configPath: string;
  readonly workspace: string;
}

function logTail(paths: SeatPaths): string {
  const log = readTextFile(paths.swayLog)?.trim() ?? "";
  return log === "" ? "" : `:\n${log.split("\n").slice(-12).join("\n")}`;
}

// The devices on the seats Tandem drives that are not Tandem's own.
function foreignDevices(seats: readonly SwaySeat[], driven: readonly string[], isOwn: OwnDevice): string[] {
  return seats
    .filter((seat) => driven.includes(seat.name))
    .flatMap((seat) => seat.devices.filter((device) => !isOwn(device)).map((device) => `${device.identifier} on seat ${seat.name}`));
}

// Only the wayland backend has host-backed devices to keep away.
function requireIsolated(seat: Seat, seats: readonly SwaySeat[], isOwn: OwnDevice): void {
  const { decision } = seat;
  if (decision.backend !== "wayland") return;
  const foreign = foreignDevices(seats, [decision.pointer_seat, decision.keyboard_seat], isOwn);
  if (foreign.length > 0) {
    throw new SeatError("seat_not_isolated", `host-backed input reaches the seat Tandem drives: ${foreign.join(", ")}`);
  }
}

// One shell line: record the pid, then become sway inside the scope unit.
// Every step execs in place, so the recorded pid is sway's own pid and the
// pid of the window the compositor opens for it. This is the launch form the
// spike measured.
function swayScript(seat: Seat, configPath: string): string {
  const { decision, paths } = seat;
  const env = [
    `WLR_BACKENDS=${decision.backend}`,
    `SWAYSOCK=${paths.swaySock}`,
    `TANDEM_RUNTIME_DIR=${runtimeDir()}`,
    "GTK_A11Y=atspi",
    "QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1",
    `PATH=${process.env["PATH"] ?? ""}`,
  ];
  const sway = shellCommand([
    "systemd-run",
    "--user",
    "--scope",
    `--unit=${SEAT_UNIT}`,
    "--collect",
    "--quiet",
    "env",
    ...env,
    "sway",
    "-c",
    configPath,
  ]);
  return `echo $$ >${shellQuote(paths.swayPid)}; exec ${sway} >${shellQuote(paths.swayLog)} 2>&1 </dev/null`;
}

// The helper as a command for sway's `exec`. A child of sway has the seat's
// own display in WAYLAND_DISPLAY, and the helper refuses to run when that
// names the display it is asked to drive, so it is given the display this
// process is on instead. sway reads a command before the shell does: it
// splits on `;` and `,` and rewrites `$$`, so the line carries none of them.
function helperCommand(seat: Seat, display: string): string {
  const { decision, paths } = seat;
  const host = process.env["WAYLAND_DISPLAY"];
  const outside = host === undefined || host === "" ? ["-u", "WAYLAND_DISPLAY"] : [`WAYLAND_DISPLAY=${host}`];
  const keyboard = decision.helper_keyboard ? ["--keyboard"] : [];
  return shellCommand([
    "env",
    ...outside,
    "python3",
    "-I",
    HELPER_SCRIPT,
    "--display",
    display,
    "--seat",
    decision.pointer_seat,
    "--socket",
    paths.inputSock,
    ...keyboard,
  ]);
}

// The helpers running in the seat's scope: the processes of its control
// group whose command line runs the helper script. A pid found this way
// cannot belong to anything else.
async function helperPids(system: SeatSystem): Promise<readonly number[]> {
  const shown = await run(system, ["systemctl", "--user", "show", "-p", "ControlGroup", "--value", SEAT_SCOPE]);
  const group = shown.stdout.trim();
  if (group === "") return [];
  const members = (system.readText(`${CGROUP_ROOT}${group}/cgroup.procs`) ?? "").split("\n").filter((line) => /^\d+$/.test(line));
  return members
    .map(Number)
    .filter((pid) => system.readText(`/proc/${pid}/cmdline`)?.split("\0").includes(HELPER_SCRIPT) === true);
}

// On SIGTERM the helper releases every button it holds and removes its
// control socket, and that removal is what is awaited. A helper that has not
// done so within the bound is ended with the scope.
async function stopHelper(system: SeatSystem, paths: SeatPaths): Promise<void> {
  const pids = await helperPids(system);
  if (pids.length === 0) return;
  const watch = existsSync(paths.inputSock) ? await watchDir(system, paths.dir, ["delete"]) : null;
  try {
    for (const pid of pids) system.signal(pid, "SIGTERM");
    if (watch !== null) await watch.next(basename(paths.inputSock), CALL_BOUND_MS);
  } finally {
    watch?.close();
  }
}

// Ends the seat and leaves nothing of it: the helper first, then sway, then
// the scope, which is confirmed inactive. Safe when nothing is running.
async function bringDown(system: SeatSystem, paths: SeatPaths): Promise<void> {
  await stopHelper(system, paths);
  if (existsSync(paths.swaySock)) await run(system, ["swaymsg", "-s", paths.swaySock, "--", "exit"]);
  await run(system, ["systemctl", "--user", "stop", SEAT_SCOPE], STOP_BOUND_MS);
  const state = await scopeState(system);
  if (state !== "inactive") throw new SeatError("seat_still_active", `${SEAT_SCOPE} is ${state} after it was stopped`);
  for (const path of [paths.display, `${paths.display}.tmp`, paths.swaySock, paths.inputSock, paths.swayPid]) {
    rmSync(path, { force: true });
  }
  for (const entry of readOwned()) {
    if (entry.label === SEAT_OWNED_LABEL) forgetOwned(entry);
  }
  if (readState().seat.up) await updateState((state) => ({ ...state, seat: { ...state.seat, up: false } }));
}

// The host window is the one whose process is sway. It is recorded as owned,
// and it must be where it was sent: a seat window on a workspace the owner
// can see is not left running.
async function ownHostWindow(seat: Seat, stream: EventStream, workspace: string): Promise<void> {
  const pid = Number(readTextFile(seat.paths.swayPid)?.trim());
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new SeatError("seat_start_failed", "the sway launcher recorded no usable pid");
  const found = await awaitWindow(stream, (window) => window.pid === pid, { schedule: seat.system.schedule });
  if (found.window.workspace !== workspace) {
    throw new SeatError("seat_window_misplaced", `the seat window opened on ${found.window.workspace}, not on ${workspace}`);
  }
  const ref = mintRef(found.window, found.world);
  if (ref === null) throw new SeatError("seat_start_failed", "sway ended as soon as its window opened");
  recordOwned(ref, SEAT_OWNED_LABEL);
}

// Starts the helper as a child of sway and returns once get_seats shows its
// pointer on the seat Tandem drives. Whatever sway lists before the helper
// connects is host-backed, so the helper's devices are the ones that are new.
async function attachHelper(seat: Seat, watch: DirWatch, display: string): Promise<void> {
  const { system, decision, paths } = seat;
  const before = parseSeats(await swayQuery(system, paths.swaySock, "get_seats"));
  requireIsolated(seat, before, () => false);
  await swayCommand(system, paths.swaySock, `exec ${helperCommand(seat, display)}`);
  if (!(await watch.next(basename(paths.inputSock), HELPER_READY_BOUND_MS))) {
    throw new SeatError("seat_helper_timeout", `the input helper did not start within ${HELPER_READY_BOUND_MS} ms${logTail(paths)}`);
  }
  const known = new Set([...decision.host_input_identifiers, ...before.flatMap((each) => each.devices.map((device) => device.identifier))]);
  const isOwn: OwnDevice = (device) => !known.has(device.identifier);
  const after = parseSeats(await swayQuery(system, paths.swaySock, "get_seats"));
  requireIsolated(seat, after, isOwn);
  if (!hasPointer(after, decision.pointer_seat, isOwn)) {
    throw new SeatError("seat_helper_not_attached", `get_seats shows no virtual pointer under seat ${decision.pointer_seat}`);
  }
}

async function startWatched(seat: Seat, launch: SeatLaunch, watch: DirWatch): Promise<SeatUp> {
  const { system, decision, paths } = seat;
  const ipc = { schedule: system.schedule };
  const script = ["setsid", "bash", "-c", swayScript(seat, launch.configPath)];
  // Subscribed before the launch, so the host window's open event is not missed.
  const stream = decision.backend === "wayland" ? await EventStream.connect(ipc) : null;
  try {
    if (stream === null) {
      system.launch(script);
    } else {
      await launchSilently(
        {
          command: shellCommand(script),
          workspace: launch.workspace,
          float: true,
          noInitialFocus: true,
          size: { width: decision.width, height: decision.height },
          renderUnfocused: decision.needs_render_unfocused,
        },
        ipc,
      );
    }
    if (!(await watch.next(basename(paths.display), OPEN_BOUND_MS))) {
      throw new SeatError("seat_start_timeout", `sway wrote no display within ${OPEN_BOUND_MS} ms${logTail(paths)}`);
    }
    const display = readDisplay(paths);
    if (display === null) throw new SeatError("seat_start_failed", "sway recorded an unusable display name");
    if (stream !== null) await ownHostWindow(seat, stream, launch.workspace);
    await attachHelper(seat, watch, display);
    const up = await describeSeat(seat, display, await swayQuery(system, paths.swaySock, "get_outputs"));
    await updateState((state) => ({ ...state, seat: { up: true, backend: decision.backend } }));
    return up;
  } finally {
    stream?.close();
  }
}

async function start(seat: Seat, launch: SeatLaunch): Promise<SeatUp> {
  const { system, paths } = seat;
  ensureDir(join(ensureRuntimeDir(), "seat"));
  // A seat that died may have left its unit, its socket or its files behind,
  // and sway honours SWAYSOCK only while that path does not exist.
  await bringDown(system, paths);
  const watch = await watchDir(system, paths.dir, ["create", "moved_to"]);
  try {
    return await startWatched(seat, launch, watch);
  } catch (e) {
    try {
      await bringDown(system, paths);
    } catch (cleanup) {
      if (!(cleanup instanceof Error)) throw cleanup;
      const why = e instanceof Error ? e.message : String(e);
      throw new SeatError("seat_teardown_failed", `${why}; and the seat could not be brought down again: ${cleanup.message}`);
    }
    throw e;
  } finally {
    watch.close();
  }
}

/** Brings the seat up, or reports that it already is. The configuration is
 * verified before anything is started; a seat that cannot be shown to be
 * isolated and driven is brought down again before this throws. */
export async function seatUp(request: SeatUpRequest = {}, system: SeatSystem = realSystem): Promise<SeatUpReport> {
  const lock = acquireLock(SEAT_LOCK, "seat up");
  try {
    const config = loadConfig();
    const decision = parseSeatDecision(config.seat);
    const configPath = verifiedSeatConfig(decision);
    const seat: Seat = { system, decision, paths: seatPaths() };
    const display = readDisplay(seat.paths);
    const current = display === null ? SEAT_DOWN : await probeSeat(seat, display);
    if (current.up) return { ...current, already_up: true };
    const workspace = request.workspace ?? config.drawer.workspace;
    if (decision.backend === "wayland") await ensureDrawerSeeded(workspace, config.drawer, { schedule: system.schedule });
    return { ...(await start(seat, { configPath, workspace })), already_up: false };
  } finally {
    lock.release();
  }
}

/** Brings the seat down: the helper, then sway, then the scope, confirmed
 * inactive. Safe when the seat is already down. */
export async function seatDown(system: SeatSystem = realSystem): Promise<void> {
  const lock = acquireLock(SEAT_LOCK, "seat down");
  try {
    await bringDown(system, seatPaths());
  } finally {
    lock.release();
  }
}
