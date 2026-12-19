import { escapeLuaString, luaInteger } from "./dispatch.ts";
import { HyprError, queryJson } from "./ipc.ts";
import type { IpcOptions } from "./ipc.ts";
import { parseWindows } from "./windows.ts";
import type { HyprWindow } from "./windows.ts";

// What Tandem does to one window it opened or was handed: the Lua that does
// it inside the compositor, and the read-only probe that shows whether it
// took. Every body runs after targetAssertLua, which binds the window to the
// local `target`. The calls are the ones Omarchy makes with a window selector
// (workspace-modes.lua, monitor-workspaces.lua). None focuses a window, shows
// another workspace or moves the pointer: every move passes follow = false.

export interface Size {
  readonly width: number;
  readonly height: number;
}

export interface Point {
  readonly x: number;
  readonly y: number;
}

/** The changes `tandem arrange` asks for; at least one is present. */
export interface Arrangement {
  readonly workspace?: string;
  readonly float?: boolean;
  readonly size?: Size;
  readonly pos?: Point;
}

function call(dispatcher: string, fields: readonly string[]): string {
  return `hl.dispatch(hl.dsp.window.${dispatcher}({ ${[...fields, "window = target"].join(", ")} }))`;
}

function moveTo(workspace: string): string {
  return call("move", [`workspace = ${escapeLuaString(workspace)}`, "follow = false"]);
}

/** Workspace first, so size and position apply where the window ends up;
 * floating before size and position, which only a floating window takes. */
export function arrangeLua(change: Arrangement): string {
  const steps: string[] = [];
  if (change.workspace !== undefined) steps.push(moveTo(change.workspace));
  if (change.float !== undefined) steps.push(call("float", [`action = ${escapeLuaString(change.float ? "on" : "off")}`]));
  if (change.size !== undefined) {
    steps.push(call("resize", [`x = ${luaInteger(change.size.width)}`, `y = ${luaInteger(change.size.height)}`, "relative = false"]));
  }
  if (change.pos !== undefined) {
    steps.push(call("move", [`x = ${luaInteger(change.pos.x)}`, `y = ${luaInteger(change.pos.y)}`, "relative = false"]));
  }
  return steps.join(" ");
}

export function returnLua(workspaceId: number, handedTag: string): string {
  return `${moveTo(luaInteger(workspaceId))} ${call("tag", [`tag = ${escapeLuaString(`-${handedTag}`)}`])}`;
}

export const CLOSE_LUA = call("close", []);

export interface WindowState {
  readonly window: HyprWindow;
  readonly at: Point;
  readonly size: Size;
}

function pair(value: unknown, key: string): readonly [number, number] {
  if (!Array.isArray(value) || value.length !== 2 || !value.every((item) => Number.isSafeInteger(item))) {
    throw new HyprError("bad_reply", `the compositor's clients reply is malformed: ${key} is not two integers`);
  }
  return [value[0] as number, value[1] as number];
}

export async function probeWindow(stableId: string, options: IpcOptions = {}): Promise<WindowState | null> {
  const clients = await queryJson("clients", options);
  const windows = parseWindows(clients);
  const index = windows.findIndex((window) => window.stable_id === stableId);
  const window = windows[index];
  if (window === undefined) return null;
  const raw = (clients as readonly Record<string, unknown>[])[index] ?? {};
  const [x, y] = pair(raw["at"], "at");
  const [width, height] = pair(raw["size"], "size");
  return { window, at: { x, y }, size: { width, height } };
}

export function arrangementHolds(change: Arrangement, state: WindowState | null): boolean {
  if (state === null) return false;
  return (
    (change.workspace === undefined || state.window.workspace === change.workspace) &&
    (change.float === undefined || state.window.floating === change.float) &&
    (change.size === undefined || (state.size.width === change.size.width && state.size.height === change.size.height)) &&
    (change.pos === undefined || (state.at.x === change.pos.x && state.at.y === change.pos.y))
  );
}

export interface ActiveWorkspace {
  readonly id: number;
  readonly name: string;
}

/** The workspace shown on the focused monitor: where the owner is looking. */
export async function activeWorkspace(options: IpcOptions = {}): Promise<ActiveWorkspace> {
  const monitors = await queryJson("monitors", options);
  const focused = Array.isArray(monitors)
    ? (monitors as unknown[]).find((monitor) => (monitor as Record<string, unknown> | null)?.["focused"] === true)
    : undefined;
  const shown = (focused as Record<string, unknown> | undefined)?.["activeWorkspace"] as Record<string, unknown> | undefined;
  const id = shown?.["id"];
  const name = shown?.["name"];
  if (typeof id !== "number" || !Number.isSafeInteger(id) || typeof name !== "string") {
    throw new HyprError("bad_reply", "the compositor's monitors reply names no active workspace on a focused monitor");
  }
  return { id, name };
}

/** An event line names a window by its address without the 0x prefix. */
export function eventAddress(window: HyprWindow): string {
  return window.address.replace(/^0x/, "");
}
