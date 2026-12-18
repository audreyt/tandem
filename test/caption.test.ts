// allow: SIZE_OK — one sandbox helper serves the caption, voice-cache and status contract cases together.
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import type { FSWatcher } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT } from "../src/core/exit.ts";
import { acquireLock } from "../src/core/lock.ts";

const repoRoot = join(import.meta.dir, "..");
const binPath = join(repoRoot, "bin", "tandem");
const presetsDir = join(import.meta.dir, "shims", "presets");

interface Sandbox {
  readonly base: string;
  readonly runtime: string;
  readonly state: string;
  readonly shimLog: string;
}

interface LogLine {
  readonly cmd: string;
  readonly argv: readonly string[];
  readonly env: Record<string, string | null>;
  readonly matched: boolean;
}

interface StateFile {
  readonly phase: string;
  readonly caption: { readonly text: string; readonly ts: string; readonly done: boolean };
}

interface JournalRecord {
  readonly kind: string;
  readonly payload_sha256?: string;
  readonly outcome?: string;
  readonly target?: { readonly length?: number; readonly sha256?: string };
}

const bases: string[] = [];

afterEach(() => {
  for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true });
});

function makeSandbox(speak: boolean): Sandbox {
  const base = mkdtempSync(join(tmpdir(), "tandem-caption-"));
  bases.push(base);
  const sandbox: Sandbox = {
    base,
    runtime: join(base, "runtime"),
    state: join(base, "state"),
    shimLog: join(base, "calls.jsonl"),
  };
  writeFileSync(join(base, "config.toml"), `[replies]\nspeak = ${speak}\n`);
  mkdirSync(join(base, "omarchy"), { recursive: true });
  writeFileSync(join(base, "omarchy", "version"), "test-omarchy-1\n");
  return sandbox;
}

function envFor(sandbox: Sandbox, preset: string | null): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || key.startsWith("TANDEM_SHIM_") || key === "TANDEM_REPLIES_SPEAK") {
      continue;
    }
    env[key] = value;
  }
  env["TANDEM_RUNTIME_DIR"] = sandbox.runtime;
  env["TANDEM_STATE_DIR"] = sandbox.state;
  env["TANDEM_CONFIG"] = join(sandbox.base, "config.toml");
  env["OMARCHY_PATH"] = join(sandbox.base, "omarchy");
  if (preset !== null) {
    env["PATH"] = `${join(presetsDir, preset)}:${env["PATH"] ?? ""}`;
    env["TANDEM_SHIM_LOG"] = sandbox.shimLog;
  }
  return env;
}

interface Result {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runBin(args: readonly string[], env: Record<string, string>): Result {
  const result = Bun.spawnSync([binPath, ...args], { cwd: repoRoot, env });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function readStateFile(sandbox: Sandbox): StateFile {
  return JSON.parse(readFileSync(join(sandbox.runtime, "state.json"), "utf8")) as StateFile;
}

function journalText(sandbox: Sandbox): string {
  const dir = join(sandbox.state, "journal");
  if (!existsSync(dir)) return "";
  return readdirSync(dir)
    .filter((name) => name.endsWith(".ndjson"))
    .map((name) => readFileSync(join(dir, name), "utf8"))
    .join("");
}

function journalRecords(sandbox: Sandbox): JournalRecord[] {
  return journalText(sandbox)
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as JournalRecord);
}

function readShimLog(sandbox: Sandbox): LogLine[] {
  if (!existsSync(sandbox.shimLog)) return [];
  const lines: LogLine[] = [];
  for (const line of readFileSync(sandbox.shimLog, "utf8").split("\n")) {
    if (line === "") continue;
    try {
      lines.push(JSON.parse(line) as LogLine);
    } catch (e) {
      if (!(e instanceof SyntaxError)) throw e;
    }
  }
  return lines;
}

function waitForLog(
  sandbox: Sandbox,
  predicate: (lines: readonly LogLine[]) => boolean,
  label: string,
): { readonly promise: Promise<readonly LogLine[]>; close(): void } {
  let settled = false;
  let watcher: FSWatcher;
  let timer: ReturnType<typeof setTimeout>;
  const promise = new Promise<readonly LogLine[]>((resolve, reject) => {
    const check = (): void => {
      if (settled) return;
      const lines = readShimLog(sandbox);
      if (!predicate(lines)) return;
      settled = true;
      clearTimeout(timer);
      watcher.close();
      resolve(lines);
    };
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      watcher.close();
      reject(new Error(`timed out waiting for ${label}; log=${JSON.stringify(readShimLog(sandbox))}`));
    }, 5000);
    watcher = watch(sandbox.base, check);
    check();
  });
  return {
    promise,
    close: () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      watcher.close();
    },
  };
}

describe("caption", () => {
  test("a 500-plus character caption is cut to 200 code points, stored plain, and journaled by length and hash only", () => {
    const sandbox = makeSandbox(false);
    const env = envFor(sandbox, null);
    const input = "測CAPTION".repeat(100);
    const expected = [...input].slice(0, 200).join("");

    const result = runBin(["caption", input], env);

    expect(result.exitCode).toBe(EXIT.OK);
    const state = readStateFile(sandbox);
    expect(state.caption.text).toBe(expected);
    expect([...state.caption.text].length).toBe(200);
    expect(state.caption.done).toBe(false);

    const sha256 = createHash("sha256").update(expected, "utf8").digest("hex");
    const record = journalRecords(sandbox).find((entry) => entry.kind === "caption.set");
    expect(record).toBeDefined();
    expect(record?.payload_sha256).toBe(sha256);
    expect(record?.outcome).toBe("length:200");
    expect(record?.target).toEqual({ length: 200, sha256 });
    expect(journalText(sandbox)).not.toContain("CAPTION");
    expect(journalText(sandbox)).not.toContain(expected);

    const plain = runBin(["caption", "<b>plain</b>"], env);
    expect(plain.exitCode).toBe(EXIT.OK);
    expect(readStateFile(sandbox).caption.text).toBe("<b>plain</b>");
  });

  test("--done sets the caption done flag and words are joined with one space", () => {
    const sandbox = makeSandbox(false);
    const result = runBin(["caption", "--done", "完成", "字幕"], envFor(sandbox, null));

    expect(result.exitCode).toBe(EXIT.OK);
    const caption = readStateFile(sandbox).caption;
    expect(caption.text).toBe("完成 字幕");
    expect(caption.done).toBe(true);
    expect(typeof caption.ts).toBe("string");
    expect(caption.ts).not.toBe("");
  });

  test("unknown flags and missing text exit 2 without writing state", () => {
    const sandbox = makeSandbox(false);
    const env = envFor(sandbox, null);

    const plain = runBin(["caption", "--bogus", "hi"], env);
    expect(plain.exitCode).toBe(EXIT.USAGE);
    expect(plain.stdout).toBe("");

    const json = runBin(["caption", "--json", "--bogus", "hi"], env);
    expect(json.exitCode).toBe(EXIT.USAGE);
    expect(JSON.parse(json.stdout)).toMatchObject({ ok: false, code: EXIT.USAGE });

    const missing = runBin(["caption", "--json"], env);
    expect(missing.exitCode).toBe(EXIT.USAGE);
    expect(JSON.parse(missing.stdout)).toMatchObject({ ok: false, code: EXIT.USAGE });
    expect(existsSync(join(sandbox.runtime, "state.json"))).toBe(false);

    const afterSeparator = runBin(["caption", "--", "--bogus-text"], env);
    expect(afterSeparator.exitCode).toBe(EXIT.OK);
    expect(readStateFile(sandbox).caption.text).toBe("--bogus-text");
  });

  test("with speak enabled and a ready voice, doctor is probed once (cached) and each caption is spoken detached", async () => {
    const sandbox = makeSandbox(true);
    const env = envFor(sandbox, "voice-ready");

    const first = waitForLog(
      sandbox,
      (lines) => lines.some((line) => line.argv[0] === "say" && line.argv[1] === "hello caption"),
      "first say",
    );
    try {
      const result = runBin(["caption", "hello caption"], env);
      expect(result.exitCode).toBe(EXIT.OK);
      await first.promise;
    } finally {
      first.close();
    }

    const second = waitForLog(
      sandbox,
      (lines) => lines.some((line) => line.argv[0] === "say" && line.argv[1] === "second caption"),
      "second say",
    );
    try {
      const result = runBin(["caption", "--json", "second caption"], env);
      expect(result.exitCode).toBe(EXIT.OK);
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, spoken: true });
      await second.promise;
    } finally {
      second.close();
    }

    const lines = readShimLog(sandbox);
    expect(lines.filter((line) => line.argv[0] === "doctor").map((line) => line.argv)).toEqual([
      ["doctor", "--json"],
    ]);
    expect(lines.filter((line) => line.argv[0] === "say").map((line) => line.argv)).toEqual([
      ["say", "hello caption"],
      ["say", "second caption"],
    ]);

    const cache = JSON.parse(
      readFileSync(join(sandbox.runtime, "voice-doctor-cache.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(cache).toEqual({
      omarchy_version: "test-omarchy-1",
      omarchy_voice_path: join(presetsDir, "voice-ready", "omarchy-voice"),
      speech_ready: true,
    });
  });

  test("with speak enabled and no voice ready, caption succeeds and nothing is spoken", () => {
    const sandbox = makeSandbox(true);
    const result = runBin(["caption", "hi"], envFor(sandbox, "voice-not-ready"));

    expect(result.exitCode).toBe(EXIT.OK);
    expect(readStateFile(sandbox).caption.text).toBe("hi");
    const lines = readShimLog(sandbox);
    expect(lines.filter((line) => line.argv[0] === "doctor").map((line) => line.argv)).toEqual([
      ["doctor", "--json"],
    ]);
    expect(lines.filter((line) => line.argv[0] === "say")).toEqual([]);
  });

  test("with speak disabled, omarchy-voice is never called", () => {
    const sandbox = makeSandbox(false);
    const result = runBin(["caption", "quiet"], envFor(sandbox, "voice-ready"));

    expect(result.exitCode).toBe(EXIT.OK);
    expect(readStateFile(sandbox).caption.text).toBe("quiet");
    expect(existsSync(sandbox.shimLog)).toBe(false);
  });
});

describe("status", () => {
  test("status --json merges state, latch and held locks; stop flips stopped", () => {
    const sandbox = makeSandbox(false);
    const env = envFor(sandbox, null);

    const fresh = runBin(["status", "--json"], env);
    expect(fresh.exitCode).toBe(EXIT.OK);
    expect(JSON.parse(fresh.stdout)).toMatchObject({
      phase: "idle",
      stopped: false,
      epoch: 0,
      locks: [],
    });

    expect(runBin(["caption", "測試字幕"], env).exitCode).toBe(EXIT.OK);

    const savedRuntime = process.env["TANDEM_RUNTIME_DIR"];
    process.env["TANDEM_RUNTIME_DIR"] = sandbox.runtime;
    let lock: ReturnType<typeof acquireLock>;
    try {
      lock = acquireLock("window:test", "test-owner");
    } finally {
      if (savedRuntime === undefined) delete process.env["TANDEM_RUNTIME_DIR"];
      else process.env["TANDEM_RUNTIME_DIR"] = savedRuntime;
    }
    try {
      const held = runBin(["status", "--json"], env);
      expect(held.exitCode).toBe(EXIT.OK);
      const report = JSON.parse(held.stdout) as {
        phase: string;
        caption: { text: string };
        stopped: boolean;
        locks: readonly {
          key: string;
          owner: string | null;
          pid: number | null;
          start_ticks: string | null;
          live: boolean;
        }[];
      };
      expect(report.phase).toBe("idle");
      expect(report.caption.text).toBe("測試字幕");
      expect(report.stopped).toBe(false);
      expect(report.locks).toEqual([
        {
          key: "window:test",
          owner: "test-owner",
          pid: process.pid,
          start_ticks: expect.any(String),
          live: true,
        },
      ]);
    } finally {
      lock.release();
    }

    expect(runBin(["stop", "--json"], env).exitCode).toBe(EXIT.OK);
    const stopped = runBin(["status", "--json"], env);
    expect(stopped.exitCode).toBe(EXIT.OK);
    expect(JSON.parse(stopped.stdout)).toMatchObject({ stopped: true, epoch: 1, locks: [] });

    const human = runBin(["status"], env);
    expect(human.exitCode).toBe(EXIT.OK);
    expect(human.stdout).toContain("phase: idle");
    expect(human.stdout).toContain("stopped: true");
  });

  test("status rejects unknown flags with exit 2", () => {
    const sandbox = makeSandbox(false);
    const env = envFor(sandbox, null);

    const plain = runBin(["status", "--bogus"], env);
    expect(plain.exitCode).toBe(EXIT.USAGE);
    expect(plain.stdout).toBe("");

    const json = runBin(["status", "--json", "--bogus"], env);
    expect(json.exitCode).toBe(EXIT.USAGE);
    expect(JSON.parse(json.stdout)).toMatchObject({ ok: false, code: EXIT.USAGE });
  });
});
