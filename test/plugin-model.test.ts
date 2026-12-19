// allow: SIZE_OK — this single test file holds the contract cases for the Quickshell `Model.js` helper.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { PAYLOAD_MAX_CHARS } from "../src/core/approval.ts";
import { PHASES, defaultState, validateState } from "../src/core/state.ts";
import type { TandemState } from "../src/core/state.ts";

// plugin/au.tandem/Model.js is the file QML imports. It is loaded here as it
// is, so what these tests exercise is what the shell runs.

interface Latch {
  epoch: number;
  stopped: boolean;
  readable: boolean;
}

interface Approval {
  id: string;
  payload_sha256: string;
  epoch: number;
  summary: string;
  payload: string;
  expiresMs: number;
}

interface View {
  valid: boolean;
  phase: string;
  glyph: string;
  role: string;
  labelKey: string;
  caption: { text: string; done: boolean; key: string };
  approval: Approval | null;
  last: { time: string; tool: string; outcome: string }[];
  seat: { up: boolean; backend: string };
}

interface ModelApi {
  PHASES: string[];
  ACTIONS: string[];
  PAYLOAD_MAX: number;
  CAPS: Record<string, number>;
  PHASE_VIEW: Record<string, { glyph: string; role: string }>;
  cap(value: unknown, max: number): string;
  parseLatch(text: string | null | undefined): Latch;
  view(stateInput: unknown, latch: Latch | null, phaseOverride: string): View;
  decisionFor(approval: Approval | null, decision: string): Record<string, unknown> | null;
  secondsLeft(expiresMs: number, nowMs: number): number;
  hints(input: unknown): { action: string; chord: string }[];
  chordFor(list: { action: string; chord: string }[], action: string): string;
  mergeCatalogs(texts: unknown[]): Record<string, string>;
}

const pluginDir = join(import.meta.dir, "..", "plugin", "au.tandem");
const Model = createRequire(import.meta.url)(join(pluginDir, "Model.js")) as ModelApi;

const MARKUP = "<b>x</b><img src=x>";

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function pending(payload: string, epoch = 7): NonNullable<TandemState["pending_approval"]> {
  return {
    id: "act-1",
    summary: "Close a window",
    payload_text: payload,
    payload_sha256: sha256(payload),
    epoch,
    expires_at: "2026-01-01T00:01:00.000Z",
  };
}

function stateWith(patch: Partial<TandemState>): TandemState {
  const state = { ...defaultState(), ...patch };
  expect(validateState(state).ok).toBe(true);
  return state;
}

function codePointCount(text: string): number {
  return [...text].length;
}

describe("state parsing", () => {
  test("a valid state file is read from text and from a decoded object alike", () => {
    const state = stateWith({ phase: "busy", seat: { up: true, backend: "sway" } });
    for (const input of [JSON.stringify(state), state]) {
      const view = Model.view(input, null, "");
      expect(view.valid).toBe(true);
      expect(view.phase).toBe("busy");
      expect(view.seat).toEqual({ up: true, backend: "sway" });
      expect(view.approval).toBeNull();
    }
  });

  test("a missing state file is the idle default", () => {
    for (const input of [null, undefined]) {
      const view = Model.view(input, null, "");
      expect(view.valid).toBe(true);
      expect(view.phase).toBe("idle");
    }
  });

  test.each(["not json", "", "[]", "42", "null", '"text"', "{"])("malformed state %p is the unknown state", (input) => {
    const view = Model.view(input, null, "");
    expect(view.valid).toBe(false);
    expect(view.phase).toBe("unknown");
    expect(view.glyph).toBe(Model.PHASE_VIEW["unknown"]?.glyph ?? "");
    expect(view.caption.text).toBe("");
    expect(view.approval).toBeNull();
    expect(view.last).toEqual([]);
  });

  test("fields of the wrong type are dropped one by one, never thrown on", () => {
    const view = Model.view({ phase: 3, caption: "x", pending_approval: [], last: {}, seat: null }, null, "");
    expect(view.phase).toBe("unknown");
    expect(view.caption.text).toBe("");
    expect(view.approval).toBeNull();
    expect(view.last).toEqual([]);
    expect(view.seat).toEqual({ up: false, backend: "" });
  });

  test("a state with only a caption still yields that caption", () => {
    const view = Model.view({ caption: { text: MARKUP } }, null, "");
    expect(view.caption.text).toBe(MARKUP);
  });

  test("the last actions are at most five, newest first", () => {
    const last = [1, 2, 3, 4, 5, 6, 7].map((n) => ({ t: "not a time", tool: `tool-${n}`, outcome: "applied" }));
    const view = Model.view({ last }, null, "");
    expect(view.last.map((entry) => entry.tool)).toEqual(["tool-7", "tool-6", "tool-5", "tool-4", "tool-3"]);
  });
});

describe("markup is kept as literal characters", () => {
  test("in every displayed field", () => {
    const state = stateWith({
      caption: { text: MARKUP, ts: MARKUP, done: false },
      pending_approval: { ...pending(MARKUP), summary: MARKUP },
      last: [{ t: MARKUP, tool: MARKUP, outcome: MARKUP }],
      seat: { up: true, backend: MARKUP },
    });
    const view = Model.view(JSON.stringify(state), null, "");
    expect(view.caption.text).toBe(MARKUP);
    expect(view.approval?.summary).toBe(MARKUP);
    expect(view.approval?.payload).toBe(MARKUP);
    expect(view.last[0]).toEqual({ time: MARKUP, tool: MARKUP, outcome: MARKUP });
    expect(view.seat.backend).toBe(MARKUP);
  });

  test("in chord hints", () => {
    expect(Model.hints({ binds: { stop: { chord: MARKUP } } })).toEqual([{ action: "stop", chord: MARKUP }]);
  });
});

describe("string caps", () => {
  test("cap counts code points and marks the cut", () => {
    expect(Model.cap("abcdef", 4)).toBe("abc\u2026");
    expect(Model.cap("abcd", 4)).toBe("abcd");
    expect(codePointCount(Model.cap("\u{1F600}".repeat(10), 4))).toBe(4);
    expect(Model.cap("\u{1F600}".repeat(10), 4).startsWith("\u{1F600}".repeat(3))).toBe(true);
    expect(Model.cap("\u6f22".repeat(10), 10)).toBe("\u6f22".repeat(10));
  });

  test("cap turns anything but a string into an empty string", () => {
    for (const value of [undefined, null, 5, true, {}, []]) expect(Model.cap(value, 8)).toBe("");
  });

  test("cap replaces control characters but keeps line breaks", () => {
    expect(Model.cap("a\u0000b\tc\u001bd\ne\u007f", 32)).toBe("a b c d\ne ");
  });

  test("every displayed string is capped, the approval payload is not", () => {
    const long = "\u8a9e".repeat(1000);
    const payload = "\u8a9e".repeat(PAYLOAD_MAX_CHARS);
    const view = Model.view(
      {
        phase: "awaiting_approval",
        caption: { text: long, ts: long, done: true },
        pending_approval: { ...pending(payload), summary: long },
        last: [{ t: long, tool: long, outcome: long }],
        seat: { up: true, backend: long },
      },
      null,
      "",
    );
    expect(codePointCount(view.caption.text)).toBe(Model.CAPS["caption"] ?? -1);
    expect(codePointCount(view.approval?.summary ?? "")).toBe(Model.CAPS["summary"] ?? -1);
    expect(codePointCount(view.last[0]?.time ?? "")).toBe(Model.CAPS["time"] ?? -1);
    expect(codePointCount(view.last[0]?.tool ?? "")).toBe(Model.CAPS["tool"] ?? -1);
    expect(codePointCount(view.last[0]?.outcome ?? "")).toBe(Model.CAPS["outcome"] ?? -1);
    expect(codePointCount(view.seat.backend)).toBe(Model.CAPS["backend"] ?? -1);
    expect(view.approval?.payload).toBe(payload);
    expect(codePointCount(Model.hints({ binds: { talk: long } })[0]?.chord ?? "")).toBe(Model.CAPS["chord"] ?? -1);
  });

  test("the payload limit is the requester's limit", () => {
    expect(Model.PAYLOAD_MAX).toBe(PAYLOAD_MAX_CHARS);
  });

  test("a payload of exactly the limit in astral code points is kept whole", () => {
    const payload = "\u{1F600}".repeat(PAYLOAD_MAX_CHARS);
    expect(Model.view({ pending_approval: pending(payload) }, null, "").approval?.payload).toBe(payload);
  });

  test("a payload over the limit is not displayed at all, so it cannot be approved", () => {
    const view = Model.view({ pending_approval: pending("x".repeat(PAYLOAD_MAX_CHARS + 1)) }, null, "");
    expect(view.approval).toBeNull();
    expect(Model.decisionFor(view.approval, "approve")).toBeNull();
  });
});

describe("the stop latch", () => {
  test("a missing latch file is epoch 0, not stopped", () => {
    expect(Model.parseLatch(null)).toEqual({ epoch: 0, stopped: false, readable: true });
    expect(Model.parseLatch(undefined)).toEqual({ epoch: 0, stopped: false, readable: true });
  });

  test.each([
    ["0 0", 0, false],
    ["0 0\n", 0, false],
    ["12 1\n", 12, true],
    ["12 0", 12, false],
  ])("line %p reads as epoch %p, stopped %p", (line, epoch, stopped) => {
    expect(Model.parseLatch(line)).toEqual({ epoch, stopped, readable: true });
  });

  test.each(["", "garbage", "1", "1 2", "01 1", "-1 0", "1 1 1", " 1 1", "1  1", "1 1\n\n", `${Number.MAX_SAFE_INTEGER} 0`])(
    "line %p is unreadable and so stopped",
    (line) => {
      expect(Model.parseLatch(line)).toEqual({ epoch: 0, stopped: true, readable: false });
    },
  );

  test("a set latch overrides every phase and an unreadable state", () => {
    const stopped = Model.parseLatch("3 1\n");
    for (const phase of PHASES) {
      expect(Model.view(stateWith({ phase }), stopped, "").phase).toBe("stopped");
    }
    expect(Model.view("not json", stopped, "").phase).toBe("stopped");
    expect(Model.view(null, stopped, "").phase).toBe("stopped");
    expect(Model.view(null, Model.parseLatch("garbage"), "").phase).toBe("stopped");
  });

  test("a clear latch leaves the phase alone", () => {
    expect(Model.view(stateWith({ phase: "routing" }), Model.parseLatch("3 0\n"), "").phase).toBe("routing");
  });
});

describe("phases", () => {
  test("the model knows exactly the phases the state schema allows", () => {
    expect(Model.PHASES).toEqual([...PHASES]);
  });

  test("every phase, stopped and unknown has a glyph of its own, a role and a label key", () => {
    const names = [...PHASES, "stopped", "unknown"];
    const roles = new Set(["foreground", "accent", "warning", "urgent", "muted"]);
    const glyphs = new Set<string>();
    for (const name of names) {
      const view = Model.view(null, null, name);
      expect(view.phase).toBe(name);
      expect(view.labelKey).toBe(`phase.${name}`);
      expect(codePointCount(view.glyph)).toBe(1);
      expect(roles.has(view.role)).toBe(true);
      glyphs.add(view.glyph);
    }
    expect(glyphs.size).toBe(names.length);
  });

  test("the roles that carry meaning are fixed", () => {
    expect(Model.view(null, null, "idle").role).toBe("foreground");
    expect(Model.view(null, null, "awaiting_approval").role).toBe("warning");
    expect(Model.view(null, null, "stopped").role).toBe("urgent");
    expect(Model.view(null, null, "unknown").role).toBe("muted");
  });

  test("a phase override wins over the state, and an unknown name is the unknown state", () => {
    expect(Model.view(stateWith({ phase: "idle" }), null, "busy").phase).toBe("busy");
    expect(Model.view(stateWith({ phase: "idle" }), null, "stopped").phase).toBe("stopped");
    expect(Model.view(stateWith({ phase: "idle" }), null, "constructor").phase).toBe("unknown");
    expect(Model.view(stateWith({ phase: "idle" }), null, "nonsense").phase).toBe("unknown");
  });

  test("a phase name the schema does not allow is the unknown state", () => {
    for (const phase of ["thinking", "stopped", "constructor", "__proto__", ""]) {
      expect(Model.view({ phase }, null, "").phase).toBe("unknown");
    }
  });
});

describe("the decision", () => {
  const payload = 'bun install --frozen-lockfile "<b>x</b>"';
  const request = pending(payload, 7);
  const state = stateWith({ phase: "awaiting_approval", pending_approval: request });

  test("is built from the displayed request and nothing else", () => {
    const view = Model.view(JSON.stringify(state), Model.parseLatch("7 0\n"), "");
    for (const decision of ["approve", "deny"]) {
      expect(Model.decisionFor(view.approval, decision)).toEqual({
        id: request.id,
        decision,
        payload_sha256: request.payload_sha256,
        epoch: request.epoch,
      });
    }
  });

  test("carries id and hash verbatim, however long", () => {
    const id = `act-${"z".repeat(500)}`;
    const view = Model.view({ pending_approval: { ...request, id } }, null, "");
    expect(Model.decisionFor(view.approval, "approve")?.["id"]).toBe(id);
  });

  test("is not built without a displayed request", () => {
    expect(Model.decisionFor(null, "approve")).toBeNull();
    expect(Model.decisionFor(Model.view(defaultState(), null, "").approval, "deny")).toBeNull();
  });

  test("is not built for any word but approve or deny", () => {
    const view = Model.view(state, null, "");
    for (const word of ["", "yes", "approved", "APPROVE", "true"]) expect(Model.decisionFor(view.approval, word)).toBeNull();
  });

  test("a stopped latch or another epoch takes the request off display", () => {
    expect(Model.view(state, Model.parseLatch("7 1\n"), "").approval).toBeNull();
    expect(Model.view(state, Model.parseLatch("8 0\n"), "").approval).toBeNull();
    expect(Model.view(state, Model.parseLatch("garbage"), "").approval).toBeNull();
    expect(Model.view(state, Model.parseLatch("7 0\n"), "").approval).not.toBeNull();
  });

  test.each([
    ["no id", { id: "" }],
    ["a numeric id", { id: 5 }],
    ["no hash", { payload_sha256: undefined }],
    ["a text epoch", { epoch: "7" }],
    ["a fractional epoch", { epoch: 7.5 }],
    ["no payload", { payload_text: undefined }],
  ])("a request with %s is not displayed", (_name, patch) => {
    expect(Model.view({ pending_approval: { ...request, ...patch } }, null, "").approval).toBeNull();
  });
});

describe("countdown", () => {
  test("counts whole seconds up, never below zero, and -1 when unknown", () => {
    expect(Model.secondsLeft(10_000, 0)).toBe(10);
    expect(Model.secondsLeft(10_000, 9_001)).toBe(1);
    expect(Model.secondsLeft(10_000, 10_000)).toBe(0);
    expect(Model.secondsLeft(10_000, 99_000)).toBe(0);
    expect(Model.secondsLeft(Number.NaN, 0)).toBe(-1);
  });

  test("an expiry that is not a time is unknown", () => {
    const view = Model.view({ pending_approval: { ...pending("x"), expires_at: "soon" } }, null, "");
    expect(Model.secondsLeft(view.approval?.expiresMs ?? 0, 0)).toBe(-1);
  });
});

describe("chord hints", () => {
  const binds = JSON.parse(readFileSync(join(import.meta.dir, "..", "config", "defaults", "binds.json"), "utf8")) as Record<
    string,
    { chord?: string }
  >;

  test("the repository's binds give one hint per action, in the model's order", () => {
    const hints = Model.hints(JSON.stringify({ binds }));
    expect(hints.map((hint) => hint.action)).toEqual(Model.ACTIONS);
    for (const hint of hints) expect(hint.chord).toBe(binds[hint.action]?.chord ?? "");
    expect(Model.chordFor(hints, "approve")).toBe(binds["approve"]?.chord ?? "");
  });

  test("an action without a chord is left out, and unknown actions are ignored", () => {
    const hints = Model.hints({ binds: { talk: null, stop: { chord: "F9" }, launch: { chord: "F1" }, deny: "F10" } });
    expect(hints).toEqual([
      { action: "stop", chord: "F9" },
      { action: "deny", chord: "F10" },
    ]);
    expect(Model.chordFor(hints, "talk")).toBe("");
  });

  test.each([null, undefined, "not json", "[]", { binds: [] }, { binds: "x" }])("unusable input %p gives no hints", (input) => {
    expect(Model.hints(input)).toEqual([]);
  });
});

describe("catalogs", () => {
  const english = readFileSync(join(pluginDir, "i18n", "en.json"), "utf8");
  const chinese = readFileSync(join(pluginDir, "i18n", "zh-TW.json"), "utf8");

  test("both languages carry the same keys", () => {
    expect(Object.keys(JSON.parse(chinese) as object).sort()).toEqual(Object.keys(JSON.parse(english) as object).sort());
  });

  test("every key the model can ask for exists", () => {
    const catalog = Model.mergeCatalogs([english]);
    for (const name of [...PHASES, "stopped", "unknown"]) expect(catalog).toHaveProperty([`phase.${name}`]);
    for (const action of Model.ACTIONS) expect(catalog).toHaveProperty([`chord.${action}`]);
  });

  test("a later catalog wins, and a broken one contributes nothing", () => {
    expect(Model.mergeCatalogs(['{"a":"1","b":"2"}', "not json", '{"b":"3","c":5,"d":""}', ""])).toEqual({ a: "1", b: "3" });
  });
});
