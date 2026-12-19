// allow: SIZE_OK — the plan names this one file for seat launch, input, capture and the seat stop effect
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tailAuditLog } from "../src/core/audit.ts";
import { capturesDir } from "../src/core/captures.ts";
import { EXIT } from "../src/core/exit.ts";
import { readJournal } from "../src/core/journal.ts";
import type { JournalRecord } from "../src/core/journal.ts";
import { stop } from "../src/core/latch.ts";
import { acquireLock } from "../src/core/lock.ts";
import { readState, updateState } from "../src/core/state.ts";
import { isSeatActionVerb } from "../src/seat/args.ts";
import { runSeatAction } from "../src/seat/commands.ts";
import { SEAT_LOCK } from "../src/seat/lifecycle.ts";
import { seatPaths } from "../src/seat/status.ts";
import type { SeatPaths } from "../src/seat/status.ts";
import { EFFECTS_DIR, runStopEffects } from "../src/stop/registry.ts";
import { releaseSeatInput, run as runSeatEffect } from "../src/stop/effects/seat.ts";
import { FakeHelper, FakeSeatHost, FakeSwayIpc, PNG } from "./support/fake-seat-input.ts";
import type { FakeWindow, SpawnCall } from "./support/fake-seat-input.ts";

// Nothing in this file starts swaymsg, wtype, grim, systemctl or the seat
// input helper: FakeSeatHost plays the programs, and the helper and sway's
// event socket are doubles listening on real Unix sockets. Time is manual.

const repoRoot = join(import.meta.dir, "..");
const DISPLAY = "wayland-7";
const HOST_DISPLAY = "host-0";
const HOST_SWAYSOCK = "/host/sway.sock";
/** Environment that would change what the code under test resolves. */
const AMBIENT = ["TANDEM_SEAT_JSON", "TANDEM_SEAT_BACKEND", "TANDEM_BINDS_JSON", "TANDEM_PRIVACY_DENY_CLASSES", "TANDEM_CLIENT"];

const A: FakeWindow = { id: 11, pid: 7001, app_id: "org.tandem.fixture", rect: { x: 0, y: 0, width: 640, height: 800 } };
const B: FakeWindow = { id: 12, pid: 7002, app_id: "org.tandem.other", rect: { x: 640, y: 0, width: 640, height: 800 } };
const PINENTRY: FakeWindow = { id: 14, pid: 7004, app_id: "org.tandem.pinentryfixture", rect: { x: 900, y: 100, width: 200, height: 100 } };

const savedEnv = new Map<string, string | undefined>();

function setEnv(name: string, value: string | undefined): void {
  if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function restoreEnv(): void {
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  savedEnv.clear();
}

const isQuery = (call: SpawnCall, what: string): boolean => call.argv[0] === "swaymsg" && call.argv[5] === what;

describe("seat input, capture and launch", () => {
  let scratch = "";
  let paths: SeatPaths;
  let host: FakeSeatHost;
  let helper: FakeHelper;

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "tandem-seat-input-"));
    for (const name of AMBIENT) setEnv(name, undefined);
    setEnv("TANDEM_RUNTIME_DIR", join(scratch, "run"));
    setEnv("TANDEM_STATE_DIR", join(scratch, "state"));
    setEnv("TANDEM_CONFIG", join(scratch, "config.toml"));
    setEnv("WAYLAND_DISPLAY", HOST_DISPLAY);
    setEnv("SWAYSOCK", HOST_SWAYSOCK);
    paths = seatPaths();
    mkdirSync(paths.dir, { recursive: true });
    writeFileSync(paths.display, `${DISPLAY}\n`);
    host = new FakeSeatHost();
    host.windows = [A, B];
    host.ticks.set(A.pid, "5001");
    host.ticks.set(B.pid, "5002");
    host.focus = { tandem: A.id, owner: B.id };
    helper = FakeHelper.start(paths.inputSock);
  });

  afterEach(() => {
    helper.stop();
    restoreEnv();
    rmSync(scratch, { recursive: true, force: true });
  });

  interface Ran {
    readonly code: number;
    readonly json: Record<string, unknown> | null;
  }

  async function seat(...argv: string[]): Promise<Ran> {
    const [verb, ...rest] = argv;
    if (!isSeatActionVerb(verb)) throw new Error(`not a seat action: ${String(verb)}`);
    const out: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => {
      out.push(String(line));
    });
    const error = spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const code = await runSeatAction(verb, rest, host);
      const last = out.at(-1);
      const json = argv.includes("--json") && last !== undefined ? (JSON.parse(last) as Record<string, unknown>) : null;
      return { code, json };
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  }

  function useDecision(change: Readonly<Record<string, unknown>>): void {
    const measured: unknown = JSON.parse(readFileSync(join(repoRoot, "config", "defaults", "seat.json"), "utf8"));
    const path = join(scratch, "seat.json");
    writeFileSync(path, JSON.stringify({ ...(measured as Record<string, unknown>), ...change }));
    setEnv("TANDEM_SEAT_JSON", path);
  }

  /** Each unit of `tool`, as the kinds of its journal records in order. */
  function units(tool: string): string[][] {
    const byAction = new Map<string, JournalRecord[]>();
    for (const record of readJournal(() => undefined)) {
      if (record.tool !== tool || record.action_id === undefined) continue;
      byAction.set(record.action_id, [...(byAction.get(record.action_id) ?? []), record]);
    }
    return [...byAction.values()].map((records) => records.map((record) => record.kind));
  }

  function lastOutcome(tool: string): string | undefined {
    return readJournal(() => undefined).filter((record) => record.tool === tool).at(-1)?.outcome;
  }

  function nestedCalls(): SpawnCall[] {
    return host.calls.filter((call) => call.env !== null);
  }

  describe("pointer", () => {
    test("click sends move, press and release to the helper socket, each as one journaled unit", async () => {
      const ran = await seat("click", "--con", "11", "100", "200", "--json");
      expect(ran.code).toBe(EXIT.OK);
      expect(ran.json).toEqual({ ok: true, con_id: 11, units: 3 });
      expect(helper.requests).toEqual([
        { cmd: "move", x: 100, y: 200 },
        { cmd: "button", button: "left", state: "pressed" },
        { cmd: "button", button: "left", state: "released" },
      ]);
      expect(units("seat.click")).toEqual(Array(3).fill(["action.dispatching", "action.applied"]));
    });

    test("click --double --button right presses and releases twice", async () => {
      expect((await seat("click", "--con", "11", "5", "6", "--button", "right", "--double")).code).toBe(EXIT.OK);
      const press = { cmd: "button", button: "right", state: "pressed" };
      const release = { cmd: "button", button: "right", state: "released" };
      expect(helper.requests).toEqual([{ cmd: "move", x: 5, y: 6 }, press, release, press, release]);
    });

    test("move, drag and scroll send exactly their requests", async () => {
      expect((await seat("move", "--con", "11", "1", "2")).code).toBe(EXIT.OK);
      expect((await seat("drag", "--con", "11", "10", "10", "300", "400")).code).toBe(EXIT.OK);
      expect((await seat("scroll", "--con", "11", "100", "200", "-30")).code).toBe(EXIT.OK);
      expect(helper.requests).toEqual([
        { cmd: "move", x: 1, y: 2 },
        { cmd: "move", x: 10, y: 10 },
        { cmd: "button", button: "left", state: "pressed" },
        { cmd: "move", x: 300, y: 400 },
        { cmd: "button", button: "left", state: "released" },
        { cmd: "move", x: 100, y: 200 },
        { cmd: "axis", dy: -30 },
      ]);
    });

    test("no pointer command ever asks sway to move a cursor", async () => {
      await seat("click", "--con", "11", "100", "200", "--double");
      await seat("drag", "--con", "11", "10", "10", "300", "400");
      await seat("scroll", "--con", "11", "100", "200", "15");
      expect(host.programs("swaymsg").length).toBeGreaterThan(0);
      expect(host.programs("swaymsg").filter((call) => call.argv.some((arg) => arg.includes("cursor")))).toEqual([]);
    });

    test.each<[string, string[]]>([
      ["click", ["10", "10"]],
      ["move", ["10", "10"]],
      ["drag", ["1", "1", "2", "2"]],
      ["scroll", ["1", "1", "15"]],
      ["type", ["abc"]],
      ["key", ["Return"]],
    ])("%s without --con exits 2 and nothing runs", async (verb, rest) => {
      expect((await seat(verb, ...rest)).code).toBe(EXIT.USAGE);
      expect(host.calls).toEqual([]);
      expect(helper.requests).toEqual([]);
    });

    test.each([
      ["x at the output width", "1280", "10"],
      ["y at the output height", "10", "800"],
      ["a negative x", "-1", "10"],
    ])("a point with %s exits 2 and nothing is sent", async (_name, x, y) => {
      const ran = await seat("click", "--con", "11", x, y, "--json");
      expect(ran.code).toBe(EXIT.USAGE);
      expect(ran.json).toMatchObject({ ok: false, error: "outside_output" });
      expect(helper.requests).toEqual([]);
    });

    test.each<[string, string[]]>([
      ["look", ["--out", "--json"]],
      ["look", ["--con", "--json"]],
      ["click", ["--con", "--json", "10", "10"]],
      ["click", ["--con", "11", "--button", "--json", "10", "10"]],
    ])("seat %s with --json where a flag value belongs exits 2 with one JSON object", async (verb, rest) => {
      const ran = await seat(verb, ...rest);
      expect(ran.code).toBe(EXIT.USAGE);
      expect(ran.json).toMatchObject({ ok: false, error: "usage", code: EXIT.USAGE });
      expect(host.calls).toEqual([]);
      expect(helper.requests).toEqual([]);
    });

    test("a point outside the target's rectangle exits 5 and nothing is sent", async () => {
      const ran = await seat("click", "--con", "11", "700", "10", "--json");
      expect(ran.code).toBe(EXIT.STALE_TARGET);
      expect(ran.json).toMatchObject({ error: "stale_target" });
      expect(helper.requests).toEqual([]);
      expect(units("seat.click")).toEqual([["action.dispatching", "action.not_applied"]]);
    });

    test("a point covered by another visible floating window exits 5 and nothing is sent", async () => {
      host.windows = [A, B, { id: 13, pid: 7003, rect: { x: 50, y: 50, width: 100, height: 100 }, floating: true }];
      host.ticks.set(7003, "5003");
      expect((await seat("click", "--con", "11", "60", "60")).code).toBe(EXIT.STALE_TARGET);
      expect(helper.requests).toEqual([]);
    });

    test("a target whose pid start time changed exits 5 with nothing sent", async () => {
      let trees = 0;
      // The first tree read under the seat's environment mints the target,
      // the second is the check before the first unit.
      host.onCall((call) => {
        if (call.env !== null && isQuery(call, "get_tree") && ++trees === 2) host.ticks.set(A.pid, "9999");
      });
      expect((await seat("click", "--con", "11", "100", "200")).code).toBe(EXIT.STALE_TARGET);
      expect(helper.requests).toEqual([]);
    });

    test("input to a deny-class window in the seat is refused with exit 4", async () => {
      host.windows = [A, B, PINENTRY];
      host.ticks.set(PINENTRY.pid, "5004");
      expect((await seat("click", "--con", "14", "950", "150")).code).toBe(EXIT.REFUSED);
      expect(helper.requests).toEqual([]);
    });

    test("a stop between press and release releases the button before exiting 6", async () => {
      helper.onRequest = (request) => {
        if (JSON.stringify(request).includes('"pressed"')) stop();
      };
      expect((await seat("drag", "--con", "11", "10", "10", "300", "400")).code).toBe(EXIT.STOPPED);
      expect(helper.requests).toEqual([
        { cmd: "move", x: 10, y: 10 },
        { cmd: "button", button: "left", state: "pressed" },
        { cmd: "release_all" },
      ]);
      expect(units("seat.drag").map((kinds) => kinds.at(-1))).toEqual([
        "action.applied",
        "action.applied",
        "action.not_applied",
        "action.applied",
      ]);
    });
  });

  describe("keyboard", () => {
    test("type sends 20 code points per wtype call on the seat's display", async () => {
      const text = "héllo 你好 ".repeat(3);
      expect((await seat("type", "--con", "11", text)).code).toBe(EXIT.OK);
      const typed = host.programs("wtype").map((call) => call.argv);
      expect(typed).toEqual([
        ["wtype", "--", Array.from(text).slice(0, 20).join("")],
        ["wtype", "--", Array.from(text).slice(20).join("")],
      ]);
      expect(typed.map((argv) => argv[2]).join("")).toBe(text);
      expect(units("seat.type")).toEqual(Array(2).fill(["action.dispatching", "action.applied"]));
    });

    test("key presses the chord's modifiers around the key", async () => {
      expect((await seat("key", "--con", "11", "ctrl+shift+t")).code).toBe(EXIT.OK);
      expect(host.programs("wtype").map((call) => call.argv)).toEqual([
        ["wtype", "-M", "ctrl", "-M", "shift", "-k", "t", "-m", "shift", "-m", "ctrl"],
      ]);
    });

    test("a control chord is refused in the seat with exit 4", async () => {
      expect((await seat("key", "--con", "11", "super+ctrl+Escape")).code).toBe(EXIT.REFUSED);
      expect(host.programs("wtype")).toEqual([]);
    });

    test("a chord that is not one exits 2", async () => {
      expect((await seat("key", "--con", "11", "ctrl+")).code).toBe(EXIT.USAGE);
      expect((await seat("key", "--con", "11", "hyper+a")).code).toBe(EXIT.USAGE);
    });

    test("cursor focus: get_tree says A but the keyboard seat stays on B, so 5 with nothing typed", async () => {
      host.windows = [{ ...A, focused: true }, B];
      host.focus = { tandem: B.id, owner: B.id };
      const ran = await seat("type", "--con", "11", "abc", "--json");
      expect(ran.code).toBe(EXIT.STALE_TARGET);
      expect(helper.requests).toEqual([{ cmd: "move", x: 320, y: 400 }]);
      expect(host.programs("wtype")).toEqual([]);
      expect(lastOutcome("seat.type")).toBe("stale_target");
    });

    test("ipc focus: [con_id] focus is asked, and when get_seats still says B, 5 with nothing typed", async () => {
      useDecision({ keyboard_focus_method: "ipc" });
      host.windows = [{ ...A, focused: true }, B];
      host.focus = { tandem: B.id, owner: B.id };
      host.ipcFocusLands = false;
      expect((await seat("type", "--con", "11", "abc")).code).toBe(EXIT.STALE_TARGET);
      expect(host.swayCommands()).toEqual(["[con_id=11] focus"]);
      expect(host.programs("wtype")).toEqual([]);
      expect(helper.requests).toEqual([]);
    });

    test("ipc focus that lands lets the text through to A", async () => {
      useDecision({ keyboard_focus_method: "ipc" });
      host.focus = { tandem: B.id, owner: B.id };
      expect((await seat("type", "--con", "11", "abc")).code).toBe(EXIT.OK);
      expect(host.programs("wtype").map((call) => call.argv)).toEqual([["wtype", "--", "abc"]]);
      expect(host.focus).toEqual({ tandem: A.id, owner: B.id });
    });

    test.each([
      ["loses the keyboard seat's focus", (fake: FakeSeatHost) => (fake.focus = { ...fake.focus, tandem: B.id })],
      ["disappears", (fake: FakeSeatHost) => (fake.windows = [B])],
    ])("a target that %s after unit 1 is action.unknown, exit 9, and unit 2 is never sent", async (_name, change) => {
      host.onCall((call) => {
        if (call.argv[0] === "wtype") change(host);
      });
      const ran = await seat("type", "--con", "11", "x".repeat(25), "--json");
      expect(ran.code).toBe(EXIT.UNKNOWN_EFFECT);
      expect(ran.json).toMatchObject({ error: "unknown_effect" });
      expect(host.programs("wtype")).toHaveLength(1);
      expect(units("seat.type")).toEqual([["action.dispatching", "action.unknown"]]);
    });

    test("typing stops at the call after the latch is set: exit 6 and no further wtype", async () => {
      host.onCall((call) => {
        if (call.argv[0] === "wtype") stop();
      });
      expect((await seat("type", "--con", "11", "y".repeat(45))).code).toBe(EXIT.STOPPED);
      expect(host.programs("wtype")).toHaveLength(1);
      expect(units("seat.type")).toEqual([
        ["action.dispatching", "action.applied"],
        ["action.dispatching", "action.not_applied"],
      ]);
      expect(lastOutcome("seat.type")).toBe("stopped");
      expect(readState().phase).toBe("idle");
    });

    test("the phase is busy while typing and idle after; a phase another command set is left alone", async () => {
      const seen: string[] = [];
      host.onCall((call) => {
        if (call.argv[0] === "wtype") seen.push(readState().phase);
      });
      expect((await seat("type", "--con", "11", "abc")).code).toBe(EXIT.OK);
      expect(seen).toEqual(["busy"]);
      expect(readState().phase).toBe("idle");

      await updateState((state) => ({ ...state, phase: "listening" }));
      expect((await seat("type", "--con", "11", "abc")).code).toBe(EXIT.OK);
      expect(seen).toEqual(["busy", "listening"]);
      expect(readState().phase).toBe("listening");
    });

    test("under a set latch nothing is sent at all", async () => {
      stop();
      expect((await seat("type", "--con", "11", "abc")).code).toBe(EXIT.STOPPED);
      expect((await seat("click", "--con", "11", "1", "1")).code).toBe(EXIT.STOPPED);
      expect(host.programs("wtype")).toEqual([]);
      expect(helper.requests).toEqual([]);
    });
  });

  describe("the seat's environment", () => {
    test("every wtype, grim and nested swaymsg gets the seat's display and socket, never the host's", async () => {
      await seat("type", "--con", "11", "abc");
      await seat("key", "--con", "11", "Return");
      await seat("look");
      await seat("look", "--con", "11");
      await seat("windows");
      for (const program of ["wtype", "grim"]) {
        expect(host.programs(program).length).toBeGreaterThan(0);
        expect(host.programs(program).every((call) => call.env !== null)).toBe(true);
      }
      expect(nestedCalls().length).toBeGreaterThan(4);
      for (const call of nestedCalls()) {
        expect(call.env?.["WAYLAND_DISPLAY"]).toBe(DISPLAY);
        expect(call.env?.["SWAYSOCK"]).toBe(paths.swaySock);
      }
    });

    test("with the seat down an input command exits 7 and nothing is sent", async () => {
      host.scope = "inactive";
      const ran = await seat("click", "--con", "1", "10", "10", "--json");
      expect(ran.code).toBe(EXIT.UNSUPPORTED);
      expect(ran.json).toMatchObject({ ok: false, error: "seat_down" });
      rmSync(paths.display);
      expect((await seat("type", "--con", "1", "abc")).code).toBe(EXIT.UNSUPPORTED);
      expect(nestedCalls()).toEqual([]);
      expect(helper.requests).toEqual([]);
    });

    test("another driver holding the seat lock makes a command exit 8", async () => {
      const lock = acquireLock(SEAT_LOCK, "another driver");
      try {
        expect((await seat("click", "--con", "11", "10", "10")).code).toBe(EXIT.BUSY);
      } finally {
        lock.release();
      }
      expect(host.calls).toEqual([]);
    });
  });

  describe("windows", () => {
    test("lists each window with the seats that have it focused, from get_seats", async () => {
      const ran = await seat("windows", "--json");
      expect(ran.code).toBe(EXIT.OK);
      expect(ran.json).toEqual({
        ok: true,
        windows: [
          { con_id: 11, pid: 7001, app_id: "org.tandem.fixture", title: "window 11", rect: A.rect, visible: true, floating: false, focused_by: ["tandem"] },
          { con_id: 12, pid: 7002, app_id: "org.tandem.other", title: "window 12", rect: B.rect, visible: true, floating: false, focused_by: ["owner"] },
        ],
      });
    });
  });

  describe("look", () => {
    function latest(): string {
      return join(capturesDir(), "seat-latest.png");
    }

    function stored(): string[] {
      if (!existsSync(capturesDir())) return [];
      return readdirSync(capturesDir(), { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".png") && name.includes("/"));
    }

    function keepOldLatest(): void {
      mkdirSync(capturesDir(), { recursive: true });
      writeFileSync(latest(), "old");
    }

    test("the whole output is captured, stored, audited and becomes seat-latest.png", async () => {
      const ran = await seat("look", "--json");
      expect(ran.code).toBe(EXIT.OK);
      const [grim] = host.programs("grim");
      expect(grim?.argv.slice(0, -1)).toEqual(["grim"]);
      expect(ran.json).toMatchObject({ ok: true, rect: { x: 0, y: 0, width: 1280, height: 800 }, bytes: PNG.byteLength });
      expect(new Uint8Array(readFileSync(String(ran.json?.["path"])))).toEqual(PNG);
      expect(new Uint8Array(readFileSync(latest()))).toEqual(PNG);
      expect(tailAuditLog(1)[0]).toMatchObject({ tool: "seat.look", target_kind: "seat", decision: "allow", rule: "seat" });
      expect(readdirSync(paths.dir).filter((name) => name.startsWith("look-"))).toEqual([]);
    });

    test("a deny-class window in the rectangle exits 4 with an audit refuse record and no image", async () => {
      host.windows = [A, B, PINENTRY];
      keepOldLatest();
      const ran = await seat("look", "--json");
      expect(ran.code).toBe(EXIT.REFUSED);
      expect(ran.json).toMatchObject({ ok: false, error: "policy_denied" });
      expect(host.programs("grim")).toEqual([]);
      expect(stored()).toEqual([]);
      expect(readFileSync(latest(), "utf8")).toBe("old");
      expect(tailAuditLog(1)[0]).toMatchObject({
        tool: "seat.look",
        decision: "refuse",
        rule: "seat_capture_deny_class",
        class: "org.tandem.pinentryfixture",
      });
    });

    test("a deny-class window that appears while grim runs discards the image the same way", async () => {
      keepOldLatest();
      host.onCall((call) => {
        if (call.argv[0] === "grim") host.windows = [A, B, PINENTRY];
      });
      expect((await seat("look")).code).toBe(EXIT.REFUSED);
      expect(host.programs("grim")).toHaveLength(1);
      expect(stored()).toEqual([]);
      expect(readdirSync(paths.dir).filter((name) => name.startsWith("look-"))).toEqual([]);
      expect(readFileSync(latest(), "utf8")).toBe("old");
      expect(tailAuditLog(1)[0]).toMatchObject({ decision: "refuse", rule: "seat_capture_deny_class" });
    });

    test("a --con capture of a container the deny-class window does not touch succeeds", async () => {
      host.windows = [A, B, PINENTRY];
      keepOldLatest();
      const out = join(scratch, "out", "a.png");
      const ran = await seat("look", "--con", "11", "--out", out, "--json");
      expect(ran.code).toBe(EXIT.OK);
      expect(host.programs("grim").map((call) => call.argv.slice(0, 3))).toEqual([["grim", "-g", "0,0 640x800"]]);
      expect(ran.json).toMatchObject({ rect: A.rect, out_path: out });
      expect(stored()).toHaveLength(1);
      expect(new Uint8Array(readFileSync(latest()))).toEqual(PNG);
      expect(new Uint8Array(readFileSync(out))).toEqual(PNG);
      expect(tailAuditLog(1)[0]).toMatchObject({ decision: "allow", image_sha256: ran.json?.["image_sha256"] });
    });

    test("a --con capture of a container that is gone exits 5 and runs no grim", async () => {
      expect((await seat("look", "--con", "99")).code).toBe(EXIT.STALE_TARGET);
      expect(host.programs("grim")).toEqual([]);
    });
  });

  describe("open", () => {
    let ipc: FakeSwayIpc;

    beforeEach(() => {
      ipc = FakeSwayIpc.start(paths.swaySock);
    });

    afterEach(() => {
      ipc.stop();
    });

    const opened = { id: 20, pid: 7010, app_id: "org.tandem.fixture", rect: { x: 0, y: 0, width: 1280, height: 800 } };

    interface Exec {
      readonly line: string;
      readonly subscribedBefore: number;
      readonly argvFile: string;
      readonly argv: string;
    }

    // Plays sway's exec: records what it was asked, then opens one window
    // that is not the program's and one that is.
    function openOnExec(): Exec[] {
      const execs: Exec[] = [];
      host.onCall((call) => {
        const line = call.argv[5] ?? "";
        if (call.argv[0] !== "swaymsg" || !line.startsWith("exec ")) return;
        const words = line.split(" ");
        const argvFile = words[words.indexOf("-a") + 1] ?? "";
        execs.push({ line, subscribedBefore: ipc.subscriptions.length, argvFile, argv: readFileSync(argvFile, "utf8") });
        const marker = words.find((word) => word.startsWith("TANDEM_SEAT_LAUNCH=")) ?? "";
        host.environ.set(7009, "TANDEM_SEAT_LAUNCH=someone-else\0");
        host.environ.set(opened.pid, `HOME=/x\0${marker}\0`);
        host.ticks.set(opened.pid, "6010");
        host.windows = [...host.windows, opened];
        ipc.emit({ change: "new", container: { id: 19, pid: 7009, app_id: "other", rect: opened.rect } });
        ipc.emit({ change: "new", container: { ...opened, type: "con", visible: true } });
      });
      return execs;
    }

    test("subscribes first, starts argv through a file and returns the target of the program's window", async () => {
      const execs = openOnExec();
      const ran = await seat("open", "--a11y", "--json", "--", "python3", "app.py", "--id", "t;x,$y");
      expect(ran.code).toBe(EXIT.OK);
      expect(ran.json).toEqual({ ok: true, con_id: 20, pid: 7010, start_ticks: "6010", app_id: "org.tandem.fixture" });
      expect(ipc.subscriptions).toEqual(['["window"]']);
      const [exec] = execs;
      expect(exec?.subscribedBefore).toBe(1);
      expect(exec?.argv).toBe("python3\0app.py\0--id\0t;x,$y\0");
      expect(exec?.line).toContain(`WAYLAND_DISPLAY=${DISPLAY} `);
      expect(exec?.line).toContain(" GTK_A11Y=atspi QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1 ");
      expect(exec?.line).not.toContain("app.py");
      expect(existsSync(exec?.argvFile ?? "")).toBe(false);
      expect(units("seat.open")).toEqual([["action.dispatching", "action.applied"]]);
      expect(readJournal(() => undefined).at(-1)?.target).toEqual({ con_id: 20, pid: 7010, start_ticks: "6010", app_id: "org.tandem.fixture" });
    });

    test("without --a11y no accessibility variable is added", async () => {
      const execs = openOnExec();
      expect((await seat("open", "--", "foot")).code).toBe(EXIT.OK);
      expect(execs[0]?.line).not.toContain("GTK_A11Y");
    });

    test("a program that opens no window times out after the 15 s bound with exit 3", async () => {
      const running = seat("open", "--json", "--", "true");
      await host.timers.when(() => host.timers.pending.some((timer) => timer.ms === 15_000));
      host.timers.fireOnly(15_000);
      const ran = await running;
      expect(ran.code).toBe(EXIT.TIMEOUT);
      expect(ran.json).toMatchObject({ error: "open_timeout" });
      expect(units("seat.open")).toEqual([["action.dispatching", "action.unknown"]]);
    });

    test("open without -- and a program exits 2", async () => {
      expect((await seat("open", "foot")).code).toBe(EXIT.USAGE);
      expect((await seat("open", "--")).code).toBe(EXIT.USAGE);
      expect(ipc.subscriptions).toEqual([]);
    });
  });

  describe("the seat stop effect", () => {
    test("sends release_all to the helper while the seat is up", async () => {
      await releaseSeatInput(paths.inputSock);
      await runSeatEffect();
      expect(helper.requests).toEqual([{ cmd: "release_all" }, { cmd: "release_all" }]);
    });

    test("is discovered as the seat effect and succeeds", async () => {
      const results = await runStopEffects(EFFECTS_DIR, () => undefined);
      expect(results.find((result) => result.name === "seat")).toMatchObject({ ok: true });
      expect(helper.requests).toEqual([{ cmd: "release_all" }]);
    });

    test("succeeds as a no-op with the seat down, with or without a socket file left behind", async () => {
      helper.stop();
      rmSync(paths.inputSock, { force: true });
      await runSeatEffect();
      writeFileSync(paths.inputSock, "");
      await runSeatEffect();
      expect(helper.requests).toEqual([]);
    });
  });
});
