import { resolve } from "node:path";
import { AxError, splitAxRef } from "./ax-seat.ts";
import type { AxRef } from "./ax-seat.ts";
import type { Button } from "./helper.ts";
import { parseChord } from "./keys.ts";
import type { Chord } from "./keys.ts";
import type { Point } from "./target.ts";

// The command lines of the seat commands that act inside the seat, parsed
// once into typed requests. Every command that sends input needs `--con`,
// except `click --ax`, whose container comes from the accessibility node.

export const SEAT_ACTION_USAGE = [
  "tandem seat open [--a11y] [--json] -- <argv...>",
  "tandem seat windows [--json]",
  "tandem seat click (--con ID X Y | --ax <snapshot>:<ref>) [--button left|right|middle] [--double] [--json]",
  "tandem seat move --con ID X Y [--json]",
  "tandem seat drag --con ID X1 Y1 X2 Y2 [--json]",
  "tandem seat scroll --con ID X Y DY [--json]",
  "tandem seat type --con ID [--] TEXT [--json]",
  "tandem seat key --con ID CHORD [--json]",
  "tandem seat look [--con ID] [--out FILE] [--json]",
].join(" | ");

/** Where a click lands: a point in a container, or an accessibility node. */
export type ClickAt = { readonly conId: number; readonly point: Point } | { readonly axRef: AxRef };

export type SeatAction =
  | { readonly verb: "open"; readonly json: boolean; readonly a11y: boolean; readonly argv: readonly string[] }
  | { readonly verb: "windows"; readonly json: boolean }
  | ({ readonly verb: "click"; readonly json: boolean; readonly button: Button; readonly double: boolean } & ClickAt)
  | { readonly verb: "move"; readonly json: boolean; readonly conId: number; readonly point: Point }
  | { readonly verb: "drag"; readonly json: boolean; readonly conId: number; readonly from: Point; readonly to: Point }
  | { readonly verb: "scroll"; readonly json: boolean; readonly conId: number; readonly point: Point; readonly dy: number }
  | { readonly verb: "type"; readonly json: boolean; readonly conId: number; readonly text: string }
  | { readonly verb: "key"; readonly json: boolean; readonly conId: number; readonly chord: Chord }
  | { readonly verb: "look"; readonly json: boolean; readonly conId?: number; readonly out?: string };

export type SeatActionVerb = SeatAction["verb"];

const VERBS: readonly SeatActionVerb[] = ["open", "windows", "click", "move", "drag", "scroll", "type", "key", "look"];
const BUTTONS: readonly Button[] = ["left", "right", "middle"];
// Flags each verb takes; `true` marks a flag that takes a value.
const FLAGS: Readonly<Record<SeatActionVerb, Readonly<Record<string, boolean>>>> = {
  open: { "--a11y": false },
  windows: {},
  click: { "--con": true, "--ax": true, "--button": true, "--double": false },
  move: { "--con": true },
  drag: { "--con": true },
  scroll: { "--con": true },
  type: { "--con": true },
  key: { "--con": true },
  look: { "--con": true, "--out": true },
};

export class SeatUsageError extends Error {}

export function isSeatActionVerb(verb: string | undefined): verb is SeatActionVerb {
  return VERBS.some((candidate) => candidate === verb);
}

interface Split {
  readonly flags: ReadonlyMap<string, string>;
  readonly words: readonly string[];
  /** Whether `--` ended the flags. */
  readonly rest: boolean;
}

function split(verb: SeatActionVerb, args: readonly string[]): Split {
  const flags = new Map<string, string>();
  const words: string[] = [];
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at] ?? "";
    if (arg === "--") return { flags, words: [...words, ...args.slice(at + 1)], rest: true };
    if (arg === "--json") {
      flags.set(arg, "");
      continue;
    }
    const takesValue = FLAGS[verb][arg];
    if (takesValue === undefined) {
      if (arg.startsWith("-") && !/^-\d+$/.test(arg)) throw new SeatUsageError(`unknown argument for seat ${verb}: ${arg}`);
      words.push(arg);
      continue;
    }
    const value = takesValue ? args[at + 1] : "";
    // A flag in value position (`--out --json`) means the value is missing.
    if (value === undefined || value.startsWith("--")) throw new SeatUsageError(`${arg} needs a value`);
    flags.set(arg, value);
    if (takesValue) at += 1;
  }
  return { flags, words, rest: false };
}

function integer(text: string, what: string): number {
  const value = Number(text);
  if (!/^-?\d+$/.test(text) || !Number.isSafeInteger(value)) throw new SeatUsageError(`${what} must be an integer: ${text}`);
  return value;
}

function conId(flags: ReadonlyMap<string, string>, verb: string): number {
  const text = flags.get("--con");
  if (text === undefined) throw new SeatUsageError(`seat ${verb} needs --con ID`);
  const id = integer(text, "--con");
  if (id <= 0) throw new SeatUsageError(`--con must be a positive container id: ${text}`);
  return id;
}

function points(words: readonly string[], count: number, verb: string): number[] {
  if (words.length !== count) throw new SeatUsageError(`seat ${verb} takes ${count} numbers, got ${words.length}`);
  return words.map((word) => integer(word, "a coordinate"));
}

function button(text: string | undefined): Button {
  if (text === undefined) return "left";
  const found = BUTTONS.find((candidate) => candidate === text);
  if (found === undefined) throw new SeatUsageError(`--button must be one of ${BUTTONS.join(", ")}`);
  return found;
}

function one(words: readonly string[], what: string): string {
  const [word] = words;
  if (words.length !== 1 || word === undefined || word === "") throw new SeatUsageError(`exactly one ${what} is required`);
  return word;
}

function axRef(text: string): AxRef {
  try {
    return splitAxRef(text);
  } catch (e) {
    if (e instanceof AxError) throw new SeatUsageError(e.message);
    throw e;
  }
}

function clickAt(flags: ReadonlyMap<string, string>, words: readonly string[]): ClickAt {
  const ax = flags.get("--ax");
  if (ax === undefined) {
    const [x = 0, y = 0] = points(words, 2, "click");
    return { conId: conId(flags, "click"), point: { x, y } };
  }
  if (flags.has("--con") || words.length > 0) throw new SeatUsageError("seat click takes --ax <snapshot>:<ref> or --con ID X Y, not both");
  return { axRef: axRef(ax) };
}

function none(words: readonly string[], verb: string): void {
  if (words.length > 0) throw new SeatUsageError(`seat ${verb} takes no further arguments`);
}

export function parseSeatAction(verb: SeatActionVerb, args: readonly string[]): SeatAction {
  const { flags, words, rest } = split(verb, args);
  const json = flags.has("--json");
  switch (verb) {
    case "open":
      if (!rest || words.length === 0) throw new SeatUsageError("seat open needs -- followed by the program to start");
      return { verb, json, a11y: flags.has("--a11y"), argv: words };
    case "windows":
      none(words, verb);
      return { verb, json };
    case "click":
      return { verb, json, button: button(flags.get("--button")), double: flags.has("--double"), ...clickAt(flags, words) };
    case "move": {
      const [x = 0, y = 0] = points(words, 2, verb);
      return { verb, json, conId: conId(flags, verb), point: { x, y } };
    }
    case "drag": {
      const [x1 = 0, y1 = 0, x2 = 0, y2 = 0] = points(words, 4, verb);
      return { verb, json, conId: conId(flags, verb), from: { x: x1, y: y1 }, to: { x: x2, y: y2 } };
    }
    case "scroll": {
      const [x = 0, y = 0, dy = 0] = points(words, 3, verb);
      return { verb, json, conId: conId(flags, verb), point: { x, y }, dy };
    }
    case "type":
      return { verb, json, conId: conId(flags, verb), text: one(words, "text") };
    case "key": {
      const text = one(words, "chord");
      const chord = parseChord(text);
      if (chord === null) throw new SeatUsageError(`not a chord: ${text}`);
      return { verb, json, conId: conId(flags, verb), chord };
    }
    case "look": {
      none(words, verb);
      const out = flags.get("--out");
      if (out === "") throw new SeatUsageError("--out needs a file");
      return {
        verb,
        json,
        ...(flags.has("--con") ? { conId: conId(flags, verb) } : {}),
        ...(out === undefined ? {} : { out: resolve(out) }),
      };
    }
    default: {
      const unhandled: never = verb;
      throw new Error(`unhandled seat verb: ${String(unhandled)}`);
    }
  }
}
