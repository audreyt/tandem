import { SeatFault } from "./fault.ts";
import { askHelper } from "./helper.ts";
import { helperLine } from "./input.ts";
import type { SeatSession } from "./nested.ts";
import { swayCommand, swayQuery } from "./sway.ts";
import { run } from "./system.ts";
import { centre, holdsTarget, requireHit, seatFocus, verifyTarget } from "./target.ts";
import type { SeatWindow } from "./target.ts";
import { dispatchUnit, windowsNow } from "./unit.ts";
import type { Drive } from "./unit.ts";

// Keys typed with wtype on the seat's display. Before each call the keyboard
// seat gets focus on the target by the method the seat spike recorded, and
// `get_seats` must show the target as that seat's focus (the tree's
// `focused` flag follows only the default seat, so it is never read). After
// each call `get_seats` and the tree are read again; a target that lost the
// focus or is gone makes that call's effect unknown and nothing more is sent.

/** wtype calls are at most this many characters, so a stop lands between
 * two short calls. */
export const TYPE_CHUNK = 20;

const WTYPE_MODIFIERS: Readonly<Record<string, string>> = {
  ctrl: "ctrl", control: "ctrl",
  alt: "alt", mod1: "alt",
  shift: "shift",
  super: "logo", win: "logo", logo: "logo", mod4: "logo", meta: "logo",
  altgr: "altgr",
};

export interface Chord {
  readonly text: string;
  /** wtype modifier names, in the order they are pressed. */
  readonly modifiers: readonly string[];
  readonly key: string;
}

/** `ctrl+shift+t` as wtype modifiers and a key name, or null when the last
 * part is not a key or another part is not a modifier. */
export function parseChord(text: string): Chord | null {
  const parts = text.split("+").map((part) => part.trim());
  const key = parts.pop() ?? "";
  if (key === "" || WTYPE_MODIFIERS[key.toLowerCase()] !== undefined) return null;
  const modifiers = parts.map((part) => WTYPE_MODIFIERS[part.toLowerCase()]);
  if (modifiers.some((modifier) => modifier === undefined)) return null;
  return { text, modifiers: modifiers.filter((modifier) => modifier !== undefined), key };
}

export function chordArgv(chord: Chord): string[] {
  const down = chord.modifiers.flatMap((modifier) => ["-M", modifier]);
  const up = [...chord.modifiers].reverse().flatMap((modifier) => ["-m", modifier]);
  return ["wtype", ...down, "-k", chord.key, ...up];
}

export function typeChunks(text: string): string[] {
  const points = Array.from(text);
  const chunks: string[] = [];
  for (let at = 0; at < points.length; at += TYPE_CHUNK) chunks.push(points.slice(at, at + TYPE_CHUNK).join(""));
  return chunks;
}

export function typeArgv(chunk: string): string[] {
  return ["wtype", "--", chunk];
}

async function keyboardFocus(session: SeatSession): Promise<number | null> {
  const seats = seatFocus(await swayQuery(session.nested, session.sock, "get_seats"));
  return seats.find((seat) => seat.name === session.decision.keyboard_seat)?.focus ?? null;
}

async function applyFocus(session: SeatSession, windows: readonly SeatWindow[], window: SeatWindow): Promise<void> {
  switch (session.focusMethod) {
    case "ipc":
      return swayCommand(session.nested, session.sock, `[con_id=${window.con_id}] focus`);
    case "cursor": {
      const point = centre(window.rect);
      requireHit(windows, window, point);
      return askHelper(helperLine(session), { cmd: "move", ...point });
    }
    default: {
      const unhandled: never = session.focusMethod;
      throw new Error(`unhandled focus method: ${String(unhandled)}`);
    }
  }
}

async function focusTarget(drive: Drive): Promise<void> {
  const { session, target } = drive;
  const windows = await windowsNow(session);
  const window = verifyTarget(windows, target, session.host.system.readText);
  if ((await keyboardFocus(session)) === target.con_id) return;
  await applyFocus(session, windows, window);
  const focus = await keyboardFocus(session);
  if (focus !== target.con_id) {
    throw new SeatFault(
      "stale_target",
      `seat ${session.decision.keyboard_seat} has focus on ${String(focus)}, not on container ${target.con_id}, after ${session.focusMethod} focus`,
    );
  }
}

async function keepsFocus(drive: Drive): Promise<boolean> {
  const { session, target } = drive;
  const focus = await keyboardFocus(session);
  const window = holdsTarget(await windowsNow(session), target, session.host.system.readText);
  return focus === target.con_id && window !== null;
}

export interface KeyCall {
  /** What the journal keeps, as a digest. */
  readonly payload: string;
  readonly argv: readonly string[];
}

export async function driveKeys(drive: Drive, calls: readonly KeyCall[]): Promise<void> {
  for (const call of calls) {
    await dispatchUnit(drive, {
      payload: call.payload,
      prepare: () => focusTarget(drive),
      send: async () => {
        const ran = await run(drive.session.nested, call.argv);
        if (ran.code !== 0) throw new SeatFault("unknown_effect", `wtype exited ${ran.code}: ${ran.stderr.trim()}`);
      },
      confirm: () => keepsFocus(drive),
    });
  }
}
