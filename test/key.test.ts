import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Mock } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../src/commands/key.ts";
import { decisionFilePath } from "../src/core/config.ts";
import { EXIT } from "../src/core/exit.ts";
import { readJournal } from "../src/core/journal.ts";
import { stop } from "../src/core/latch.ts";
import { acquireLock } from "../src/core/lock.ts";
import { recordOwned } from "../src/core/ownership.ts";
import { ensureRuntimeDir } from "../src/core/paths.ts";
import { readState } from "../src/core/state.ts";
import { mintRef, observeWorld } from "../src/core/target.ts";
import type { WindowRef } from "../src/core/target.ts";
import { escapeLuaString, targetAssertLua } from "../src/hypr/dispatch.ts";
import { FakeHypr } from "./support/fake-hypr.ts";
import { client, evaluate } from "./support/key-hl.ts";
import type { Call, Client } from "./support/key-hl.ts";
import { putDecision } from "./tools/approval-demo.ts";

// Every dispatch is answered "ok" by the fake server and evaluated by
// test/support/key-hl.lua, which knows `o`, `hl.timer` and a fixed clock.
const NOW = 1_000_000;

const OWNED = client("18000026", "0xa1", "org.tandem.fixture");
const OTHER = client("18000027", "0xa2", "org.tandem.fixture");
const QT = client("18000028", "0xa3", "org.qt-project.qml");
const HANDED = client("18000029", "0xa4", "org.tandem.fixture", ["tandem-handed"]);
const DENIED = client("18000030", "0xa5", "org.tandem.pinentryfixture", ["tandem-handed"]);

let fake: FakeHypr;
let scratch: string;
let ref: WindowRef;
let log: Mock<typeof console.log>;
let quiet: Mock<typeof console.error>;
let calls: Call[];
let lastKey: number | null;
let compositorWindows: Client[];
let afterCall: (count: number) => void;
const saved = new Map<string, string | undefined>();
const ENV = ["TANDEM_STATE_DIR", "TANDEM_CONFIG", "TANDEM_KEY_SUPPORT_JSON", "TANDEM_HYPR_JSON", "TANDEM_KEY_QUIET_S"];

beforeEach(async () => {
  for (const name of ENV) saved.set(name, process.env[name]);
  scratch = mkdtempSync(join(tmpdir(), "tandem-key-"));
  process.env["TANDEM_STATE_DIR"] = join(scratch, "state");
  process.env["TANDEM_CONFIG"] = join(scratch, "absent.toml");
  process.env["TANDEM_KEY_QUIET_S"] = "2";
  delete process.env["TANDEM_KEY_SUPPORT_JSON"];
  delete process.env["TANDEM_HYPR_JSON"];
  calls = [];
  lastKey = NOW - 2;
  afterCall = () => undefined;
  compositorWindows = [OWNED, OTHER, QT, HANDED, DENIED];
  fake = await FakeHypr.start({ clients: compositorWindows });
  fake.setReply("dispatch", "ok");
  fake.onDispatch((sent) => {
    calls.push(evaluate(sent.expression, { dir: scratch, now: NOW, lastKey, windows: compositorWindows }));
    afterCall(calls.length);
  });
  const world = await observeWorld();
  for (const window of world.windows.filter((candidate) => [OWNED.stableId, QT.stableId].includes(candidate.stable_id))) {
    const minted = mintRef(window, world);
    if (minted === null) throw new Error("the fixture windows belong to this live process");
    recordOwned(minted, "t19");
    if (window.stable_id === OWNED.stableId) ref = minted;
  }
  log = spyOn(console, "log").mockImplementation(() => undefined);
  quiet = spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(async () => {
  log.mockRestore();
  quiet.mockRestore();
  await fake.stop();
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

async function key(...argv: string[]): Promise<{ code: number; out: Record<string, unknown> }> {
  const code = await run(["--json", ...argv]);
  return { code, out: JSON.parse(String(log.mock.calls.at(-1)?.[0])) };
}

function useDecision(name: "key-support" | "hypr", env: string, change: Record<string, unknown>): void {
  const path = join(scratch, `${name}.json`);
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(decisionFilePath(name), "utf8")), ...change }));
  process.env[env] = path;
}

function outcomes(): string[] {
  return readJournal().filter((record) => record.tool === "key").map((record) => `${record.kind}:${record.outcome ?? ""}`);
}

describe("refused before the compositor is asked anything", () => {
  test("usage errors exit 2, including text over 200 characters", async () => {
    const before = fake.requests.length;
    for (const argv of [[], [OWNED.stableId], [OWNED.stableId, "ctrl+a", "--text", "x"], [OWNED.stableId, "--text"],
      [OWNED.stableId, "--text", "a".repeat(201)], [OWNED.stableId, "--text", ""], [OWNED.stableId, "ctrl+"],
      [OWNED.stableId, "ctrl+a+b"], [OWNED.stableId, "ctrl+a", "extra"], [OWNED.stableId, "--bogus"],
      [OWNED.stableId, "--text", "--bogus"]]) {
      expect(await key(...argv)).toEqual({ code: EXIT.USAGE, out: { ok: false, error: "usage", code: EXIT.USAGE } });
    }
    expect(fake.requests).toHaveLength(before);
  });

  test("--text cannot take --json as its string", async () => {
    const code = await run([OWNED.stableId, "--text", "--json"]);
    expect({ code, out: JSON.parse(String(log.mock.calls.at(-1)?.[0])) }).toEqual({
      code: EXIT.USAGE, out: { ok: false, error: "usage", code: EXIT.USAGE },
    });
    expect(fake.dispatches).toEqual([]);
  });

  test("a stopped latch exits 6 first, and 200 characters are valid text", async () => {
    stop();
    const before = fake.requests.length;
    expect(await key(OWNED.stableId, "ctrl+a")).toMatchObject({ code: EXIT.STOPPED, out: { error: "stopped" } });
    expect(await key(OWNED.stableId, "--text", "a".repeat(200))).toMatchObject({ code: EXIT.STOPPED, out: { error: "stopped" } });
    expect(fake.requests).toHaveLength(before);
  });

  test("unmeasured or missing key support exits 7 host_keys_unavailable", async () => {
    const before = fake.requests.length;
    useDecision("key-support", "TANDEM_KEY_SUPPORT_JSON", { focus_swap_visible: "unmeasured" });
    expect(await key(OWNED.stableId, "ctrl+a")).toMatchObject({ code: EXIT.UNSUPPORTED, out: { error: "host_keys_unavailable" } });
    process.env["TANDEM_KEY_SUPPORT_JSON"] = join(scratch, "no-such-file.json");
    expect(await key(OWNED.stableId, "ctrl+a")).toMatchObject({ code: EXIT.UNSUPPORTED, out: { error: "host_keys_unavailable" } });
    expect(await key(OWNED.stableId, "--text", "中")).toMatchObject({ code: EXIT.UNSUPPORTED });
    expect(fake.requests).toHaveLength(before);
  });
});

describe("refused without a dispatch", () => {
  const refusals: [string, () => void, string[], number, string][] = [
    ["no supported toolkit (key-support-none.json)", () => {
      process.env["TANDEM_KEY_SUPPORT_JSON"] = join(import.meta.dir, "fixtures", "key-support-none.json");
    }, [OWNED.stableId, "ctrl+a"], EXIT.UNSUPPORTED, "unsupported_toolkit"],
    ["an unsupported class", () => undefined, [QT.stableId, "--text", "x"], EXIT.UNSUPPORTED, "unsupported_toolkit"],
    ["a character with no key", () => undefined, [OWNED.stableId, "--text", "a中"], EXIT.UNSUPPORTED, "unsupported_character"],
    ["a window neither owned nor handed over", () => undefined, [OTHER.stableId, "ctrl+a"], EXIT.REFUSED, "not_owned"],
    ["a deny class, even handed over", () => undefined, [DENIED.stableId, "ctrl+a"], EXIT.REFUSED, "deny_class"],
    ["the stop chord", () => undefined, [OWNED.stableId, "SUPER + CTRL + Escape"], EXIT.REFUSED, "control_chord"],
    ["the deny chord in another spelling", () => undefined, [OWNED.stableId, "alt+super+control+backspace"], EXIT.REFUSED, "control_chord"],
    ["the talk chord", () => undefined, [OWNED.stableId, "F8"], EXIT.REFUSED, "control_chord"],
    ["a window that is gone", () => undefined, ["99999999", "ctrl+a"], EXIT.STALE_TARGET, "stale_target"],
  ];
  for (const [name, arrange, argv, code, error] of refusals) {
    test(name, async () => {
      arrange();
      expect(await key(...argv)).toMatchObject({ code, out: { ok: false, error, sent: 0 } });
      expect(fake.dispatches).toEqual([]);
      expect(outcomes()).toEqual([`action.refused:${error}`]);
    });
  }

  test("another driver of the window makes it busy", async () => {
    const held = acquireLock(`window:${OWNED.stableId}`, "another driver");
    try {
      expect(await key(OWNED.stableId, "ctrl+a")).toMatchObject({ code: EXIT.BUSY, out: { error: "busy" } });
    } finally {
      held.release();
    }
    expect(fake.dispatches).toEqual([]);
  });
});

describe("a chord", () => {
  test("one call asserts the target, checks the quiet time and sends the shortcut", async () => {
    expect(await key(OWNED.stableId, "ctrl+a")).toEqual({ code: EXIT.OK, out: { ok: true, stable_id: OWNED.stableId, mode: "chord", sent: 1 } });
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.expression).toContain(targetAssertLua(ref));
    expect(call?.expression).toContain(escapeLuaString(OWNED.stableId));
    expect(call?.expression).toContain(`target.pid ~= ${process.pid}`);
    expect(call?.expression).toContain(`target.initial_class ~= ${escapeLuaString(OWNED.initialClass)}`);
    expect(call?.expression).toContain("o.tandem_last_key");
    expect(call?.keys).toEqual([{ when: "call", name: "send_shortcut", mods: "CTRL", key: "a", state: "nil", window: "address:0xa1", sending: "nil" }]);
    expect(outcomes()).toEqual(["action.dispatching:", "action.applied:sent"]);
  });

  const quietCases: [string, number | null, number, string][] = [
    ["no tracker", null, EXIT.UNSUPPORTED, "module_missing"],
    ["a tracker that saw no key yet", 0, EXIT.UNSUPPORTED, "key_tracker_unproven"],
    ["the owner typing a second ago", NOW - 1, EXIT.BUSY, "owner_typing"],
  ];
  for (const [name, last, code, error] of quietCases) {
    test(`${name} is refused inside the compositor and not retried`, async () => {
      lastKey = last;
      expect(await key(OWNED.stableId, "ctrl+a")).toMatchObject({ code, out: { error, sent: 0 } });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.keys).toEqual([]);
      expect(outcomes()).toEqual(["action.dispatching:", `action.not_applied:${error}`]);
    });
  }

  test("without a visible focus swap the quiet rule does not apply", async () => {
    useDecision("key-support", "TANDEM_KEY_SUPPORT_JSON", { focus_swap_visible: false });
    lastKey = NOW;
    expect(await key(OWNED.stableId, "ctrl+a")).toMatchObject({ code: EXIT.OK, out: { sent: 1 } });
    expect(calls[0]?.expression).not.toContain("tandem_last_key");
    expect(calls[0]?.keys.map((sent) => sent.name)).toEqual(["send_shortcut"]);
  });

  test("a window that changed by dispatch time is stale and gets no key", async () => {
    compositorWindows = [{ ...OWNED, initialClass: "org.other.app" }];
    expect(await key(OWNED.stableId, "ctrl+a")).toMatchObject({ code: EXIT.STALE_TARGET, out: { error: "stale_target" } });
    expect(calls[0]?.keys).toEqual([]);
  });
});

describe("text", () => {
  test("each character is one call whose key-up is scheduled with its key-down", async () => {
    expect(await key(OWNED.stableId, "--text", "aB!")).toMatchObject({ code: EXIT.OK, out: { mode: "text", sent: 3 } });
    expect(calls).toHaveLength(3);
    const strokes = [["", "a"], ["SHIFT", "b"], ["SHIFT", "1"]];
    calls.forEach((call, index) => {
      const [mods = "", key = ""] = strokes[index] ?? [];
      const base = { name: "send_key_state", mods, key, window: "address:0xa1", sending: "nil" };
      expect(call.expression).toContain(targetAssertLua(ref));
      expect(call.keys).toEqual([{ ...base, when: "call", state: "down" }, { ...base, when: "timer 50 oneshot", state: "up" }]);
    });
  });

  test("a stop after the third character leaves exactly three dispatches", async () => {
    afterCall = (count) => {
      if (count === 3) stop();
    };
    expect(await key(OWNED.stableId, "--text", "abcdef")).toMatchObject({ code: EXIT.STOPPED, out: { error: "stopped", sent: 3 } });
    expect(calls).toHaveLength(3);
    expect(fake.dispatches).toHaveLength(3);
    expect(outcomes().filter((entry) => entry !== "action.dispatching:")).toEqual([
      "action.applied:sent", "action.applied:sent", "action.applied:sent", "action.not_applied:stopped",
    ]);
  });

  test("o.tandem_sending is up around every send only when synthetic keys fire the key event", async () => {
    useDecision("hypr", "TANDEM_HYPR_JSON", { key_event: { fires_for_synthetic: true, fires_for_real: "unobserved", fields: [] } });
    expect((await key(OWNED.stableId, "--text", "a")).code).toBe(EXIT.OK);
    expect(calls[0]?.keys.map((sent) => sent.sending)).toEqual(["true", "true"]);
    expect(calls[0]?.after).toBe("false");
    useDecision("hypr", "TANDEM_HYPR_JSON", { key_event: { fires_for_synthetic: false, fires_for_real: "unobserved", fields: [] } });
    expect((await key(OWNED.stableId, "ctrl+a")).code).toBe(EXIT.OK);
    expect(calls[1]?.keys.map((sent) => sent.sending)).toEqual(["nil"]);
    expect(calls[1]?.after).toBe("nil");
  });
});

describe("a handed-over window", () => {
  test("its first key waits for the owner's approval; later keys do not", async () => {
    const watcher = watch(ensureRuntimeDir());
    const shown = new Promise<NonNullable<ReturnType<typeof readState>["pending_approval"]>>((resolve) => {
      const check = (): void => {
        const pending = readState().pending_approval;
        if (pending !== null) resolve(pending);
      };
      watcher.on("change", check);
      check();
    });
    const first = key(HANDED.stableId, "ctrl+a");
    const pending = await shown;
    watcher.close();
    expect(calls).toEqual([]);
    putDecision(JSON.stringify({ id: pending.id, decision: "approve", payload_sha256: pending.payload_sha256, epoch: pending.epoch }));
    expect(await first).toMatchObject({ code: EXIT.OK, out: { sent: 1 } });
    expect(await key(HANDED.stableId, "ctrl+c")).toMatchObject({ code: EXIT.OK, out: { sent: 1 } });
    expect(calls.map((call) => call.keys.map((sent) => sent.key))).toEqual([["a"], ["c"]]);
    expect(readJournal().filter((record) => record.kind === "approval.requested")).toHaveLength(1);
  });
});
