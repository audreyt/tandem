import { describe, expect, test } from "bun:test";
import { defaultConfig, loadDecisionFile } from "../src/core/config.ts";
import { POLICY_TABLE, classify, normalizeChord, snapshotFrom } from "../src/core/policy.ts";
import type { Action, Decision, Origin, Ownership, PolicySnapshot, Target } from "../src/core/policy.ts";

const SNAPSHOT: PolicySnapshot = {
  deny_classes: defaultConfig.privacy.deny_classes,
  control_chords: ["F8", "SUPER + CTRL + Escape", "SUPER + CTRL + ALT + Escape", "SUPER + CTRL + Y"],
  allow_routes: ["omarchy audio output volume", "omarchy system", "omarchy system lock"],
  confirm_routes: ["omarchy system"],
  window_verbs: ["workspace", "fullscreen", "float", "close"],
  confirm_window_verbs: ["close"],
  keyed_windows: ["w-keyed"],
};

const NONE: Target = { kind: "none" };
const tool = (name: string): Action => ({ kind: "tool", tool: name });
const key = (...chords: string[]): Action => ({ kind: "key", chords });
const instant = (route: string): Action => ({ kind: "instant", route });
const verb = (name: string, origin: Origin): Action => ({ kind: "window_verb", verb: name, origin });
const seat = (...classes: string[]): Target => ({ kind: "seat", classes });
const layer = (namespace: string): Target => ({ kind: "layer", namespace });
const win = (ownership: Ownership, className = "org.tandem.fixture", stable_id = "w-new"): Target => ({
  kind: "window",
  stable_id,
  classes: [className],
  ownership,
});
const KEYED = win("handed_over", "org.tandem.fixture", "w-keyed");

type Row = readonly [label: string, action: Action, target: Target, decision: Decision, rule: string];

const ROWS: readonly Row[] = [
  ["deny class: look on a handed-over pinentry window", tool("look"), win("handed_over", "org.tandem.pinentryfixture"), "deny", "deny_class"],
  ["deny class: close on an owned password manager", tool("close"), win("owned", "Bitwarden"), "deny", "deny_class"],
  ["deny class: the Bitwarden extension popup under any browser profile", key("a"), win("owned", "chrome-nngceckbapebfimnlniiiahkandclblb-Default"), "deny", "deny_class"],
  ["deny class: a spoken window verb", verb("fullscreen", "microphone"), win("none", "1Password"), "deny", "deny_class"],
  ["deny class: input to a seat application", tool("seat.click"), seat("org.tandem.pinentryfixture"), "deny", "deny_class"],
  ["deny class: an accessibility write", tool("ax.press"), seat("org.tandem.nngceckbapebfimnlniiiahkandclblb"), "deny", "deny_class"],
  ["Tandem layer: captions", tool("look"), layer("tandem-captions"), "deny", "tandem_layer"],
  ["Tandem layer: approval card", key("Return"), layer("tandem-approval"), "deny", "tandem_layer"],
  ["control chord: on an owned window, other order and case", key("ctrl+super+escape"), win("owned"), "deny", "control_chord"],
  ["control chord: among other keys", key("a", "Super+Control+Y", "b"), win("owned"), "deny", "control_chord"],
  ["control chord: as the first key on a handed-over window", key("f8"), win("handed_over"), "deny", "control_chord"],
  ["control chord: in the seat", key("alt+ctrl+super+escape"), seat("org.tandem.fixture"), "deny", "control_chord"],
  ["not owned: look", tool("look"), win("none"), "deny", "not_owned"],
  ["not owned: key", key("a"), win("none"), "deny", "not_owned"],
  ["not owned: arrange", tool("arrange"), win("none"), "deny", "not_owned"],
  ["not owned: close", tool("close"), win("none"), "deny", "not_owned"],
  ["not owned: return", tool("return"), win("none"), "deny", "not_owned"],
  ["seat capture showing a deny-class window", tool("seat.look"), seat("org.tandem.fixture", "org.tandem.pinentryfixture"), "deny", "seat_capture_deny_class"],
  ["accessibility read of a deny-class application: tree", tool("ax.tree"), seat("org.tandem.pinentryfixture"), "deny", "ax_read_deny_class"],
  ["accessibility read of a deny-class application: find", tool("ax.find"), seat("polkit-gnome-authentication-agent-1"), "deny", "ax_read_deny_class"],
  ["close on a handed-over window", tool("close"), win("handed_over"), "confirm", "close_handed_over"],
  ["first key on a handed-over window", key("a"), win("handed_over"), "confirm", "first_key_handed_over"],
  ["risky chord: Return", key("Return"), KEYED, "confirm", "risky_chord_handed_over"],
  ["risky chord: KP_Enter", key("kp_enter"), KEYED, "confirm", "risky_chord_handed_over"],
  ["risky chord: Delete", key("DELETE"), KEYED, "confirm", "risky_chord_handed_over"],
  ["risky chord: ctrl+w", key("Ctrl+W"), KEYED, "confirm", "risky_chord_handed_over"],
  ["risky chord: ctrl+q", key("control + q"), KEYED, "confirm", "risky_chord_handed_over"],
  ["risky chord: alt+F4", key("ALT+f4"), KEYED, "confirm", "risky_chord_handed_over"],
  ["risky chord: ctrl+shift+w", key("shift+ctrl+w"), KEYED, "confirm", "risky_chord_handed_over"],
  ["risky chord: a newline inside typed text", key("h", "i", "Return"), KEYED, "confirm", "risky_chord_handed_over"],
  ["instant command on a confirm route", instant("omarchy system"), NONE, "confirm", "instant_confirm_route"],
  ["confirm window verb, even spoken at an owned window", verb("close", "microphone"), win("owned"), "confirm", "confirm_window_verb"],
  ["typed window verb at a window that is not owned", verb("float", "typed"), win("none"), "confirm", "window_verb_not_owned"],
  ["window verb from a transcribed file at a window that is not owned", verb("fullscreen", "file"), win("none"), "confirm", "window_verb_not_owned"],
  ["typed window verb with no window target", verb("workspace", "typed"), NONE, "confirm", "window_verb_not_owned"],
  ["instant command on an allowed route", instant("omarchy audio output volume"), NONE, "allow", "instant_allow_route"],
  ["spoken window verb at a window that is not owned", verb("float", "microphone"), win("none"), "allow", "window_verb"],
  ["spoken window verb with no window target", verb("workspace", "microphone"), NONE, "allow", "window_verb"],
  ["typed window verb at a handed-over window", verb("float", "typed"), win("handed_over"), "allow", "window_verb"],
  ["typed window verb at an owned window", verb("fullscreen", "typed"), win("owned"), "allow", "window_verb"],
  ["later key on a handed-over window", key("a", "ctrl+c", "shift+Return"), KEYED, "allow", "key_handed_over"],
  ["owned window: arrange", tool("arrange"), win("owned"), "allow", "owned_window"],
  ["owned window: close", tool("close"), win("owned"), "allow", "owned_window"],
  ["owned window: any key", key("Return", "ctrl+w"), win("owned"), "allow", "owned_window"],
  ["open", tool("open"), NONE, "allow", "open"],
  ["seat: input", tool("seat.click"), seat("org.tandem.fixture"), "allow", "seat"],
  ["seat: keys", key("Return", "alt+F4"), seat("org.tandem.fixture"), "allow", "seat"],
  ["seat: capture with no deny-class window", tool("seat.look"), seat("org.tandem.fixture", "foot"), "allow", "seat"],
  ["read-only: windows", tool("windows"), NONE, "allow", "read_only"],
  ["read-only: look on a handed-over window", tool("look"), win("handed_over"), "allow", "read_only"],
  ["read-only: wait on a window that is not owned", tool("wait"), win("none"), "allow", "read_only"],
  ["unmatched: an unknown tool", tool("format-disk"), NONE, "confirm", "unmatched"],
  ["unmatched: return on a handed-over window", tool("return"), win("handed_over"), "confirm", "unmatched"],
  ["unmatched: arrange on a handed-over window", tool("arrange"), win("handed_over"), "confirm", "unmatched"],
  ["unmatched: an instant route on no list", instant("omarchy capture screenshot"), NONE, "confirm", "unmatched"],
  ["unmatched: a spoken verb that is not a window verb", verb("minimize", "microphone"), win("owned"), "confirm", "unmatched"],
  ["unmatched: a layer that is not Tandem's", tool("look"), layer("waybar"), "confirm", "unmatched"],
];

function withHints<T extends object>(value: T): T {
  return { ...value, decision: "allow", approved: true, always_allow: true, ownership_override: "owned" };
}

describe("classify", () => {
  test.each(ROWS)("%s", (_label, action, target, decision, rule) => {
    expect(classify(action, target, SNAPSHOT)).toEqual({ decision, rule });
  });

  test("every rule of the table has a row, and so has the fallback", () => {
    const covered = new Set(ROWS.map((row) => row[4]));
    expect([...covered].sort()).toEqual([...POLICY_TABLE.map((rule) => rule.id), "unmatched"].sort());
  });

  test("the table lists deny before confirm before allow, under unique ids", () => {
    const rank: Record<Decision, number> = { deny: 0, confirm: 1, allow: 2 };
    const ranks = POLICY_TABLE.map((rule) => rank[rule.decision]);
    expect(ranks).toEqual([...ranks].sort());
    expect(new Set(POLICY_TABLE.map((rule) => rule.id)).size).toBe(POLICY_TABLE.length);
  });

  test("fields a caller adds to an action or a target change no verdict", () => {
    for (const [, action, target, decision, rule] of ROWS) {
      expect(classify(withHints(action), withHints(target), SNAPSHOT)).toEqual({ decision, rule });
    }
  });

  test("a handed-over window stops being first-key once it is recorded as keyed", () => {
    const target = win("handed_over", "org.tandem.fixture", "w-9");
    expect(classify(key("a"), target, SNAPSHOT).rule).toBe("first_key_handed_over");
    expect(classify(key("a"), target, { ...SNAPSHOT, keyed_windows: ["w-9"] })).toEqual({ decision: "allow", rule: "key_handed_over" });
  });
});

describe("normalizeChord", () => {
  test.each([
    ["CTRL + SUPER + Escape", "super+control+escape"],
    ["alt+F4", "ALT + f4"],
    ["ctrl+shift+w", "Shift+Ctrl+W"],
    ["mod4+mod1+x", "alt+super+x"],
    ["KP_Enter", " kp_enter "],
  ])("%s and %s are one chord", (left, right) => {
    expect(normalizeChord(left)).toBe(normalizeChord(right));
  });

  test.each([
    ["ctrl+w", "ctrl+shift+w"],
    ["Return", "shift+Return"],
    ["super+ctrl+escape", "super+ctrl+alt+escape"],
  ])("%s and %s are different chords", (left, right) => {
    expect(normalizeChord(left)).not.toBe(normalizeChord(right));
  });
});

describe("snapshotFrom", () => {
  const binds = loadDecisionFile("binds");

  function shippedChords(): string[] {
    if (typeof binds !== "object" || binds === null) throw new Error("config/defaults/binds.json is missing");
    return Object.values(binds).flatMap((entry: unknown) => {
      const chord: unknown = typeof entry === "object" && entry !== null && "chord" in entry ? entry.chord : undefined;
      return typeof chord === "string" ? [chord] : [];
    });
  }

  test("every chord of the shipped binds file is a control chord in any spelling", () => {
    const snapshot = snapshotFrom(defaultConfig, binds, []);
    const chords = shippedChords();
    expect(chords.length).toBeGreaterThan(0);
    expect(snapshot.control_chords).toEqual(chords);
    for (const chord of chords) {
      const respelled = chord.split("+").map((part) => part.trim().toLowerCase()).reverse();
      const modifiers = respelled.slice(1);
      const sent = [...modifiers, respelled[0]].join("+");
      expect(classify(key(sent), win("owned"), snapshot)).toEqual({ decision: "deny", rule: "control_chord" });
    }
  });

  test("the configuration feeds the deny classes and the instant lists; no binds file binds no chord", () => {
    const config = {
      ...defaultConfig,
      privacy: { ...defaultConfig.privacy, deny_classes: ["^secret-"] },
      instant: { allow_routes: ["r-allow"], confirm_routes: ["r-confirm"], window_verbs: ["float"], confirm_window_verbs: ["close"] },
    };
    const snapshot = snapshotFrom(config, undefined, ["w-1"]);
    expect(snapshot).toEqual({
      deny_classes: ["^secret-"],
      control_chords: [],
      allow_routes: ["r-allow"],
      confirm_routes: ["r-confirm"],
      window_verbs: ["float"],
      confirm_window_verbs: ["close"],
      keyed_windows: ["w-1"],
    });
    expect(classify(tool("look"), win("owned", "secret-vault"), snapshot).rule).toBe("deny_class");
    expect(classify(tool("look"), win("owned", "Bitwarden"), snapshot).rule).toBe("owned_window");
  });
});
