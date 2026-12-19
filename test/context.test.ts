import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ConfigError, defaultConfig } from "../src/core/config.ts";
import { EXIT } from "../src/core/exit.ts";
import { REDACTED, cardFromFile, shapeOf, snapshot } from "../src/door/context.ts";
import type { Card, PinnedWindow, SnapshotDeps } from "../src/door/context.ts";
import { handoffRecordFile, loadMechanics } from "../src/door/handoff.ts";
import type { HyprWindow } from "../src/hypr/windows.ts";
import { FakeRex } from "./support/fake-rex.ts";
import type { FakeSession } from "./support/fake-rex.ts";

const repoRoot = join(import.meta.dir, "..");
const cardFile = join(import.meta.dir, "fixtures", "context", "card.json");
const mechanics = loadMechanics(JSON.parse(readFileSync(join(repoRoot, "config", "defaults", "handoff.json"), "utf8")));
const REXY_PID = 4242;
const NOW = new Date("2026-12-19T08:00:00.000Z");

let base = "";
let savedRuntime: string | undefined;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "tandem-context-"));
  savedRuntime = process.env["TANDEM_RUNTIME_DIR"];
  process.env["TANDEM_RUNTIME_DIR"] = join(base, "run");
});

afterEach(() => {
  if (savedRuntime === undefined) delete process.env["TANDEM_RUNTIME_DIR"];
  else process.env["TANDEM_RUNTIME_DIR"] = savedRuntime;
  rmSync(base, { recursive: true, force: true });
});

function window(change: Partial<HyprWindow> = {}): HyprWindow {
  return {
    stable_id: "18000026",
    address: "0xaaabb0bf1340",
    pid: REXY_PID,
    class: "org.tandem.rexy",
    initial_class: "org.tandem.rexy",
    title: "tandem-fixture-rexy",
    workspace: "special:tandem-spike",
    floating: true,
    hidden: true,
    tags: [],
    ...change,
  };
}

function pinned(change: Partial<HyprWindow> = {}, handed = false): PinnedWindow {
  return { window: window(change), handed };
}

function deps(fake: FakeRex, change: Partial<SnapshotDeps> = {}): SnapshotDeps {
  return { rex: fake, config: defaultConfig, mechanics, now: () => NOW, ...change };
}

function desk(): { fake: FakeRex; s1: FakeSession; s2: FakeSession; tab1: string; tab2: string; tab3: string } {
  const fake = new FakeRex();
  const s1 = fake.addSession("tandem-qa");
  const s2 = fake.addSession("tandem-qa-2");
  const tab1 = fake.addTab(s1, ["S1-T1-MARKER"]).window.window_id;
  const tab2 = fake.addTab(s1, ["S1-T2-MARKER"]).window.window_id;
  const tab3 = fake.addTab(s2, ["S2-MARKER"]).window.window_id;
  return { fake, s1, s2, tab1, tab2, tab3 };
}

function markers(card: Card): string[] {
  return (card.rex?.tail ?? "").match(/S\d(-T\d)?-MARKER/g) ?? [];
}

describe("context card", () => {
  test("a deny-class window is redacted, and its Rex client is never asked", async () => {
    for (const change of [{ class: "1Password", initial_class: "1Password" }, { class: "dialog", initial_class: "pinentry-qt" }]) {
      const fake = new FakeRex();
      fake.addClient(REXY_PID, null, []);
      const card = await snapshot(pinned({ ...change, title: "Vault: secrets" }), deps(fake));
      expect(card).toEqual({ active_window: { class: REDACTED, title: REDACTED, stable_id: "18000026", handed: false }, rex: null, time: NOW.toISOString() });
      expect(JSON.stringify(card)).not.toContain("secrets");
      expect(fake.calls).toEqual([]);
    }
  });

  test("the pinned window's title is in the card, with its hand-over standing", async () => {
    const fake = new FakeRex();
    const card = await snapshot(pinned({}, true), deps(fake));
    expect(card.active_window).toEqual({ class: "org.tandem.rexy", title: "tandem-fixture-rexy", stable_id: "18000026", handed: true });
    expect(card.rex).toBeNull();
  });

  test("with two sessions attached to the client the card uses the one on show and never the other", async () => {
    const { fake, s1, s2, tab3 } = desk();
    fake.addClient(REXY_PID, { session_id: s2.session_id, tab_id: tab3, pane_id: "" }, [s1.session_id, s2.session_id]);
    const card = await snapshot(pinned(), deps(fake));
    expect(markers(card)).toEqual(["S2-MARKER"]);
    expect(fake.calls.some((call) => call.includes(s1.session_id))).toBe(false);
  });

  test("with the server's active window different from the tab on show the card uses the tab on show", async () => {
    const { fake, s1, tab1, tab2 } = desk();
    s1.active_window_id = tab1;
    fake.addClient(REXY_PID, { session_id: s1.session_id, tab_id: tab2, pane_id: "" }, [s1.session_id]);
    const card = await snapshot(pinned(), deps(fake));
    expect(markers(card)).toEqual(["S1-T2-MARKER"]);
    const block = s1.windows.find((entry) => entry.window_id === tab2)?.focused_block_id;
    expect(card.rex?.block_id).toBe(block);
    expect(fake.callsOf("capture").map((call) => call[2])).toEqual([block]);
  });

  test("the snapshot is one read of the direct method, and no later change of view alters the card", async () => {
    const { fake, s1, tab1, tab2 } = desk();
    const client = fake.addClient(REXY_PID, { session_id: s1.session_id, tab_id: tab1, pane_id: "" }, [s1.session_id]);
    const card = await snapshot(pinned(), deps(fake));
    const taken = structuredClone(card);
    client.shown = { session_id: s1.session_id, tab_id: tab2, pane_id: "" };
    s1.blocks.forEach((block) => block.screen.push("LATER"));
    expect(card).toEqual(taken);
    expect(markers(card)).toEqual(["S1-T1-MARKER"]);
    expect(fake.callsOf("api", "call")).toEqual([["api", "call", "client.perform", JSON.stringify({ client_id: client.client_id, action: "client.view.shown" })]]);
  });

  test("the Rex part is left out unless the window's pid is exactly one client's", async () => {
    for (const clients of [0, 2]) {
      const { fake, s1, tab1 } = desk();
      for (let i = 0; i < clients; i += 1) fake.addClient(REXY_PID, { session_id: s1.session_id, tab_id: tab1, pane_id: "" }, [s1.session_id]);
      fake.addClient(REXY_PID + 1, { session_id: s1.session_id, tab_id: tab1, pane_id: "" }, [s1.session_id]);
      const card = await snapshot(pinned(), deps(fake));
      expect(card.rex).toBeNull();
      expect(fake.calls).toEqual([["client", "ls", "--json"]]);
    }
  });

  test("a method other than the recorded direct one is never guessed at", async () => {
    const { fake, s1, tab1 } = desk();
    fake.addClient(REXY_PID, { session_id: s1.session_id, tab_id: tab1, pane_id: "" }, [s1.session_id]);
    const card = await snapshot(pinned(), deps(fake, { mechanics: { client_pid_field: "principal.pid", shown_method: "rexy-state-file" } }));
    expect(card.rex).toBeNull();
    expect(fake.calls).toEqual([["client", "ls", "--json"]]);
  });

  test("the tail is the last rex_tail_lines lines, and is left out for the hand-off block", async () => {
    const fake = new FakeRex();
    const session = fake.addSession("tandem-qa");
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
    const { window: tab, block } = fake.addTab(session, lines);
    fake.addClient(REXY_PID, { session_id: session.session_id, tab_id: tab.window_id, pane_id: "" }, [session.session_id]);
    const card = await snapshot(pinned(), deps(fake));
    expect(card.rex).toEqual({ block_id: block.block_id, tail: lines.slice(-20).join("\n") });
    expect(shapeOf(card).rex_tail_lines).toBe(20);

    mkdirSync(dirname(handoffRecordFile()), { recursive: true });
    writeFileSync(handoffRecordFile(), JSON.stringify({ session_id: session.session_id, block_id: block.block_id, t_wall: "" }));
    const before = fake.callsOf("capture").length;
    expect((await snapshot(pinned(), deps(fake))).rex).toEqual({ block_id: block.block_id });
    expect(fake.callsOf("capture").length).toBe(before);
  });

  test("a Rex that fails leaves the Rex part out and keeps the window part", async () => {
    const fake = new FakeRex();
    fake.unavailable = true;
    const card = await snapshot(pinned(), deps(fake));
    expect(card).toMatchObject({ active_window: { stable_id: "18000026" }, rex: null });
  });

  test("with no window pinned the card has no window and nothing is asked", async () => {
    const fake = new FakeRex();
    expect(await snapshot(null, deps(fake))).toEqual({ active_window: null, rex: null, time: NOW.toISOString() });
    expect(fake.calls).toEqual([]);
  });

  test("the shape carries no title and no pane text", async () => {
    const { fake, s1, tab2 } = desk();
    fake.addClient(REXY_PID, { session_id: s1.session_id, tab_id: tab2, pane_id: "" }, [s1.session_id]);
    const shape = shapeOf(await snapshot(pinned(), deps(fake)));
    expect(Object.keys(shape).sort()).toEqual(["class", "rex_block_id", "rex_tail_lines", "stable_id", "title_len"]);
    expect(shape).toMatchObject({ class: "org.tandem.rexy", stable_id: "18000026", title_len: "tandem-fixture-rexy".length, rex_tail_lines: 1 });
    expect(JSON.stringify(shape)).not.toContain("MARKER");
    expect(JSON.stringify(shape)).not.toContain("tandem-fixture-rexy");
  });

  test("a context file is the whole card; one that is no card is a usage error", () => {
    expect(cardFromFile(cardFile)).toEqual(JSON.parse(readFileSync(cardFile, "utf8")));
    for (const text of ["{not json", JSON.stringify({ active_window: null, rex: null }), JSON.stringify({ active_window: { class: 1 }, rex: null, time: "t" })]) {
      const bad = join(base, "bad.json");
      writeFileSync(bad, text);
      let failure: unknown = null;
      try {
        cardFromFile(bad);
      } catch (e) {
        failure = e;
      }
      expect(failure).toBeInstanceOf(ConfigError);
      expect((failure as ConfigError).code).toBe(EXIT.USAGE);
    }
  });
});
