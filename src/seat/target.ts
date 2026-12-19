import { SeatFault } from "./fault.ts";
import type { Output } from "./nested.ts";

// Seat windows and the target a command acts on. A target is one container
// of the seat's sway named by its id, bound to the process that owns it by
// pid and pid start time, so a container whose process was replaced is
// never mistaken for the one that was minted. Coordinates are output
// pixels: the seat has one output at the origin, so a container's rect is in
// the same pixels as a point and as a `seat look` image.

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface SeatWindow {
  readonly con_id: number;
  readonly pid: number;
  readonly app_id: string | null;
  readonly class_name: string | null;
  readonly title: string;
  readonly rect: Rect;
  readonly visible: boolean;
  readonly floating: boolean;
}

export interface SeatTarget {
  readonly con_id: number;
  readonly pid: number;
  /** Field 22 of /proc/<pid>/stat, as a decimal string. */
  readonly start_ticks: string;
  readonly app_id: string;
}

export interface SeatFocus {
  readonly name: string;
  readonly focus: number | null;
}

export type ReadText = (path: string) => string | null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function list(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function rectOf(value: unknown): Rect {
  if (!isRecord(value)) return { x: 0, y: 0, width: 0, height: 0 };
  const number = (key: string): number => (typeof value[key] === "number" ? value[key] : 0);
  return { x: number("x"), y: number("y"), width: number("width"), height: number("height") };
}

function windowOf(node: Record<string, unknown>, floating: boolean): SeatWindow | null {
  const { id, pid } = node;
  if (typeof id !== "number" || typeof pid !== "number") return null;
  const properties = node["window_properties"];
  return {
    con_id: id,
    pid,
    app_id: text(node["app_id"]),
    class_name: isRecord(properties) ? text(properties["class"]) : null,
    title: text(node["name"]) ?? "",
    rect: rectOf(node["rect"]),
    visible: node["visible"] === true,
    floating: floating || node["type"] === "floating_con",
  };
}

/** Every application window in a `get_tree` reply: the containers with a pid. */
export function seatWindows(tree: unknown): SeatWindow[] {
  const found: SeatWindow[] = [];
  const walk = (node: unknown, floating: boolean): void => {
    if (!isRecord(node)) return;
    const window = windowOf(node, floating);
    if (window !== null) found.push(window);
    for (const child of list(node["nodes"])) walk(child, floating);
    for (const child of list(node["floating_nodes"])) walk(child, true);
  };
  walk(tree, false);
  return found;
}

/** Each seat of a `get_seats` reply with the container it has focused. */
export function seatFocus(reply: unknown): SeatFocus[] {
  return list(reply).flatMap((entry) => {
    if (!isRecord(entry) || typeof entry["name"] !== "string") return [];
    return [{ name: entry["name"], focus: typeof entry["focus"] === "number" ? entry["focus"] : null }];
  });
}

/** The names a window is known by: its Wayland app id and its X11 class. */
export function namesOf(window: SeatWindow): string[] {
  return [window.app_id, window.class_name].filter((name): name is string => name !== null && name !== "");
}

/** Start time of a live process, or null once it is gone or a zombie. */
export function startTicks(readText: ReadText, pid: number): string | null {
  const stat = readText(`/proc/${pid}/stat`);
  if (stat === null) return null;
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return fields[0] === "Z" ? null : (fields[19] ?? null);
}

function stale(message: string): SeatFault {
  return new SeatFault("stale_target", message);
}

/** Binds the container `conId` to the process that owns it now. */
export function mintTarget(windows: readonly SeatWindow[], conId: number, readText: ReadText): SeatTarget {
  const window = windows.find((candidate) => candidate.con_id === conId);
  if (window === undefined) throw stale(`the seat has no window with container id ${conId}`);
  const ticks = startTicks(readText, window.pid);
  if (ticks === null) throw stale(`the process of container ${conId} is gone`);
  return { con_id: conId, pid: window.pid, start_ticks: ticks, app_id: namesOf(window)[0] ?? "" };
}

/** The target's window while it exists and is still owned by the same
 * process, or null. */
export function holdsTarget(windows: readonly SeatWindow[], target: SeatTarget, readText: ReadText): SeatWindow | null {
  const window = windows.find((candidate) => candidate.con_id === target.con_id);
  if (window === undefined || window.pid !== target.pid) return null;
  return startTicks(readText, window.pid) === target.start_ticks ? window : null;
}

/** The target's window when it still exists, is owned by the same process
 * and is visible; `stale_target` (exit 5) otherwise. */
export function verifyTarget(windows: readonly SeatWindow[], target: SeatTarget, readText: ReadText): SeatWindow {
  const window = holdsTarget(windows, target, readText);
  if (window === null) {
    throw stale(`container ${target.con_id} no longer exists as pid ${target.pid} started at ${target.start_ticks}`);
  }
  if (!window.visible) throw stale(`container ${target.con_id} is not visible`);
  return window;
}

export function contains(rect: Rect, point: Point): boolean {
  return point.x >= rect.x && point.x < rect.x + rect.width && point.y >= rect.y && point.y < rect.y + rect.height;
}

export function intersects(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

export function outputRect(output: Output): Rect {
  return { x: 0, y: 0, width: output.width, height: output.height };
}

/** `outside_output` (exit 2) for a point that is not a pixel of the output. */
export function requireOnOutput(output: Output, point: Point): void {
  if (!contains(outputRect(output), point)) {
    throw new SeatFault("outside_output", `(${point.x}, ${point.y}) is outside the ${output.width}x${output.height} seat output`);
  }
}

/** `stale_target` (exit 5) unless `point` lies inside the target and inside
 * no other visible floating window, which could sit above it. */
export function requireHit(windows: readonly SeatWindow[], target: SeatWindow, point: Point): void {
  if (!contains(target.rect, point)) throw stale(`(${point.x}, ${point.y}) is outside container ${target.con_id}`);
  const cover = windows.find(
    (window) => window.con_id !== target.con_id && window.visible && window.floating && contains(window.rect, point),
  );
  if (cover !== undefined) throw stale(`(${point.x}, ${point.y}) is covered by floating container ${cover.con_id}`);
}

/** The names of every window that intersects `rect`, visible or not. */
export function namesIn(windows: readonly SeatWindow[], rect: Rect): string[] {
  return windows.filter((window) => intersects(window.rect, rect)).flatMap(namesOf);
}

export function centre(rect: Rect): Point {
  return { x: rect.x + Math.floor(rect.width / 2), y: rect.y + Math.floor(rect.height / 2) };
}
