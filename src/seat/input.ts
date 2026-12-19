import { askHelper } from "./helper.ts";
import type { Button, HelperLine, HelperRequest } from "./helper.ts";
import type { SeatSession } from "./nested.ts";
import { CALL_BOUND_MS } from "./system.ts";
import { holdsTarget, requireHit, requireOnOutput, verifyTarget } from "./target.ts";
import type { Point } from "./target.ts";
import { dispatchUnit, windowsNow } from "./unit.ts";
import type { Drive } from "./unit.ts";

// Pointer input through the virtual pointer of the seat input helper, one
// helper request per unit. sway's `seat ... cursor` commands are never used:
// they are deprecated and give the seat no pointer device. Each unit acts at
// one point, which must lie inside the target and under no other floating
// window when the unit is sent.

export interface PointerStep {
  readonly request: HelperRequest;
  readonly point: Point;
}

const move = (point: Point): PointerStep => ({ request: { cmd: "move", ...point }, point });
const press = (button: Button, point: Point): PointerStep => ({ request: { cmd: "button", button, state: "pressed" }, point });
const release = (button: Button, point: Point): PointerStep => ({ request: { cmd: "button", button, state: "released" }, point });

export function moveSteps(point: Point): PointerStep[] {
  return [move(point)];
}

export function clickSteps(point: Point, button: Button, double: boolean): PointerStep[] {
  const once = [press(button, point), release(button, point)];
  return [move(point), ...once, ...(double ? once : [])];
}

export function dragSteps(from: Point, to: Point): PointerStep[] {
  return [move(from), press("left", from), move(to), release("left", to)];
}

export function scrollSteps(point: Point, dy: number): PointerStep[] {
  return [move(point), { request: { cmd: "axis", dy }, point }];
}

/** `outside_output` (exit 2) before anything is read or sent. */
export function requireStepsOnOutput(session: SeatSession, steps: readonly PointerStep[]): void {
  for (const step of steps) requireOnOutput(session.output, step.point);
}

export function helperLine(session: SeatSession, boundMs: number = CALL_BOUND_MS): HelperLine {
  return { sock: session.paths.inputSock, schedule: session.host.system.schedule, boundMs };
}

function stillTarget(drive: Drive): () => Promise<boolean> {
  return async () => holdsTarget(await windowsNow(drive.session), drive.target, drive.session.host.system.readText) !== null;
}

async function releaseHeld(drive: Drive, line: HelperLine): Promise<void> {
  const request: HelperRequest = { cmd: "release_all" };
  await dispatchUnit(drive, {
    payload: JSON.stringify(request),
    releases: true,
    prepare: async () => undefined,
    send: () => askHelper(line, request),
    confirm: async () => true,
  });
}

/** Sends each step as its own unit. A button pressed by an earlier step is
 * released before any failure or stop leaves the command. */
export async function drivePointer(drive: Drive, steps: readonly PointerStep[]): Promise<void> {
  const { session, target } = drive;
  const line = helperLine(session);
  const readText = session.host.system.readText;
  let held = false;
  try {
    for (const { request, point } of steps) {
      if (request.cmd === "button" && request.state === "pressed") held = true;
      await dispatchUnit(drive, {
        payload: JSON.stringify(request),
        prepare: async () => {
          const windows = await windowsNow(session);
          requireHit(windows, verifyTarget(windows, target, readText), point);
        },
        send: () => askHelper(line, request),
        confirm: stillTarget(drive),
      });
      if (request.cmd === "button" && request.state === "released") held = false;
    }
  } catch (e) {
    if (held) await releaseHeld(drive, line);
    throw e;
  }
}
