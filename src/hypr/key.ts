import { ConfigError, decisionFilePath, loadDecisionFile } from "../core/config.ts";
import { escapeLuaString, luaInteger } from "./dispatch.ts";

// Targeted keys for host windows: what the key matrix (key-support.json)
// allows, how a chord or one typed character becomes one key, and the Lua
// that sends that key inside the compositor call that also asserts the
// target (dispatch.ts puts the assertion in front of this body, so the local
// `target` is the asserted window).

export type Capability = "shortcut" | "text";

interface Toolkit {
  readonly pattern: RegExp;
  readonly shortcut: boolean;
  readonly text: boolean;
}

export interface KeySupport {
  readonly toolkits: readonly Toolkit[];
  /** Whether a targeted key makes the owner's focused window see a focus
   * change; when true the owner's quiet time is checked before each key. */
  readonly focus_swap_visible: boolean | "unmeasured";
}

/** Without the decision file nothing was measured, so nothing is supported. */
const UNMEASURED: KeySupport = { toolkits: [], focus_swap_visible: "unmeasured" };

function invalid(key: string, expected: string): never {
  throw new ConfigError(`invalid key-support decision file ${decisionFilePath("key-support")}: ${key}: expected ${expected}`, {
    key,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toolkit(pattern: string, value: unknown): Toolkit {
  const key = `toolkits.${pattern}`;
  if (!isRecord(value)) invalid(key, "an object");
  const { shortcut, text } = value;
  if (typeof shortcut !== "boolean") invalid(`${key}.shortcut`, "a boolean");
  if (typeof text !== "boolean") invalid(`${key}.text`, "a boolean");
  try {
    return { pattern: new RegExp(pattern), shortcut, text };
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    return invalid(key, `a valid regular expression (${e.message})`);
  }
}

export function parseKeySupport(value: unknown): KeySupport {
  if (!isRecord(value)) invalid("key-support", "an object");
  const { toolkits, focus_swap_visible } = value;
  if (!isRecord(toolkits)) invalid("toolkits", "an object");
  if (typeof focus_swap_visible !== "boolean" && focus_swap_visible !== "unmeasured") {
    invalid("focus_swap_visible", 'a boolean or "unmeasured"');
  }
  return {
    toolkits: Object.entries(toolkits).map(([pattern, entry]) => toolkit(pattern, entry)),
    focus_swap_visible,
  };
}

export function loadKeySupport(): KeySupport {
  const value = loadDecisionFile("key-support");
  return value === undefined ? UNMEASURED : parseKeySupport(value);
}

/** A class is supported when some toolkit pattern matches it and every
 * pattern that matches it proved the capability. */
export function supports(support: KeySupport, initialClass: string, capability: Capability): boolean {
  const matching = support.toolkits.filter((entry) => entry.pattern.test(initialClass));
  return matching.length > 0 && matching.every((entry) => entry[capability]);
}

/** One key as Hyprland's dispatchers take it: modifier names joined by a
 * space and a key symbol name. */
export interface KeyStroke {
  readonly mods: string;
  readonly key: string;
}

export interface KeyUnit {
  readonly kind: "shortcut" | "character";
  readonly stroke: KeyStroke;
}

const MODIFIERS: Readonly<Record<string, string>> = {
  ctrl: "CTRL", control: "CTRL",
  alt: "ALT", mod1: "ALT",
  shift: "SHIFT",
  super: "SUPER", win: "SUPER", logo: "SUPER", mod4: "SUPER", meta: "SUPER",
};
const KEY_NAME = /^[A-Za-z0-9_]+$/;

/** `ctrl+a`, `SUPER + SHIFT + Return`: modifiers and exactly one key symbol
 * name. Null for anything else. */
export function parseChord(chord: string): KeyStroke | null {
  const mods = new Set<string>();
  let key: string | null = null;
  for (const part of chord.split("+")) {
    const word = part.trim();
    const modifier = MODIFIERS[word.toLowerCase()];
    if (modifier !== undefined) mods.add(modifier);
    else if (key === null && KEY_NAME.test(word)) key = word;
    else return null;
  }
  return key === null ? null : { mods: [...mods].sort().join(" "), key };
}

// The keys of a US layout. A character outside these tables has no key.
const UNSHIFTED: Readonly<Record<string, string>> = {
  " ": "space", "\n": "Return", "\t": "Tab", "-": "minus", "=": "equal", "[": "bracketleft", "]": "bracketright",
  "\\": "backslash", ";": "semicolon", "'": "apostrophe", "`": "grave", ",": "comma", ".": "period", "/": "slash",
};
const SHIFTED: Readonly<Record<string, string>> = {
  "!": "1", "@": "2", "#": "3", $: "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0",
  _: "minus", "+": "equal", "{": "bracketleft", "}": "bracketright", "|": "backslash", ":": "semicolon",
  '"': "apostrophe", "~": "grave", "<": "comma", ">": "period", "?": "slash",
};

export function characterStroke(character: string): KeyStroke | null {
  if (/^[a-z0-9]$/.test(character)) return { mods: "", key: character };
  if (/^[A-Z]$/.test(character)) return { mods: "SHIFT", key: character.toLowerCase() };
  const plain = UNSHIFTED[character];
  if (plain !== undefined) return { mods: "", key: plain };
  const shifted = SHIFTED[character];
  return shifted === undefined ? null : { mods: "SHIFT", key: shifted };
}

export function chordName(stroke: KeyStroke): string {
  return [...stroke.mods.split(" ").filter((mod) => mod !== "").map((mod) => mod.toLowerCase()), stroke.key].join("+");
}

export const SENT = "sent";
export const QUIET_REFUSALS = ["module_missing", "key_tracker_unproven", "owner_typing"] as const;
export type QuietRefusal = (typeof QUIET_REFUSALS)[number];

export interface KeyLuaOptions {
  /** `key.quiet_s` when the quiet rule applies, null when it does not. */
  readonly quietS: number | null;
  /** Set `o.tandem_sending` around each send (hypr.json key_event). */
  readonly markSending: boolean;
}

// The owner's last key time is `os.time()` in whole seconds (hypr/tandem.lua),
// so the age is a whole number and `age < quiet_s` holds exactly when
// `age < ceil(quiet_s)`: the bound enters Lua as an integer.
function quietLua(quietS: number): string {
  return (
    `local last = o and o.tandem_last_key ` +
    `if last == nil then return "module_missing" end ` +
    `if last == 0 then return "key_tracker_unproven" end ` +
    `if os.time() - last < ${luaInteger(Math.ceil(quietS))} then return "owner_typing" end`
  );
}

// The flag goes back down even when the send raises: a flag left up would
// hide the owner's own keys from the tracker and let the quiet rule pass.
const SEND_MARKED =
  `local function send(d) if o ~= nil then o.tandem_sending = true end ` +
  `local ok, failure = pcall(hl.dispatch, d) ` +
  `if o ~= nil then o.tandem_sending = false end ` +
  `if not ok then error(failure, 0) end end`;
const SEND_PLAIN = `local function send(d) hl.dispatch(d) end`;

function strokeFields(stroke: KeyStroke): string {
  return `mods = ${escapeLuaString(stroke.mods)}, key = ${escapeLuaString(stroke.key)}`;
}

/** The body for runInCompositor({ target }) that sends one key to `target`.
 * A character's key-up is scheduled before its key-down is sent, in the same
 * call, so no stop and no failure after this call can leave the key held. */
export function keyLua(unit: KeyUnit, options: KeyLuaOptions): string {
  const parts = [
    `local sel = "address:" .. target.address`,
    options.markSending ? SEND_MARKED : SEND_PLAIN,
    ...(options.quietS === null ? [] : [quietLua(options.quietS)]),
  ];
  const fields = strokeFields(unit.stroke);
  switch (unit.kind) {
    case "shortcut":
      parts.push(`send(hl.dsp.send_shortcut({ ${fields}, window = sel }))`);
      break;
    case "character":
      parts.push(
        `local id = tostring(target.stable_id) ` +
          `hl.timer(function() local w = hl.get_window(sel) if w ~= nil and tostring(w.stable_id) == id then ` +
          `send(hl.dsp.send_key_state({ ${fields}, state = "up", window = sel })) end end, { timeout = 50, type = "oneshot" }) ` +
          `send(hl.dsp.send_key_state({ ${fields}, state = "down", window = sel }))`,
      );
      break;
  }
  parts.push(`return ${escapeLuaString(SENT)}`);
  return parts.join(" ");
}
