import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runStop } from "../src/commands/stop.ts";
import { EXIT } from "../src/core/exit.ts";
import { readJournal } from "../src/core/journal.ts";
import * as latchModule from "../src/core/latch.ts";
import { StoppedError, checkGate, latchFile, readLatch, stop } from "../src/core/latch.ts";
import { monotonicNs } from "../src/core/timing.ts";
import type { EffectResult } from "../src/stop/registry.ts";

const repoRoot = join(import.meta.dir, "..");
const binPath = join(repoRoot, "bin", "tandem");
const gateDemo = join(import.meta.dir, "tools", "gate-demo.ts");
const effectsFixture = join(import.meta.dir, "fixtures", "stop-effects");

const ENV_NAMES = ["TANDEM_RUNTIME_DIR", "TANDEM_STATE_DIR"] as const;

let base = "";
let runtime = "";
const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "tandem-latch-"));
  runtime = join(base, "runtime");
  for (const name of ENV_NAMES) savedEnv.set(name, process.env[name]);
  process.env["TANDEM_RUNTIME_DIR"] = runtime;
  process.env["TANDEM_STATE_DIR"] = join(base, "state");
});

afterEach(() => {
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(base, { recursive: true, force: true });
});

function writeCtl(text: string): void {
  mkdirSync(runtime, { recursive: true });
  writeFileSync(latchFile(), text);
}

function ctl(): string {
  return readFileSync(latchFile(), "utf8");
}

function gateExit(epochAtStart: number): number {
  try {
    checkGate(epochAtStart);
    return EXIT.OK;
  } catch (e) {
    if (!(e instanceof StoppedError)) throw e;
    return e.exitCode;
  }
}

interface Spawned {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function spawn(argv: readonly string[]): Spawned {
  const result = Bun.spawnSync([...argv], { cwd: repoRoot, env: { ...process.env } });
  const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
  return { exitCode: result.exitCode, stdout: decode(result.stdout), stderr: decode(result.stderr) };
}

describe("latch", () => {
  test("a missing file reads as 0 0 and the gate is clear", () => {
    expect(readLatch()).toEqual({ epoch: 0, stopped: false });
    expect(gateExit(0)).toBe(EXIT.OK);
  });

  test("a well-formed line is read with or without its newline", () => {
    writeCtl("7 0\n");
    expect(readLatch()).toEqual({ epoch: 7, stopped: false });
    writeCtl("7 1");
    expect(readLatch()).toEqual({ epoch: 7, stopped: true });
  });

  test("a file that is not one latch line reads as stopped", () => {
    const garbled = [
      "", "x", "1", "1 2", "1 1 1", "-1 0", "01 0", " 1 0", "1  0", "1.5 0", "1 0\n\n", "1 0\ngarbage\n", "1 0\r\n",
      "0 0 ", `${Number.MAX_SAFE_INTEGER} 0\n`, "9007199254740993 0\n", '{"epoch":1,"stopped":false}',
    ];
    for (const text of garbled) {
      writeCtl(text);
      expect(readLatch()).toEqual({ epoch: 0, stopped: true });
      expect(gateExit(0)).toBe(EXIT.STOPPED);
    }
  });

  test("a latch path that cannot be read as a file reads as stopped", () => {
    mkdirSync(latchFile(), { recursive: true });
    expect(readLatch().stopped).toBe(true);
    expect(gateExit(0)).toBe(EXIT.STOPPED);
  });

  test("stop writes the next epoch with flag 1 and leaves one private file", () => {
    expect(stop()).toEqual({ epoch: 1, stopped: true });
    expect(ctl()).toBe("1 1\n");
    writeCtl("4 0\n");
    expect(stop()).toEqual({ epoch: 5, stopped: true });
    expect(stop()).toEqual({ epoch: 6, stopped: true });
    expect(ctl()).toBe("6 1\n");
    expect(readdirSync(runtime)).toEqual(["ctl"]);
    expect(statSync(latchFile()).mode & 0o777).toBe(0o600);
    expect(statSync(runtime).mode & 0o777).toBe(0o700);
  });

  test("stop on a garbled file writes a valid stopped latch", () => {
    writeCtl("7 garbage");
    const latch = stop();
    expect(latch.stopped).toBe(true);
    expect(Number.isSafeInteger(latch.epoch)).toBe(true);
    expect(latch.epoch).toBeGreaterThan(7);
    expect(ctl()).toBe(`${latch.epoch} 1\n`);
    expect(readLatch()).toEqual(latch);
  });

  test("the gate fails when the flag is set or the epoch is not the caller's", () => {
    writeCtl("3 0\n");
    expect(gateExit(3)).toBe(EXIT.OK);
    expect(gateExit(2)).toBe(EXIT.STOPPED);
    expect(gateExit(4)).toBe(EXIT.STOPPED);
    writeCtl("3 1\n");
    expect(gateExit(3)).toBe(EXIT.STOPPED);
  });

  test("no export of the latch module clears the flag, whatever it is called with", () => {
    writeCtl("5 1\n");
    const argLists: readonly (readonly unknown[])[] = [[], [0], [5], [6], ["0"], [false], [{ epoch: 6, stopped: false }]];
    for (const exported of Object.values(latchModule)) {
      if (typeof exported !== "function") continue;
      for (const args of argLists) {
        try {
          Reflect.apply(exported, undefined, args);
        } catch (e) {
          expect(e).toBeInstanceOf(Error);
        }
        expect(ctl()).toMatch(/^[1-9]\d* 1\n$/);
      }
    }
  });
});

describe("stop command", () => {
  const failures: string[] = [];
  const record = (name: string): void => void failures.push(name);

  beforeEach(() => {
    failures.length = 0;
  });

  function controlStops(): { ctl_epoch: number; effects: EffectResult[] }[] {
    return readJournal()
      .filter((entry) => entry.kind === "control.stop")
      .map((entry) => ({ ctl_epoch: entry.ctl_epoch, effects: JSON.parse(entry.outcome ?? "").effects }));
  }

  test("the latch is written before an effect runs and before the journal exists", async () => {
    const report = await runStop({ effectsOnly: false }, effectsFixture, record);
    const observed: unknown = JSON.parse(readFileSync(join(runtime, "observed.json"), "utf8"));
    expect(observed).toEqual({ ctl: "1 1\n", journal_exists: false });
    expect(report).toMatchObject({ ctl_epoch: 1, stopped: true, latch_written: true });
    expect(controlStops().map((entry) => entry.ctl_epoch)).toEqual([1]);
  });

  test("failing effects stop neither the others nor the journal record", async () => {
    const before = monotonicNs();
    const report = await runStop({ effectsOnly: false }, effectsFixture, record);
    const after = monotonicNs();

    expect(report.effects.map((effect) => [effect.name, effect.ok, effect.error])).toEqual([
      ["a-waits", true, undefined],
      ["b-releases", true, undefined],
      ["c-throws", false, "Error"],
      ["d-rejects", false, "FixtureError:EFIXTURE"],
      ["e-invalid", false, "InvalidEffectError"],
      ["f-broken-import", false, "Error"],
      ["observe", true, undefined],
    ]);
    expect(failures).toEqual(["c-throws", "d-rejects", "e-invalid", "f-broken-import"]);

    const done = new Map(report.effects.map((effect) => [effect.name, BigInt(effect.t_done_mono_ns)]));
    for (const stamp of done.values()) {
      expect(stamp >= before && stamp <= after).toBe(true);
    }
    expect((done.get("a-waits") ?? 0n) >= (done.get("b-releases") ?? 0n)).toBe(true);
    expect(controlStops()).toEqual([{ ctl_epoch: 1, effects: [...report.effects] }]);
  });

  test("--effects-only leaves the latch file as the chord wrote it", async () => {
    writeCtl("3 1\n");
    const report = await runStop({ effectsOnly: true }, effectsFixture, record);
    expect(ctl()).toBe("3 1\n");
    expect(report).toMatchObject({ ctl_epoch: 3, stopped: true, latch_written: false });
    expect(controlStops().map((entry) => entry.ctl_epoch)).toEqual([3]);
  });

  // The shipped effects; the hand-off's is a no-op while no hand-off block is
  // recorded, the listen one's while nothing is recording, and the seat's
  // while no seat is up.
  const shippedEffects = [
    { name: "handoff", ok: true, t_done_mono_ns: expect.any(String) },
    { name: "listen", ok: true, t_done_mono_ns: expect.any(String) },
    { name: "seat", ok: true, t_done_mono_ns: expect.any(String) },
  ];

  test("tandem stop sets the latch and the gate demo follows the file", () => {
    const stopped = spawn([binPath, "stop", "--json"]);
    expect(stopped.exitCode).toBe(EXIT.OK);
    expect(JSON.parse(stopped.stdout)).toEqual({ ok: true, ctl_epoch: 1, stopped: true, latch_written: true, effects: shippedEffects });
    expect(ctl()).toBe("1 1\n");
    expect(spawn(["bun", "run", gateDemo]).exitCode).toBe(EXIT.STOPPED);

    writeCtl("2 0\n");
    expect(spawn(["bun", "run", gateDemo]).exitCode).toBe(EXIT.OK);
    expect(spawn(["bun", "run", gateDemo, "--epoch", "1"]).exitCode).toBe(EXIT.STOPPED);

    writeCtl("x");
    expect(spawn(["bun", "run", gateDemo]).exitCode).toBe(EXIT.STOPPED);
  });

  test("tandem stop --effects-only --json prints one object and does not touch the latch", () => {
    writeCtl("2 0\n");
    const result = spawn([binPath, "stop", "--effects-only", "--json"]);
    expect(result.exitCode).toBe(EXIT.OK);
    expect(JSON.parse(result.stdout)).toEqual({ ok: true, ctl_epoch: 2, stopped: false, latch_written: false, effects: shippedEffects });
    expect(ctl()).toBe("2 0\n");
    expect(controlStops()).toEqual([{ ctl_epoch: 2, effects: shippedEffects }]);
  });

  test("an unknown argument is a usage error that writes nothing", () => {
    const plain = spawn([binPath, "stop", "--bogus"]);
    expect(plain.exitCode).toBe(EXIT.USAGE);
    expect(plain.stdout).toBe("");
    const json = spawn([binPath, "stop", "--json", "--bogus"]);
    expect(json.exitCode).toBe(EXIT.USAGE);
    expect(JSON.parse(json.stdout)).toMatchObject({ ok: false, code: EXIT.USAGE });
    expect(existsSync(runtime)).toBe(false);
  });

  test("there is no command that resumes", () => {
    const result = spawn([binPath, "resume"]);
    expect(result.exitCode).toBe(EXIT.USAGE);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).toBe("unknown command: resume");
    const help: { commands: { name: string }[] } = JSON.parse(spawn([binPath, "help", "--json"]).stdout);
    const names = help.commands.map((command) => command.name);
    expect(names).toContain("stop");
    expect(names.filter((name) => name === "resume" || name === "_decide")).toEqual([]);
  });
});
