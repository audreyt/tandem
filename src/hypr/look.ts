import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigError, loadDecisionFile } from "../core/config.ts";
import type { ExitCode } from "../core/exit.ts";
import { HyprError, resolveInstance } from "./ipc.ts";
import type { HyprWindow } from "./windows.ts";

// The facts `tandem look` decides a host-window capture on: the capture
// spike's rules (config/defaults/capture.json), whether a window is on
// screen, the seat's host window class, the size a PNG declares, and the
// arguments of the one grim call. A capture is always `grim -T <stableId>`:
// one window, never an output or a region.

export interface CaptureRules {
  /** A window that is not on screen still yields current frames. */
  readonly hidden_fresh: boolean;
  /** ...but only when it was opened with the `render_unfocused` rule. */
  readonly needs_render_unfocused: boolean;
  /** grim 1.5.0 ends on SIGSEGV when it captures a window during its open
   * animation, so no window is captured sooner than this after it opened. */
  readonly settle_ms_after_open: number;
}

function invalid(key: string, expected: string): never {
  throw new ConfigError(`invalid capture decision file: ${key}: expected ${expected}`, { key });
}

export function parseCaptureRules(value: unknown): CaptureRules {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid("capture", "an object");
  const { hidden_fresh, needs_render_unfocused, settle_ms_after_open } = value as Record<string, unknown>;
  if (typeof hidden_fresh !== "boolean") invalid("hidden_fresh", "a boolean");
  if (typeof needs_render_unfocused !== "boolean") invalid("needs_render_unfocused", "a boolean");
  if (typeof settle_ms_after_open !== "number" || !Number.isFinite(settle_ms_after_open) || settle_ms_after_open < 0) {
    invalid("settle_ms_after_open", "a non-negative number");
  }
  return { hidden_fresh, needs_render_unfocused, settle_ms_after_open };
}

/** The rules of this machine, or null when the capture spike never ran here:
 * then nothing is known about capturing a window, and nothing is captured. */
export function loadCaptureRules(): CaptureRules | null {
  const value = loadDecisionFile("capture");
  return value === undefined ? null : parseCaptureRules(value);
}

/** The class the seat spike measured for the seat's host window, or null. */
export function seatHostClass(): string | null {
  const seat = loadDecisionFile("seat");
  if (typeof seat !== "object" || seat === null) return null;
  const hostClass: unknown = (seat as Record<string, unknown>)["host_window_class"];
  return typeof hostClass === "string" && hostClass !== "" ? hostClass : null;
}

function workspaceName(monitor: Record<string, unknown>, slot: string): string {
  const workspace = monitor[slot];
  if (typeof workspace !== "object" || workspace === null) {
    throw new HyprError("bad_reply", `the compositor's monitors reply is malformed: ${slot} is not an object`);
  }
  const name: unknown = (workspace as Record<string, unknown>)["name"];
  if (typeof name !== "string") {
    throw new HyprError("bad_reply", `the compositor's monitors reply is malformed: ${slot}.name is not a string`);
  }
  return name;
}

/** The workspaces some monitor shows now: its active one and the special
 * workspace open over it, if any. */
export function shownWorkspaces(monitors: unknown): ReadonlySet<string> {
  if (!Array.isArray(monitors)) throw new HyprError("bad_reply", "the compositor's monitors reply is not a list");
  const shown = new Set<string>();
  for (const monitor of monitors) {
    if (typeof monitor !== "object" || monitor === null) {
      throw new HyprError("bad_reply", "the compositor's monitors reply is malformed: a monitor is not an object");
    }
    for (const slot of ["activeWorkspace", "specialWorkspace"]) {
      const name = workspaceName(monitor as Record<string, unknown>, slot);
      if (name !== "") shown.add(name);
    }
  }
  return shown;
}

/** Hidden: a tab hidden in its group, or on a workspace no monitor shows. */
export function isOffScreen(window: HyprWindow, shown: ReadonlySet<string>): boolean {
  return window.hidden || !shown.has(window.workspace);
}

export interface PngSize {
  readonly width: number;
  readonly height: number;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const IHDR_LENGTH = 13;

/** The size the IHDR chunk declares, or null when the bytes are no PNG.
 * IHDR is the first chunk: signature, length, type, then width and height. */
export function pngSize(bytes: Uint8Array): PngSize | null {
  if (bytes.byteLength < 24 || !PNG_SIGNATURE.every((byte, at) => bytes[at] === byte)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(8) !== IHDR_LENGTH || new TextDecoder().decode(bytes.subarray(12, 16)) !== "IHDR") return null;
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

/** The whole grim call for one window: PNG bytes on stdout, so no image
 * file exists before the broker has re-checked the window. */
export function grimArgv(stableId: string): readonly string[] {
  return ["-T", stableId, "-t", "png", "-"];
}

export type GrimResult =
  | { readonly kind: "png"; readonly bytes: Uint8Array }
  | { readonly kind: "failed"; readonly exit: ExitCode; readonly reason: string };

export type GrimRunner = (argv: readonly string[]) => Promise<GrimResult>;

/** The Wayland socket of the compositor whose stable ids are in use: the
 * second line of its hyprland.lock. An agent's shell often has no
 * WAYLAND_DISPLAY, and a stable id means nothing to another compositor. */
export function waylandDisplay(): string {
  const lockPath = join(resolveInstance().dir, "hyprland.lock");
  let text: string;
  try {
    text = readFileSync(lockPath, "utf8");
  } catch (e) {
    if (!(e instanceof Error)) throw e;
    throw new HyprError("unsupported", `cannot read the compositor's lock file ${lockPath}: ${e.message}`);
  }
  const display = text.split("\n")[1]?.trim() ?? "";
  if (display === "") throw new HyprError("unsupported", `${lockPath} names no Wayland socket`);
  return display;
}
