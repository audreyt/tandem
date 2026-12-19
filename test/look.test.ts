// allow: SIZE_OK — one fake-compositor harness serves every branch of the capture broker; splitting it would duplicate the harness.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HANDED_KIND } from "../src/commands/_note.ts";
import { runLook } from "../src/commands/look.ts";
import type { LookDeps } from "../src/commands/look.ts";
import { sha256Hex, tailAuditLog, verifyAuditLog } from "../src/core/audit.ts";
import type { AuditRecord } from "../src/core/audit.ts";
import { EXIT } from "../src/core/exit.ts";
import { appendJournal } from "../src/core/journal.ts";
import { stop } from "../src/core/latch.ts";
import { HANDED_TAG, ownedFile, recordOwned } from "../src/core/ownership.ts";
import { mintRef, observeWorld } from "../src/core/target.ts";
import { loadHyprDecision } from "../src/hypr/decision.ts";
import { pngSize } from "../src/hypr/look.ts";
import type { GrimResult } from "../src/hypr/look.ts";
import { FakeHypr } from "./support/fake-hypr.ts";

const ID = "18000101";
const SHOWN = "1";
const HIDDEN = "special:tandem-spike";
const OPENED = new Date("2026-12-18T00:00:00.000Z");
const LATER = new Date(OPENED.getTime() + 10_000);
const ENV_NAMES = ["TANDEM_STATE_DIR", "TANDEM_CONFIG", "TANDEM_CAPTURE_JSON", "TANDEM_SEAT_JSON"] as const;

interface Rules {
  readonly hidden_fresh: boolean;
  readonly needs_render_unfocused: boolean;
  readonly settle_ms_after_open: number;
}

const MEASURED: Rules = { hidden_fresh: true, needs_render_unfocused: false, settle_ms_after_open: 800 };

function png(width: number, height: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(45);
  const view = new DataView(bytes.buffer);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  view.setUint32(8, 13);
  bytes.set(new TextEncoder().encode("IHDR"), 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes.set([8, 6, 0, 0, 0], 24);
  view.setUint32(33, 0);
  bytes.set(new TextEncoder().encode("IEND"), 37);
  return bytes;
}

const IMAGE = png(320, 200);

function client(change: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    address: "0xaaab0001",
    stableId: ID,
    pid: process.pid,
    class: "org.tandem.fixture",
    initialClass: "org.tandem.fixture",
    title: "tandem-fixture-t20",
    workspace: { name: SHOWN },
    floating: true,
    hidden: false,
    tags: [],
    ...change,
  };
}

function handedTags(): string[] {
  return [`${HANDED_TAG}${loadHyprDecision().tag.dynamic_suffix}`];
}

let base = "";
let fake: FakeHypr | null = null;
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "tandem-look-"));
  for (const envName of ENV_NAMES) saved.set(envName, process.env[envName]);
  process.env["TANDEM_STATE_DIR"] = join(base, "state");
  process.env["TANDEM_CONFIG"] = join(base, "config.toml");
  process.env["TANDEM_CAPTURE_JSON"] = join(base, "capture.json");
  delete process.env["TANDEM_SEAT_JSON"];
  setRules(MEASURED);
});

afterEach(async () => {
  await fake?.stop();
  fake = null;
  for (const [envName, value] of saved) {
    if (value === undefined) delete process.env[envName];
    else process.env[envName] = value;
  }
  rmSync(base, { recursive: true, force: true });
});

function setRules(rules: Rules): void {
  writeFileSync(join(base, "capture.json"), JSON.stringify(rules));
}

async function desktop(change: Record<string, unknown> = {}, shownSpecial = ""): Promise<FakeHypr> {
  fake = await FakeHypr.start({ clients: [client(change)] });
  fake.setReply("monitors", JSON.stringify([{ id: 0, activeWorkspace: { id: 1, name: SHOWN }, specialWorkspace: { id: 0, name: shownSpecial } }]));
  return fake;
}

async function own(label = "fixture"): Promise<void> {
  const world = await observeWorld();
  const window = world.windows.find((candidate) => candidate.stable_id === ID);
  const ref = window === undefined ? null : mintRef(window, world);
  if (ref === null) throw new Error("the test window has no fingerprint");
  recordOwned(ref, label);
  utimesSync(ownedFile(), OPENED, OPENED);
}

interface Harness {
  readonly deps: LookDeps;
  readonly grimCalls: (readonly string[])[];
  readonly sleeps: number[];
}

function handedAt(at: Date): void {
  appendJournal({ kind: HANDED_KIND, ctl_epoch: 0, target: { stable_id: ID, handed: true } }, { wall: () => at });
}

interface HarnessOptions {
  readonly shot?: GrimResult;
  readonly duringGrim?: () => void;
  readonly now?: Date;
  readonly duringSleep?: () => void;
  readonly startedAt?: Date;
}

function harness(options: HarnessOptions = {}): Harness {
  const grimCalls: (readonly string[])[] = [];
  const sleeps: number[] = [];
  return {
    grimCalls,
    sleeps,
    deps: {
      grim: async (argv) => {
        grimCalls.push(argv);
        options.duringGrim?.();
        return options.shot ?? { kind: "png", bytes: IMAGE };
      },
      sleep: async (ms) => {
        sleeps.push(ms);
        options.duringSleep?.();
      },
      now: () => options.now ?? LATER,
      pidStartedAtMs: () => options.startedAt?.getTime() ?? null,
    },
  };
}

interface Run {
  readonly code: number;
  readonly stdout: string;
  readonly json: Record<string, unknown>;
}

async function look(argv: readonly string[], deps: LookDeps): Promise<Run> {
  const out: string[] = [];
  const log = spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
    out.push(parts.join(" "));
  });
  const error = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const code = await runLook(argv, deps);
    const stdout = out.join("\n");
    return { code, stdout, json: stdout === "" ? {} : JSON.parse(stdout) };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

function storedImages(): string[] {
  const root = join(base, "state", "captures");
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, encoding: "utf8" }).filter((entry) => entry.endsWith(".png"));
}

function lastAudit(): AuditRecord {
  expect(verifyAuditLog()).toEqual({ ok: true, count: tailAuditLog(1_000).length });
  const [record] = tailAuditLog(1);
  if (record === undefined) throw new Error("no audit record was written");
  return record;
}

function expectRefused(run: Run, h: Harness, exit: number, reason: string, out?: string): AuditRecord {
  expect(run.code).toBe(exit);
  expect(run.json).toMatchObject({ ok: false, code: exit, reason });
  expect(storedImages()).toEqual([]);
  if (out !== undefined) expect(existsSync(out)).toBe(false);
  const record = lastAudit();
  expect(record).toMatchObject({ tool: "look", target_kind: "window", stable_id: ID, rule: reason });
  expect(record.image_sha256).toBeUndefined();
  return record;
}

describe("look: allowed captures", () => {
  test("an owned visible window is captured with grim -T alone, stored, printed and audited", async () => {
    await desktop();
    await own();
    const h = harness();
    const run = await look([ID, "--json"], h.deps);
    expect(run.code).toBe(EXIT.OK);
    expect(h.grimCalls).toEqual([["-T", ID, "-t", "png", "-"]]);
    expect(h.grimCalls.flat().some((arg) => arg === "-o" || arg === "-g")).toBe(false);
    const sha256 = sha256Hex(IMAGE);
    expect(run.json).toEqual({ ok: true, path: expect.any(String), sha256, width: 320, height: 200 });
    const path = String(run.json["path"]);
    expect(new Uint8Array(readFileSync(path))).toEqual(IMAGE);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(lastAudit()).toMatchObject({
      decision: "allow",
      rule: "owned_window",
      image_sha256: sha256,
      path,
      stable_id: ID,
      class: "org.tandem.fixture",
      title_sha256: sha256Hex("tandem-fixture-t20"),
    });
  });

  test("--out receives the same image", async () => {
    await desktop();
    await own();
    const out = join(base, "shots", "t20.png");
    const run = await look([ID, "--out", out, "--json"], harness().deps);
    expect(run.code).toBe(EXIT.OK);
    expect(run.json["out"]).toBe(out);
    expect(new Uint8Array(readFileSync(out))).toEqual(IMAGE);
  });

  test("a handed-over window is captured", async () => {
    await desktop({ tags: handedTags() });
    const run = await look([ID, "--json"], harness().deps);
    expect(run.code).toBe(EXIT.OK);
    expect(lastAudit()).toMatchObject({ decision: "allow", image_sha256: sha256Hex(IMAGE) });
  });
});

describe("look: refusals write an audit record and no file", () => {
  test("a window neither owned nor handed over exits 4", async () => {
    await desktop();
    const h = harness();
    const out = join(base, "t20.png");
    expectRefused(await look([ID, "--out", out, "--json"], h.deps), h, EXIT.REFUSED, "not_owned", out);
    expect(lastAudit().decision).toBe("refuse");
    expect(h.grimCalls).toEqual([]);
  });

  for (const denied of ["org.tandem.pinentryfixture", "org.tandem.nngceckbapebfimnlniiiahkandclblb"]) {
    test(`deny class ${denied} is refused even when handed over`, async () => {
      await desktop({ class: denied, initialClass: denied, tags: handedTags() });
      const h = harness();
      const out = join(base, "t20.png");
      expectRefused(await look([ID, "--out", out, "--json"], h.deps), h, EXIT.REFUSED, "deny_class", out);
      expect(h.grimCalls).toEqual([]);
    });
  }

  test("a deny class in initialClass alone is refused even when owned", async () => {
    await desktop({ initialClass: "org.tandem.pinentryfixture" });
    await own();
    const h = harness();
    expectRefused(await look([ID, "--json"], h.deps), h, EXIT.REFUSED, "deny_class");
    expect(h.grimCalls).toEqual([]);
  });

  test("the seat's host window exits 7 use_seat_look although it is owned", async () => {
    await desktop();
    await own("seat");
    const h = harness();
    expect(expectRefused(await look([ID, "--json"], h.deps), h, EXIT.UNSUPPORTED, "use_seat_look").decision).toBe("refuse");
    expect(h.grimCalls).toEqual([]);
  });

  test("an owned window of the seat's host class exits 7 use_seat_look", async () => {
    await desktop({ class: "wlroots", initialClass: "wlroots" });
    await own("other");
    const h = harness();
    expectRefused(await look([ID, "--json"], h.deps), h, EXIT.UNSUPPORTED, "use_seat_look");
  });

  test("a window that is gone exits 5", async () => {
    await desktop();
    fake?.setClients([]);
    const h = harness();
    const record = expectRefused(await look([ID, "--json"], h.deps), h, EXIT.STALE_TARGET, "gone");
    expect(record.decision).toBe("refuse");
    expect(h.grimCalls).toEqual([]);
  });

  test("a set stop latch exits 6 before grim", async () => {
    await desktop();
    await own();
    stop();
    const h = harness();
    expectRefused(await look([ID, "--json"], h.deps), h, EXIT.STOPPED, "stopped");
    expect(h.grimCalls).toEqual([]);
  });

  test("a missing capture.json exits 7", async () => {
    await desktop();
    await own();
    process.env["TANDEM_CAPTURE_JSON"] = join(base, "absent.json");
    const h = harness();
    expectRefused(await look([ID, "--json"], h.deps), h, EXIT.UNSUPPORTED, "capture_unmeasured");
    expect(h.grimCalls).toEqual([]);
  });
});

describe("look: the window is re-read after grim", () => {
  const changes: readonly [string, () => void, string][] = [
    ["its title changed", () => fake?.setClients([client({ title: "tandem-fixture-t20-retitled" })]), "attributes_changed"],
    ["its class changed", () => fake?.setClients([client({ class: "org.tandem.other" })]), "attributes_changed"],
    ["it closed", () => fake?.setClients([]), "gone"],
  ];
  for (const [what, change, reason] of changes) {
    test(`the image is discarded with exit 5 when ${what}`, async () => {
      await desktop();
      await own();
      const h = harness({ duringGrim: change });
      const out = join(base, "t20.png");
      const record = expectRefused(await look([ID, "--out", out, "--json"], h.deps), h, EXIT.STALE_TARGET, reason, out);
      expect(record.decision).toBe("refuse");
      expect(h.grimCalls.length).toBe(1);
    });
  }
});

describe("look: capture.json decides hidden windows", () => {
  test("hidden_fresh false: a hidden owned window exits 7, a visible one is captured", async () => {
    setRules({ ...MEASURED, hidden_fresh: false });
    await desktop({ workspace: { name: HIDDEN } });
    await own();
    const h = harness();
    expectRefused(await look([ID, "--json"], h.deps), h, EXIT.UNSUPPORTED, "hidden_capture_unsupported");
    expect(h.grimCalls).toEqual([]);
    fake?.setClients([client()]);
    expect((await look([ID, "--json"], harness().deps)).code).toBe(EXIT.OK);
  });

  test("hidden_fresh false: a window hidden in its group exits 7", async () => {
    setRules({ ...MEASURED, hidden_fresh: false });
    await desktop({ hidden: true });
    await own();
    const h = harness();
    expectRefused(await look([ID, "--json"], h.deps), h, EXIT.UNSUPPORTED, "hidden_capture_unsupported");
  });

  test("hidden_fresh false: a window on the special workspace a monitor shows is on screen", async () => {
    setRules({ ...MEASURED, hidden_fresh: false });
    await desktop({ workspace: { name: HIDDEN } }, HIDDEN);
    await own();
    expect((await look([ID, "--json"], harness().deps)).code).toBe(EXIT.OK);
  });

  test("needs_render_unfocused: a hidden handed-over window exits 7, a hidden owned one is captured", async () => {
    setRules({ ...MEASURED, needs_render_unfocused: true });
    await desktop({ workspace: { name: HIDDEN }, tags: handedTags() });
    const h = harness();
    expectRefused(await look([ID, "--json"], h.deps), h, EXIT.UNSUPPORTED, "hidden_capture_unsupported");
    expect(h.grimCalls).toEqual([]);
    fake?.setClients([client({ workspace: { name: HIDDEN } })]);
    await own();
    expect((await look([ID, "--json"], harness().deps)).code).toBe(EXIT.OK);
  });

  test("hidden_fresh without the rule: hidden owned and handed-over windows are captured", async () => {
    await desktop({ workspace: { name: HIDDEN }, tags: handedTags() });
    expect((await look([ID, "--json"], harness().deps)).code).toBe(EXIT.OK);
    fake?.setClients([client({ workspace: { name: HIDDEN } })]);
    await own();
    expect((await look([ID, "--json"], harness().deps)).code).toBe(EXIT.OK);
  });
});

describe("look: settling after open", () => {
  test("an owned window recorded less than settle_ms ago is captured only after the rest of it", async () => {
    await desktop();
    await own();
    const h = harness({ now: new Date(OPENED.getTime() + 300) });
    expect((await look([ID, "--json"], h.deps)).code).toBe(EXIT.OK);
    expect(h.sleeps).toEqual([500]);
  });

  test("a stop during the settle exits 6 without grim", async () => {
    await desktop();
    await own();
    const h = harness({ now: OPENED, duringSleep: () => stop() });
    expectRefused(await look([ID, "--json"], h.deps), h, EXIT.STOPPED, "stopped");
    expect(h.sleeps).toEqual([800]);
    expect(h.grimCalls).toEqual([]);
  });

  test("a handed-over window is not delayed", async () => {
    await desktop({ tags: handedTags() });
    const h = harness({ now: OPENED });
    expect((await look([ID, "--json"], h.deps)).code).toBe(EXIT.OK);
    expect(h.sleeps).toEqual([]);
  });

  test("a handed-over window whose process started less than settle_ms ago is captured only after the rest of it", async () => {
    await desktop({ tags: handedTags() });
    const h = harness({ startedAt: OPENED, now: new Date(OPENED.getTime() + 300) });
    expect((await look([ID, "--json"], h.deps)).code).toBe(EXIT.OK);
    expect(h.sleeps).toEqual([500]);
    expect(h.grimCalls.length).toBe(1);
  });

  test("a stop during a handed-over window's settle exits 6 without grim", async () => {
    await desktop({ tags: handedTags() });
    const h = harness({ startedAt: OPENED, now: OPENED, duringSleep: () => stop() });
    expectRefused(await look([ID, "--json"], h.deps), h, EXIT.STOPPED, "stopped");
    expect(h.sleeps).toEqual([800]);
    expect(h.grimCalls).toEqual([]);
  });

  test("a window handed over less than settle_ms ago by an old process waits for the rest of it", async () => {
    await desktop({ tags: handedTags() });
    handedAt(new Date(OPENED.getTime() - 60_000));
    handedAt(new Date(OPENED.getTime() + 200));
    const h = harness({ startedAt: new Date(OPENED.getTime() - 3_600_000), now: new Date(OPENED.getTime() + 500) });
    expect((await look([ID, "--json"], h.deps)).code).toBe(EXIT.OK);
    expect(h.sleeps).toEqual([500]);
  });

  test("a handed-over window started and handed over more than settle_ms ago is not delayed", async () => {
    await desktop({ tags: handedTags() });
    handedAt(new Date(OPENED.getTime() - 5_000));
    const h = harness({ startedAt: new Date(OPENED.getTime() - 10_000), now: OPENED });
    expect((await look([ID, "--json"], h.deps)).code).toBe(EXIT.OK);
    expect(h.sleeps).toEqual([]);
  });

  test("a process start later than now is clock skew and is ignored", async () => {
    await desktop({ tags: handedTags() });
    const h = harness({ startedAt: new Date(OPENED.getTime() + 60_000), now: OPENED });
    expect((await look([ID, "--json"], h.deps)).code).toBe(EXIT.OK);
    expect(h.sleeps).toEqual([]);
  });
});

describe("look: failures return no image", () => {
  test("a failed audit write discards the stored and --out copies and prints no path", async () => {
    await desktop();
    await own();
    mkdirSync(join(base, "state"), { recursive: true });
    writeFileSync(join(base, "state", "audit.ndjson"), "not json\n");
    const out = join(base, "t20.png");
    const run = await look([ID, "--out", out, "--json"], harness().deps);
    expect(run.code).toBe(EXIT.FAILURE);
    expect(run.json).toMatchObject({ ok: false, reason: "audit_failed" });
    expect(run.json["path"]).toBeUndefined();
    expect(run.stdout).not.toContain(".png");
    expect(storedImages()).toEqual([]);
    expect(existsSync(out)).toBe(false);
  });

  test("an --out that cannot be written leaves no stored copy and is audited as an error", async () => {
    await desktop();
    await own();
    writeFileSync(join(base, "blocker"), "");
    const out = join(base, "blocker", "t20.png");
    const h = harness();
    expect(expectRefused(await look([ID, "--out", out, "--json"], h.deps), h, EXIT.FAILURE, "store_failed", out).decision).toBe("error");
  });

  test("a failed grim is audited as an error", async () => {
    await desktop();
    await own();
    const h = harness({ shot: { kind: "failed", exit: EXIT.FAILURE, reason: "grim ended on SIGSEGV" } });
    expect(expectRefused(await look([ID, "--json"], h.deps), h, EXIT.FAILURE, "grim_failed").decision).toBe("error");
  });

  test("bytes that are no PNG are not stored", async () => {
    await desktop();
    await own();
    const h = harness({ shot: { kind: "png", bytes: new TextEncoder().encode("P6\n320 200\n255\n") } });
    expectRefused(await look([ID, "--json"], h.deps), h, EXIT.FAILURE, "not_png");
  });

  test("a missing id is a usage error", async () => {
    const run = await look(["--json"], harness().deps);
    expect(run.code).toBe(EXIT.USAGE);
  });

  const usageErrors: readonly (readonly string[])[] = [
    [ID, "--out", "--json"],
    ["--out", "--json"],
    [ID, "--bogus", "--json"],
    [ID, ID, "--json"],
  ];
  for (const argv of usageErrors) {
    test(`look ${argv.join(" ")} is a usage error with one JSON object and no capture`, async () => {
      const h = harness();
      const run = await look(argv, h.deps);
      expect(run.code).toBe(EXIT.USAGE);
      expect(run.json).toMatchObject({ ok: false, code: EXIT.USAGE });
      expect(h.grimCalls).toEqual([]);
      expect(storedImages()).toEqual([]);
    });
  }
});

describe("pngSize", () => {
  test("reads the IHDR size and rejects other bytes", () => {
    expect(pngSize(png(1, 65_536))).toEqual({ width: 1, height: 65_536 });
    expect(pngSize(IMAGE.subarray(0, 20))).toBeNull();
    expect(pngSize(png(0, 10))).toBeNull();
    expect(pngSize(new Uint8Array(45))).toBeNull();
  });
});
