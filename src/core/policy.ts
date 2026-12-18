import { isDeniedClass } from "./config.ts";
import type { TandemConfig } from "./config.ts";

// The effect-class policy: one ordered rule table and one pure function.
// `classify` returns the first rule that matches, and the table lists every
// deny rule before every confirm rule before every allow rule, so a deny
// always wins and an allow is reached only when nothing stricter applies.
// An action no rule matches is `confirm`.
//
// Nothing an agent says can lower a decision: `classify` reads the action,
// the target and a snapshot built from the owner's configuration and the
// record of earlier keys, and it has no override, no "always allow" scope
// and no per-request hint. Bump POLICY_VERSION whenever a rule changes.

export const POLICY_VERSION = 1;

export type Decision = "allow" | "confirm" | "deny";
export type Ownership = "owned" | "handed_over" | "none";
/** Where a front-door utterance came from. Only `tandem listen` records
 * from the microphone; text an agent hands to `tandem say` is `typed`. */
export type Origin = "microphone" | "typed" | "file";

export type Action =
  /** A tool by its name: `look`, `arrange`, `close`, `return`, `open`,
   * `windows`, `seat.click`, `ax.tree` and so on. Key presses are never
   * passed as a tool; they are the `key` action below. */
  | { readonly kind: "tool"; readonly tool: string }
  /** Keys sent to a host window or typed in the seat: every chord the action
   * will press, in order. Typed text lists a newline as `Return`. */
  | { readonly kind: "key"; readonly chords: readonly string[] }
  /** Front-door actions: an instant command by its catalogue route, and a
   * window verb (`workspace`, `fullscreen`, `float`, `close`). */
  | { readonly kind: "instant"; readonly route: string }
  | { readonly kind: "window_verb"; readonly verb: string; readonly origin: Origin };

export type Target =
  | { readonly kind: "none" }
  /** A host window. `classes` holds every name it is known by (class and
   * initial class). */
  | { readonly kind: "window"; readonly stable_id: string; readonly classes: readonly string[]; readonly ownership: Ownership }
  | { readonly kind: "layer"; readonly namespace: string }
  /** The seat. `classes` holds the app id of every seat window the action
   * shows or acts on: all windows inside a capture rectangle, or the one
   * application an input or an accessibility call addresses. */
  | { readonly kind: "seat"; readonly classes: readonly string[] };

export interface PolicySnapshot {
  readonly deny_classes: readonly string[];
  readonly control_chords: readonly string[];
  readonly allow_routes: readonly string[];
  readonly confirm_routes: readonly string[];
  readonly window_verbs: readonly string[];
  readonly confirm_window_verbs: readonly string[];
  /** Stable ids of the handed-over windows that already received a key the
   * owner approved. */
  readonly keyed_windows: readonly string[];
}

export interface Verdict {
  readonly decision: Decision;
  readonly rule: string;
}

export interface PolicyRule {
  readonly id: string;
  readonly decision: Decision;
  readonly matches: (action: Action, target: Target, snapshot: PolicySnapshot) => boolean;
}

export const TANDEM_LAYERS: readonly string[] = ["tandem-captions", "tandem-approval"];
export const RISKY_CHORDS: readonly string[] = ["Return", "KP_Enter", "Delete", "ctrl+w", "ctrl+q", "alt+F4", "ctrl+shift+w"];
/** Tools that act on one host window and are refused on a window the owner
 * neither opened through Tandem nor handed over. `key` is the key action. */
export const HOST_WINDOW_TOOLS: readonly string[] = ["look", "arrange", "close", "return"];
export const AX_READ_TOOLS: readonly string[] = ["ax.tree", "ax.find"];
export const READ_ONLY_TOOLS: readonly string[] = [
  "windows", "wait", "look", "status", "doctor", "replay", "audit", "config", "skill",
  "seat.status", "seat.windows", "seat.look", ...AX_READ_TOOLS,
];

const MODIFIERS: Readonly<Record<string, string>> = {
  ctrl: "ctrl", control: "ctrl",
  alt: "alt", mod1: "alt",
  shift: "shift",
  super: "super", win: "super", logo: "super", mod4: "super", meta: "super",
};

/** One spelling per chord: lower case, modifiers under one name each and in
 * a fixed order, the key last. `CTRL + SUPER + Escape` and
 * `super+control+escape` are the same chord. */
export function normalizeChord(chord: string): string {
  const modifiers = new Set<string>();
  let key = "";
  for (const part of chord.split("+")) {
    const name = part.trim().toLowerCase();
    if (name === "") continue;
    const modifier = MODIFIERS[name];
    if (modifier === undefined) key = name;
    else modifiers.add(modifier);
  }
  return [...[...modifiers].sort(), key].join("+");
}

const RISKY = new Set(RISKY_CHORDS.map(normalizeChord));

function isTool(action: Action, names: readonly string[]): boolean {
  return action.kind === "tool" && names.includes(action.tool);
}

function onWindow(target: Target, ...ownership: Ownership[]): target is Extract<Target, { kind: "window" }> {
  return target.kind === "window" && ownership.includes(target.ownership);
}

function hasDeniedClass(target: Target, snapshot: PolicySnapshot): boolean {
  if (target.kind !== "window" && target.kind !== "seat") return false;
  return target.classes.some((name) => isDeniedClass(name, snapshot.deny_classes));
}

function pressesAny(action: Action, chords: ReadonlySet<string>): boolean {
  return action.kind === "key" && action.chords.some((chord) => chords.has(normalizeChord(chord)));
}

export const POLICY_TABLE: readonly PolicyRule[] = [
  {
    id: "tandem_layer",
    decision: "deny",
    matches: (_action, target) => target.kind === "layer" && TANDEM_LAYERS.includes(target.namespace),
  },
  {
    id: "control_chord",
    decision: "deny",
    matches: (action, _target, snapshot) => pressesAny(action, new Set(snapshot.control_chords.map(normalizeChord))),
  },
  {
    id: "seat_capture_deny_class",
    decision: "deny",
    matches: (action, target, snapshot) =>
      isTool(action, ["seat.look"]) && target.kind === "seat" && hasDeniedClass(target, snapshot),
  },
  {
    id: "ax_read_deny_class",
    decision: "deny",
    matches: (action, target, snapshot) => isTool(action, AX_READ_TOOLS) && hasDeniedClass(target, snapshot),
  },
  { id: "deny_class", decision: "deny", matches: (_action, target, snapshot) => hasDeniedClass(target, snapshot) },
  {
    id: "not_owned",
    decision: "deny",
    matches: (action, target) => (action.kind === "key" || isTool(action, HOST_WINDOW_TOOLS)) && onWindow(target, "none"),
  },
  {
    id: "close_handed_over",
    decision: "confirm",
    matches: (action, target) => isTool(action, ["close"]) && onWindow(target, "handed_over"),
  },
  {
    id: "first_key_handed_over",
    decision: "confirm",
    matches: (action, target, snapshot) =>
      action.kind === "key" && onWindow(target, "handed_over") && !snapshot.keyed_windows.includes(target.stable_id),
  },
  {
    id: "risky_chord_handed_over",
    decision: "confirm",
    matches: (action, target) => pressesAny(action, RISKY) && onWindow(target, "handed_over"),
  },
  {
    id: "instant_confirm_route",
    decision: "confirm",
    matches: (action, _target, snapshot) => action.kind === "instant" && snapshot.confirm_routes.includes(action.route),
  },
  {
    id: "confirm_window_verb",
    decision: "confirm",
    matches: (action, _target, snapshot) =>
      action.kind === "window_verb" && snapshot.confirm_window_verbs.includes(action.verb),
  },
  {
    // A verb with no window target (`workspace N`) follows the same rule.
    id: "window_verb_not_owned",
    decision: "confirm",
    matches: (action, target) =>
      action.kind === "window_verb" && action.origin !== "microphone" && !onWindow(target, "owned", "handed_over"),
  },
  {
    id: "instant_allow_route",
    decision: "allow",
    matches: (action, _target, snapshot) => action.kind === "instant" && snapshot.allow_routes.includes(action.route),
  },
  {
    id: "window_verb",
    decision: "allow",
    matches: (action, target, snapshot) =>
      action.kind === "window_verb" &&
      snapshot.window_verbs.includes(action.verb) &&
      (target.kind === "window" || target.kind === "none"),
  },
  {
    // Reached only by a key that is neither the first on its window nor risky.
    id: "key_handed_over",
    decision: "allow",
    matches: (action, target) => action.kind === "key" && onWindow(target, "handed_over"),
  },
  {
    id: "owned_window",
    decision: "allow",
    matches: (action, target) => (action.kind === "tool" || action.kind === "key") && onWindow(target, "owned"),
  },
  // The window `open` creates is owned from the moment it exists.
  { id: "open", decision: "allow", matches: (action, target) => isTool(action, ["open"]) && target.kind === "none" },
  {
    id: "seat",
    decision: "allow",
    matches: (action, target) => (action.kind === "tool" || action.kind === "key") && target.kind === "seat",
  },
  {
    id: "read_only",
    decision: "allow",
    matches: (action, target) => isTool(action, READ_ONLY_TOOLS) && target.kind !== "layer",
  },
];

export const UNMATCHED: Verdict = { decision: "confirm", rule: "unmatched" };

export function classify(action: Action, target: Target, snapshot: PolicySnapshot): Verdict {
  const rule = POLICY_TABLE.find((candidate) => candidate.matches(action, target, snapshot));
  return rule === undefined ? UNMATCHED : { decision: rule.decision, rule: rule.id };
}

/** Every chord in a binds decision file (`config/defaults/binds.json`):
 * `{<name>: {chord, mode}}`. A missing file binds no chord. */
function controlChords(binds: unknown): string[] {
  if (typeof binds !== "object" || binds === null) return [];
  const chords: string[] = [];
  for (const entry of Object.values(binds)) {
    if (typeof entry !== "object" || entry === null) continue;
    const chord: unknown = (entry as Record<string, unknown>)["chord"];
    if (typeof chord === "string") chords.push(chord);
  }
  return chords;
}

/** The snapshot `classify` reads, from the loaded configuration, the binds
 * decision file (`loadDecisionFile("binds")`) and the handed-over windows
 * that already received an approved key. */
export function snapshotFrom(config: TandemConfig, binds: unknown, keyedWindows: readonly string[]): PolicySnapshot {
  return {
    deny_classes: config.privacy.deny_classes,
    control_chords: controlChords(binds),
    allow_routes: config.instant.allow_routes,
    confirm_routes: config.instant.confirm_routes,
    window_verbs: config.instant.window_verbs,
    confirm_window_verbs: config.instant.confirm_window_verbs,
    keyed_windows: keyedWindows,
  };
}
