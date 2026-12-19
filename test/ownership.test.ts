import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decisionFilePath } from "../src/core/config.ts";
import { EXIT } from "../src/core/exit.ts";
import { BusyError, acquireLock } from "../src/core/lock.ts";
import {
  HANDED_TAG,
  OwnershipError,
  forgetOwned,
  isHandedOver,
  ownedFile,
  ownerEntry,
  readOwned,
  recordOwned,
} from "../src/core/ownership.ts";
import { mintRef } from "../src/core/target.ts";
import type { WindowRef, World } from "../src/core/target.ts";
import { loadHyprDecision, parseHyprDecision } from "../src/hypr/decision.ts";
import { parseWindows } from "../src/hypr/windows.ts";
import type { HyprWindow } from "../src/hypr/windows.ts";
import { fixtureClients } from "./support/fake-hypr.ts";

const [windowA, windowB] = parseWindows(fixtureClients()) as [HyprWindow, HyprWindow];

function world(change: Partial<World> = {}, ticks: Readonly<Record<number, string>> = {}): World {
  const table: Readonly<Record<number, string>> = { [windowA.pid]: "1000", [windowB.pid]: "2000", ...ticks };
  return { instance: "inst-a", windows: [windowA, windowB], startTicks: (pid) => table[pid] ?? null, ...change };
}

function refTo(window: HyprWindow, observed: World = world()): WindowRef {
  const ref = mintRef(window, observed);
  if (ref === null) throw new Error("the window has a fingerprint in this world");
  return ref;
}

let base = "";
let runtime = "";
let savedRuntimeDir: string | undefined;

beforeEach(() => {
  savedRuntimeDir = process.env["TANDEM_RUNTIME_DIR"];
  base = mkdtempSync(join(tmpdir(), "tandem-ownership-"));
  runtime = join(base, "runtime");
  process.env["TANDEM_RUNTIME_DIR"] = runtime;
});

afterEach(() => {
  if (savedRuntimeDir === undefined) delete process.env["TANDEM_RUNTIME_DIR"];
  else process.env["TANDEM_RUNTIME_DIR"] = savedRuntimeDir;
  rmSync(base, { recursive: true, force: true });
});

function writeOwned(text: string): void {
  mkdirSync(runtime, { recursive: true });
  writeFileSync(ownedFile(), text);
}

describe("owned.json", () => {
  test("no file means nothing is owned", () => {
    expect(readOwned()).toEqual([]);
  });

  test("an entry is exactly instance, stable_id, fingerprint and label", () => {
    recordOwned(refTo(windowA), "editor");
    const stored: unknown = JSON.parse(readFileSync(ownedFile(), "utf8"));
    expect(stored).toEqual([
      {
        instance: "inst-a",
        stable_id: windowA.stable_id,
        fingerprint: { pid: windowA.pid, start_ticks: "1000", initial_class: windowA.initial_class },
        label: "editor",
      },
    ]);
    expect(readOwned()).toEqual(stored as ReturnType<typeof readOwned>);
    expect(statSync(ownedFile()).mode & 0o777).toBe(0o600);
  });

  test("each write replaces the file by rename and leaves nothing else behind", () => {
    recordOwned(refTo(windowA), "first");
    const before = statSync(ownedFile()).ino;
    recordOwned(refTo(windowB), "second");
    expect(statSync(ownedFile()).ino).not.toBe(before);
    expect(readOwned().map((entry) => entry.label)).toEqual(["first", "second"]);
    expect(readdirSync(runtime).sort()).toEqual(["locks", "owned.json"]);
  });

  test("recording the same window again keeps one entry", () => {
    recordOwned(refTo(windowA), "first");
    recordOwned(refTo(windowA), "renamed");
    expect(readOwned().map((entry) => [entry.stable_id, entry.label])).toEqual([[windowA.stable_id, "renamed"]]);
  });

  test("the same stable id under another instance is another window", () => {
    recordOwned(refTo(windowA), "here");
    recordOwned(refTo(windowA, world({ instance: "inst-b" })), "there");
    expect(readOwned().map((entry) => entry.instance)).toEqual(["inst-a", "inst-b"]);
  });

  test("forgetting a window drops its entry and keeps every other", () => {
    recordOwned(refTo(windowA), "here");
    recordOwned(refTo(windowA, world({ instance: "inst-b" })), "there");
    recordOwned(refTo(windowB), "other");
    forgetOwned({ instance: "inst-a", stable_id: windowA.stable_id });
    expect(readOwned().map((entry) => [entry.instance, entry.stable_id, entry.label])).toEqual([
      ["inst-b", windowA.stable_id, "there"],
      ["inst-a", windowB.stable_id, "other"],
    ]);
  });

  test("a file that is not a list of entries is an error and is left as it is", () => {
    for (const text of ["{not json", "{}", '[{"instance":"inst-a"}]', '[{"instance":"i","stable_id":"1","label":"l","fingerprint":{"pid":1,"start_ticks":"x","initial_class":"c"}}]']) {
      writeOwned(text);
      expect(() => readOwned()).toThrow(OwnershipError);
      expect(() => recordOwned(refTo(windowA), "editor")).toThrow(OwnershipError);
      expect(readFileSync(ownedFile(), "utf8")).toBe(text);
    }
    expect(readdirSync(runtime).sort()).toEqual(["locks", "owned.json"]);
  });

  test("a writer that finds the file held reports busy and changes nothing", () => {
    recordOwned(refTo(windowA), "first");
    const held = acquireLock("owned.json", "another writer");
    try {
      let caught: unknown;
      try {
        recordOwned(refTo(windowB), "second");
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(BusyError);
      expect((caught as BusyError).exitCode).toBe(EXIT.BUSY);
    } finally {
      held.release();
    }
    expect(readOwned().map((entry) => entry.label)).toEqual(["first"]);
    recordOwned(refTo(windowB), "second");
    expect(readOwned().map((entry) => entry.label)).toEqual(["first", "second"]);
  });
});

describe("ownership of a window", () => {
  test("the recorded window is owned, under its label", () => {
    recordOwned(refTo(windowA), "editor");
    expect(ownerEntry(windowA, world(), readOwned())?.label).toBe("editor");
    expect(ownerEntry(windowB, world(), readOwned())).toBeNull();
  });

  test("a second window of the same process is not owned", () => {
    recordOwned(refTo(windowA), "editor");
    const sibling: HyprWindow = { ...windowA, stable_id: "18000099", address: "0xaaabb0c00000", title: "second window" };
    const both = world({ windows: [windowA, sibling] });
    expect(sibling.pid).toBe(windowA.pid);
    expect(ownerEntry(sibling, both, readOwned())).toBeNull();
    expect(ownerEntry(windowA, both, readOwned())?.label).toBe("editor");
  });

  test("ownership ends when the fingerprint or the instance no longer matches", () => {
    recordOwned(refTo(windowA), "editor");
    const owned = readOwned();
    expect(ownerEntry(windowA, world({}, { [windowA.pid]: "1001" }), owned)).toBeNull();
    expect(ownerEntry({ ...windowA, initial_class: "org.other.app" }, world(), owned)).toBeNull();
    expect(ownerEntry({ ...windowA, pid: windowB.pid }, world(), owned)).toBeNull();
    expect(ownerEntry(windowA, world({ instance: "inst-b" }), owned)).toBeNull();
    expect(ownerEntry(windowA, world({ startTicks: () => null }), owned)).toBeNull();
  });
});

describe("handed-over windows", () => {
  const measured = loadHyprDecision();
  const starred = parseHyprDecision({
    ...JSON.parse(readFileSync(decisionFilePath("hypr"), "utf8")),
    tag: { dynamic_suffix: "*", event: null },
  });
  const tagged = (...tags: string[]): HyprWindow => ({ ...windowA, tags });

  test("the tag with the measured suffix means handed over", () => {
    expect(isHandedOver(tagged("omarchy-titlebar*", `${HANDED_TAG}${measured.tag.dynamic_suffix}`), measured)).toBe(true);
    expect(isHandedOver(windowA, measured)).toBe(false);
    expect(isHandedOver(tagged(), measured)).toBe(false);
  });

  test("the suffix recorded in the decision file is part of the tag", () => {
    expect(starred.tag.dynamic_suffix).toBe("*");
    expect(isHandedOver(tagged("tandem-handed*"), starred)).toBe(true);
    expect(isHandedOver(tagged("tandem-handed"), starred)).toBe(false);
  });

  test("a tag that only contains the name is not the hand-over tag", () => {
    for (const tag of ["tandem-handed-over", "not-tandem-handed", "tandem-handed**", "TANDEM-HANDED"]) {
      expect(isHandedOver(tagged(tag), starred)).toBe(false);
      expect(isHandedOver(tagged(tag), measured)).toBe(false);
    }
  });
});
