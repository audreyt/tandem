import { resolveInstance } from "../hypr/ipc.ts";
import type { IpcOptions } from "../hypr/ipc.ts";
import { fingerprintOf, listWindows, sameFingerprint } from "../hypr/windows.ts";
import type { Fingerprint, HyprWindow, StartTicksReader } from "../hypr/windows.ts";
import { startTicks } from "./state.ts";

// A window reference: the compositor instance, the window's stable id in
// that instance, and the fingerprint the window had when the reference was
// made. A reference names that one window for good. When the window is
// gone or no longer matches, the reference is stale; it is never moved to
// another window, however alike.

export interface WindowRef {
  readonly instance: string;
  readonly stable_id: string;
  readonly fingerprint: Fingerprint;
}

/** One observation of the compositor and of the processes behind its windows. */
export interface World {
  readonly instance: string;
  readonly windows: readonly HyprWindow[];
  readonly startTicks: StartTicksReader;
}

export type StaleReason = "instance" | "gone" | "fingerprint";

/** `stale` is what a command reports with exit code 5 (EXIT.STALE_TARGET). */
export type Verification =
  | { readonly status: "ok"; readonly window: HyprWindow }
  | { readonly status: "stale"; readonly reason: StaleReason };

export async function observeWorld(options: IpcOptions = {}): Promise<World> {
  const instance = options.instance ?? resolveInstance();
  return { instance: instance.signature, windows: await listWindows({ ...options, instance }), startTicks };
}

/** A reference to `window` as observed in `world`, or null when the
 * window's process is already gone. */
export function mintRef(window: HyprWindow, world: World): WindowRef | null {
  const fingerprint = fingerprintOf(window, world.startTicks);
  return fingerprint === null ? null : { instance: world.instance, stable_id: window.stable_id, fingerprint };
}

/** Whether `ref` still names its window in `world`. The window is looked up
 * by stable id alone, so no other window can answer for it. */
export function verifyIn(ref: WindowRef, world: World): Verification {
  if (ref.instance !== world.instance) return { status: "stale", reason: "instance" };
  const window = world.windows.find((candidate) => candidate.stable_id === ref.stable_id);
  if (window === undefined) return { status: "stale", reason: "gone" };
  const fingerprint = fingerprintOf(window, world.startTicks);
  if (fingerprint === null || !sameFingerprint(fingerprint, ref.fingerprint)) {
    return { status: "stale", reason: "fingerprint" };
  }
  return { status: "ok", window };
}

/** A read-only check for commands that only look. A command that acts
 * passes the reference to runInCompositor instead, which checks it inside
 * the compositor call that acts. */
export async function verify(ref: WindowRef, options: IpcOptions = {}): Promise<Verification> {
  return verifyIn(ref, await observeWorld(options));
}
