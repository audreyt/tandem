import { ConfigError } from "../core/config.ts";
import { EXIT } from "../core/exit.ts";
import type { ExitCode } from "../core/exit.ts";
import { StoppedError, checkGate, readLatch } from "../core/latch.ts";
import { BusyError, acquireLock } from "../core/lock.ts";
import { enterPhase } from "../core/state.ts";
import { seatOpen, seatWindowList } from "./apps.ts";
import { SEAT_ACTION_USAGE, SeatUsageError, parseSeatAction } from "./args.ts";
import type { SeatAction, SeatActionVerb } from "./args.ts";
import { resolveAxClick } from "./ax-click.ts";
import { AxError, realIo } from "./ax-seat.ts";
import type { AxIo } from "./ax-seat.ts";
import { SeatError } from "./error.ts";
import { SeatFault } from "./fault.ts";
import { clickSteps, dragSteps, drivePointer, moveSteps, requireStepsOnOutput, scrollSteps } from "./input.ts";
import type { PointerStep } from "./input.ts";
import { chordArgv, driveKeys, typeArgv, typeChunks } from "./keys.ts";
import type { KeyCall } from "./keys.ts";
import { SEAT_LOCK } from "./lifecycle.ts";
import { seatLook } from "./look.ts";
import { openSession } from "./nested.ts";
import type { SeatHost, SeatSession } from "./nested.ts";
import { mint, requireAllowed } from "./unit.ts";

// The seat commands that act inside an up seat. Each one holds the seat
// lock for its whole run, so no other driver interleaves with it, and every
// command but `windows` runs only while the stop latch is clear.

interface Failure {
  readonly error: string;
  readonly message: string;
  readonly code: ExitCode;
}

// The failures a seat command names. Anything else is not expected here and
// goes to the top-level boundary in cli.ts.
function failureOf(e: unknown): Failure | null {
  if (e instanceof SeatFault || e instanceof SeatError) return { error: e.code, message: e.message, code: e.exitCode };
  if (e instanceof StoppedError) return { error: "stopped", message: e.message, code: e.exitCode };
  if (e instanceof BusyError) return { error: "busy", message: e.message, code: e.exitCode };
  if (e instanceof AxError) return { error: e.error, message: e.message, code: e.exitCode };
  if (e instanceof ConfigError) return { error: "invalid_config", message: e.message, code: EXIT.USAGE };
  return null;
}

interface Context {
  readonly session: SeatSession;
  readonly epoch: number;
  readonly taskId: string;
  readonly axIo: AxIo;
}

async function point(context: Context, tool: string, conId: number, steps: readonly PointerStep[]): Promise<object> {
  requireStepsOnOutput(context.session, steps);
  const target = await mint(context.session, conId);
  requireAllowed({ kind: "tool", tool }, [target.app_id]);
  await drivePointer({ ...context, tool, target }, steps);
  return { con_id: conId, units: steps.length };
}

async function keys(context: Context, tool: string, conId: number, chords: readonly string[], calls: readonly KeyCall[]): Promise<object> {
  const target = await mint(context.session, conId);
  requireAllowed({ kind: "key", chords }, [target.app_id]);
  await driveKeys({ ...context, tool, target }, calls);
  return { con_id: conId, units: calls.length };
}

async function perform(action: SeatAction, context: Context): Promise<object> {
  const { session } = context;
  switch (action.verb) {
    case "open":
      return seatOpen(session, action, context);
    case "windows":
      return { windows: await seatWindowList(session) };
    case "click": {
      const at = "axRef" in action ? await resolveAxClick(action.axRef, context.axIo) : action;
      return point(context, "seat.click", at.conId, clickSteps(at.point, action.button, action.double));
    }
    case "move":
      return point(context, "seat.move", action.conId, moveSteps(action.point));
    case "drag":
      return point(context, "seat.drag", action.conId, dragSteps(action.from, action.to));
    case "scroll":
      return point(context, "seat.scroll", action.conId, scrollSteps(action.point, action.dy));
    case "type": {
      // Typed text names a newline as the key it presses.
      const chords = Array.from(action.text, (char) => (char === "\n" ? "Return" : char));
      const calls = typeChunks(action.text).map((chunk) => ({ payload: chunk, argv: typeArgv(chunk) }));
      return keys(context, "seat.type", action.conId, chords, calls);
    }
    case "key":
      return keys(context, "seat.key", action.conId, [action.chord.text], [{ payload: action.chord.text, argv: chordArgv(action.chord) }]);
    case "look": {
      const request = { ...(action.conId === undefined ? {} : { conId: action.conId }), ...(action.out === undefined ? {} : { out: action.out }) };
      return seatLook(session, request, context.epoch);
    }
    default: {
      const unhandled: never = action;
      throw new Error(`unhandled seat action: ${JSON.stringify(unhandled)}`);
    }
  }
}

/** Whether a verb acts inside the seat. While one runs, the owner's pill
 * shows Tandem as busy. */
function drives(verb: SeatActionVerb): boolean {
  switch (verb) {
    case "open":
    case "click":
    case "move":
    case "drag":
    case "scroll":
    case "type":
    case "key":
      return true;
    case "windows":
    case "look":
      return false;
  }
}

async function underLock(action: SeatAction, host: SeatHost, axIo: AxIo): Promise<object> {
  const lock = acquireLock(SEAT_LOCK, `seat ${action.verb}`);
  try {
    const session = await openSession(host);
    const { epoch } = readLatch();
    if (action.verb !== "windows") checkGate(epoch);
    const context: Context = { session, epoch, taskId: crypto.randomUUID(), axIo };
    if (!drives(action.verb)) return await perform(action, context);
    // Busy only from idle: a phase another command set is not ours to overwrite.
    await enterPhase("busy", ["idle"], "seat");
    try {
      return await perform(action, context);
    } finally {
      await enterPhase("idle", ["busy"], "seat");
    }
  } finally {
    lock.release();
  }
}

function plain(result: object): string {
  return Object.entries(result)
    .map(([key, value]) => `${key}: ${typeof value === "object" ? JSON.stringify(value) : String(value)}`)
    .join("\n");
}

/** One seat action against `host`; `realSeatHost` drives the real seat and
 * `realIo` reaches the real accessibility helper for `click --ax`. */
export async function runSeatAction(verb: SeatActionVerb, args: readonly string[], host: SeatHost, axIo: AxIo = realIo): Promise<number> {
  let action: SeatAction;
  try {
    action = parseSeatAction(verb, args);
  } catch (e) {
    if (!(e instanceof SeatUsageError)) throw e;
    console.error(`${e.message}\nusage: ${SEAT_ACTION_USAGE}`);
    if (args.includes("--json")) console.log(JSON.stringify({ ok: false, error: "usage", message: e.message, code: EXIT.USAGE }));
    return EXIT.USAGE;
  }
  try {
    const result = await underLock(action, host, axIo);
    console.log(action.json ? JSON.stringify({ ok: true, ...result }) : plain(result));
    return EXIT.OK;
  } catch (e) {
    const failure = failureOf(e);
    if (failure === null) throw e;
    console.error(`${failure.error}: ${failure.message}`);
    if (action.json) console.log(JSON.stringify({ ok: false, ...failure }));
    return failure.code;
  }
}
