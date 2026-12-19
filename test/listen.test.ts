import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import { EXIT } from "../src/core/exit.ts";
import { readJournal } from "../src/core/journal.ts";
import { HANDED_TAG } from "../src/core/ownership.ts";
import { readState, startTicks, stateFile } from "../src/core/state.ts";
import { release, say } from "../src/door/execute.ts";
import type { Release, SayRequest, SayResult } from "../src/door/execute.ts";
import { MIN_RECORDING_MS, beginRecording, cancelRecording, finishListening, parseTranscript, pidFile, transcribe } from "../src/door/listen.ts";
import type { Begun, ListenDeps, Recording, StopRequest, Transcript } from "../src/door/listen.ts";
import { run as stopEffect } from "../src/stop/effects/listen.ts";
import { FakeHypr, fixtureClients } from "./support/fake-hypr.ts";

const repoRoot = join(import.meta.dir, "..");
const binPath = join(repoRoot, "bin", "tandem");
const shimsDir = join(import.meta.dir, "shims", "bin");
const noSttDir = join(import.meta.dir, "shims", "presets", "no-stt");
const recorderDir = join(import.meta.dir, "fixtures", "listen", "bin");
const cardFixture = join(import.meta.dir, "fixtures", "context", "card.json");
const catalogText = readFileSync(join(import.meta.dir, "fixtures", "omarchy-commands.json"), "utf8");

// Every recorder, transcriber, catalogue and Rex call reaches a double: the
// recorder double first, then the shims, then bun and the system tools
// (`timeout` among them). Children are handed this PATH explicitly, because
// Bun starts a child with the environment this process began with.
const BASE_PATH = `${dirname(process.execPath)}:/usr/bin:/bin`;
const RECORDING_PATH = `${recorderDir}:${shimsDir}:${BASE_PATH}`;
const NO_STT_PATH = `${noSttDir}:${shimsDir}:${BASE_PATH}`;
for (const [command, path, expected] of [
  ["pw-record", RECORDING_PATH, join(recorderDir, "pw-record")],
  ["voxtype", RECORDING_PATH, join(shimsDir, "voxtype")],
  ["omarchy", RECORDING_PATH, join(shimsDir, "omarchy")],
  ["rex", RECORDING_PATH, join(shimsDir, "rex")],
  ["pw-record", NO_STT_PATH, join(noSttDir, "pw-record")],
  ["voxtype", NO_STT_PATH, join(noSttDir, "voxtype")],
] as const) {
  if (Bun.which(command, { PATH: path }) !== expected) throw new Error(`${command} is not the double on the test PATH; refusing to run`);
}
if (Bun.which("timeout", { PATH: BASE_PATH }) === null) throw new Error("timeout is not on the test PATH");

const MS = 1_000_000n;
const [clientA, clientB] = fixtureClients();
// Window 18000026 belongs to this process, so its fingerprint is real.
const mine = { ...clientA, pid: process.pid };
const handed = { ...mine, tags: [HANDED_TAG] };
const PINNED_ID = "18000026";

const RELEASE: Release = {
  pinned: null,
  card: { active_window: { class: "org.tandem.fixture", title: "fixture", stable_id: PINNED_ID, handed: true }, rex: null, time: "2026-12-19T00:00:00.000Z" },
};

const ENV_NAMES = [
  "PATH", "TANDEM_STATE_DIR", "TANDEM_CONFIG", "TANDEM_PHRASES", "TANDEM_SHIM_SCRIPT", "TANDEM_SHIM_LOG",
  "TANDEM_CONTEXT_FILE", "OMARCHY_PATH",
] as const;

let base = "";
let runtime = "";
let fake: FakeHypr;
const savedEnv = new Map<string, string | undefined>();
const begun: Started[] = [];

type Started = Extract<Begun, { readonly kind: "started" }>;

function script(rules: readonly unknown[]): void {
  writeFileSync(join(base, "script.json"), JSON.stringify(rules));
}

const RECORDER_RULE = { match: ["pw-record"], stdout: "recording\n", until_signal: true };
const CATALOG_RULES = [{ match: ["omarchy", "commands", "--json"], stdout: catalogText }, { match: ["omarchy"] }];

function heardBy(text: string): unknown[] {
  return [RECORDER_RULE, ...CATALOG_RULES, { match: ["voxtype"], stdout: `Loading audio file: "x"\nProcessing 16000 samples (1.00s)...\n\n${text}\n` }];
}

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), "tandem-listen-"));
  mkdirSync(join(base, "omarchy"));
  writeFileSync(join(base, "omarchy", "version"), "test-omarchy-1\n");
  writeFileSync(join(base, "phrases.toml"), "");
  writeFileSync(join(base, "fixture.wav"), "RIFF-fixture");
  for (const name of ENV_NAMES) savedEnv.set(name, process.env[name]);
  fake = await FakeHypr.start({ clients: [handed, clientB] });
  runtime = process.env["TANDEM_RUNTIME_DIR"] ?? "";
  Object.assign(process.env, {
    PATH: RECORDING_PATH,
    TANDEM_STATE_DIR: join(base, "state"),
    TANDEM_CONFIG: join(base, "config"),
    TANDEM_PHRASES: join(base, "phrases.toml"),
    TANDEM_SHIM_SCRIPT: join(base, "script.json"),
    TANDEM_SHIM_LOG: join(base, "calls.jsonl"),
    OMARCHY_PATH: join(base, "omarchy"),
  });
  delete process.env["TANDEM_CONTEXT_FILE"];
  script(heardBy("把音量調小一點"));
});

afterEach(async () => {
  for (const started of begun.splice(0)) {
    started.kill();
    await started.finished;
  }
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await fake.stop();
  rmSync(base, { recursive: true, force: true });
});

/** Resolves once `holds()` is true, checked on each change in `dir`; the
 * watch is in place before the first check. */
function awaitIn(dir: string, holds: () => boolean): Promise<void> {
  mkdirSync(dir, { recursive: true });
  return new Promise((resolve) => {
    const watcher = watch(dir, () => {
      if (!holds()) return;
      watcher.close();
      resolve();
    });
    if (holds()) {
      watcher.close();
      resolve();
    }
  });
}

function awaitPath(path: string): Promise<void> {
  return awaitIn(dirname(path), () => existsSync(path));
}

function clockAt(ns: bigint): () => bigint {
  return () => ns;
}

/** Starts a recording in this process at monotonic time `startMs`, and
 * waits until the recorder double has created the WAV and logged its call. */
async function record(startMs = 0n): Promise<Started> {
  const before = calls("pw-record").length;
  const started = await beginRecording(clockAt(startMs * MS));
  if (started.kind !== "started") throw new Error(`expected a recording, got ${started.kind}`);
  begun.push(started);
  await awaitPath(started.recording.wav);
  await awaitIn(base, () => calls("pw-record").length > before);
  return started;
}

function leftovers(): string[] {
  if (!existsSync(runtime)) return [];
  return readdirSync(runtime).filter((name) => name.startsWith("utt-") || name.startsWith("listen")).sort();
}

interface ShimCall {
  readonly cmd: string;
  readonly argv: readonly string[];
}

function calls(cmd?: string): ShimCall[] {
  const log = join(base, "calls.jsonl");
  if (!existsSync(log)) return [];
  const all = readFileSync(log, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as ShimCall);
  return cmd === undefined ? all : all.filter((call) => call.cmd === cmd);
}

interface Probe {
  readonly events: string[];
  readonly said: SayRequest[];
  readonly seen: { readonly text: string; readonly done: boolean; readonly phase: string }[];
}

const SAID: SayResult = { code: EXIT.OK, report: { ok: true, dry_run: true, kind: "handoff", reason: "no_match" } };

function probeDeps(heard: Transcript, intentMs: bigint, released: Release | "stale" = RELEASE): { probe: Probe; deps: ListenDeps } {
  const probe: Probe = { events: [], said: [], seen: [] };
  const deps: ListenDeps = {
    clock: clockAt(intentMs * MS),
    release: async (target) => {
      probe.events.push(`release:${target ?? ""}`);
      return released;
    },
    transcribe: async (file) => {
      probe.events.push(`transcribe:${file}`);
      return heard;
    },
    say: async (asked) => {
      probe.events.push("say");
      const state = readState();
      probe.seen.push({ text: state.caption.text, done: state.caption.done, phase: state.phase });
      probe.said.push(asked);
      return SAID;
    },
  };
  return { probe, deps };
}

const STOP: StopRequest = { dryRun: true, printContext: false };

interface Ran {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** The child's environment: nothing of the real desktop, only the doubles,
 * the fake compositor and scratch directories. `undefined` leaves a name out. */
function childEnv(extra: Readonly<Record<string, string | undefined>> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith("TANDEM_")) env[key] = value;
  }
  const wanted: Record<string, string | undefined> = {
    PATH: RECORDING_PATH,
    XDG_RUNTIME_DIR: fake.runtimeDir,
    HYPRLAND_INSTANCE_SIGNATURE: fake.instance,
    TANDEM_RUNTIME_DIR: runtime,
    TANDEM_STATE_DIR: join(base, "state"),
    TANDEM_CONFIG: join(base, "config"),
    TANDEM_PHRASES: join(base, "phrases.toml"),
    TANDEM_SHIM_SCRIPT: join(base, "script.json"),
    TANDEM_SHIM_LOG: join(base, "calls.jsonl"),
    TANDEM_CONTEXT_FILE: cardFixture,
    OMARCHY_PATH: join(base, "omarchy"),
    ...extra,
  };
  for (const [key, value] of Object.entries(wanted)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function spawnTandem(args: readonly string[], extra: Readonly<Record<string, string | undefined>> = {}) {
  return Bun.spawn([binPath, ...args], { cwd: repoRoot, env: childEnv(extra), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
}

async function tandem(args: readonly string[], extra: Readonly<Record<string, string | undefined>> = {}): Promise<Ran> {
  const proc = spawnTandem(args, extra);
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, stdout, stderr };
}

async function recordingOf(): Promise<Recording> {
  await awaitPath(pidFile());
  return JSON.parse(readFileSync(pidFile(), "utf8")) as Recording;
}

describe("listen start", () => {
  test("a second start while listening is a no-op", async () => {
    const first = await record();
    const before = readFileSync(pidFile(), "utf8");
    expect(await beginRecording(clockAt(0n))).toEqual({ kind: "already" });
    expect(readFileSync(pidFile(), "utf8")).toBe(before);
    expect(readState().phase).toBe("listening");
    expect(await cancelRecording()).toBe(first.recording.id);
    await first.finished;
    expect(calls("pw-record")).toHaveLength(1);
  });

  test("the recorder runs under timeout with the cap and the 16 kHz mono s16 format", async () => {
    const started = await record();
    const [call] = calls("pw-record");
    expect(call?.argv).toEqual(["--rate", "16000", "--channels", "1", "--format", "s16", started.recording.wav]);
    expect(started.recording.wav).toBe(join(runtime, `utt-${started.recording.id}.wav`));
    const cmdline = readFileSync(`/proc/${started.recording.pid}/cmdline`, "utf8").split("\0");
    expect(cmdline.slice(0, 3)).toEqual(["timeout", String(loadConfig().listen.max_seconds), "pw-record"]);
  });

  test("with the stop latch set, start shows 已停止, exits 6 and opens no recorder", async () => {
    mkdirSync(runtime, { recursive: true });
    writeFileSync(join(runtime, "ctl"), "1 1\n");
    const ran = await tandem(["listen", "start", "--json"]);
    expect(ran.code).toBe(EXIT.STOPPED);
    expect(JSON.parse(ran.stdout)).toEqual({ ok: false, error: "stopped", code: EXIT.STOPPED });
    expect(readState().caption).toMatchObject({ text: "已停止", done: true });
    expect(calls("pw-record")).toEqual([]);
    expect(leftovers()).toEqual([]);
  });

  test("a recorder that ends on its own leaves nothing behind", async () => {
    const started = await record();
    process.kill(started.recording.pid, "SIGTERM");
    await started.finished;
    expect(startTicks(started.recording.pid)).toBeNull();
    expect(leftovers()).toEqual([]);
    expect(readState().phase).toBe("idle");
    expect((await finishListening(STOP, probeDeps({ ok: true, text: "x" }, 1000n).deps)).report).toEqual({ ok: true, outcome: "idle" });
  });

  test("a pid file left by a start process that is gone is cleared by the next start", async () => {
    const dead = Bun.spawn(["true"]);
    await dead.exited;
    const id = "00000000-0000-4000-8000-000000000001";
    const wav = join(runtime, `utt-${id}.wav`);
    mkdirSync(runtime, { recursive: true });
    writeFileSync(wav, "RIFF-stale");
    const stale: Recording = { v: 1, id, pid: dead.pid, pid_ticks: "1", owner_pid: dead.pid, owner_ticks: "1", wav, t_start_mono_ns: "0" };
    writeFileSync(pidFile(), JSON.stringify(stale));
    const started = await record();
    expect(started.recording.id).not.toBe(id);
    expect(existsSync(wav)).toBe(false);
    expect(leftovers()).toEqual([`listen.pid`, `utt-${started.recording.id}.wav`]);
  });

  test("a start process that is killed stops its recorder and deletes its file", async () => {
    const child = spawnTandem(["listen", "start", "--json"]);
    const recording = await recordingOf();
    await awaitPath(recording.wav);
    child.kill("SIGTERM");
    expect(await child.exited).toBe(143);
    expect(startTicks(recording.pid)).toBeNull();
    expect(leftovers()).toEqual([]);
    expect(readState().phase).toBe("idle");
  });
});

describe("listen stop", () => {
  test("a 100 ms recording is discarded: nothing is transcribed or decided", async () => {
    const started = await record(0n);
    const { probe, deps } = probeDeps({ ok: true, text: "不該聽到" }, 100n);
    const result = await finishListening(STOP, deps);
    expect(result).toEqual({ code: EXIT.OK, report: { ok: true, outcome: "discarded", origin: "microphone" } });
    expect(probe.events).toEqual(["release:"]);
    await started.finished;
    expect(startTicks(started.recording.pid)).toBeNull();
    expect(leftovers()).toEqual([]);
    expect(readState().phase).toBe("idle");
  });

  test("the short-recording threshold is 300 ms", async () => {
    for (const [ms, outcome] of [[MIN_RECORDING_MS - 1, "discarded"], [MIN_RECORDING_MS, "heard"]] as const) {
      const started = await record(1000n);
      const { deps } = probeDeps({ ok: true, text: "把音量調小一點" }, 1000n + BigInt(ms));
      expect((await finishListening(STOP, deps)).report).toMatchObject({ outcome });
      await started.finished;
    }
  });

  const cases: readonly [string, Transcript, number, Record<string, unknown>, string][] = [
    ["success", { ok: true, text: "把音量調小一點" }, EXIT.OK, { ok: true, outcome: "heard", transcript: "把音量調小一點" }, "把音量調小一點"],
    ["an empty transcript", { ok: true, text: "" }, EXIT.OK, { ok: true, outcome: "not_heard", transcript: "" }, "沒聽清楚"],
    ["backend failure", { ok: false, detail: "voxtype transcribe exited 1" }, EXIT.UNSUPPORTED, { ok: false, error: "stt_unavailable", code: EXIT.UNSUPPORTED }, "語音辨識無法使用"],
  ];
  for (const [label, heard, code, report, caption] of cases) {
    test(`the WAV is deleted on ${label}`, async () => {
      const started = await record(0n);
      expect(existsSync(started.recording.wav)).toBe(true);
      const { probe, deps } = probeDeps(heard, 1000n);
      const result = await finishListening(STOP, deps);
      expect(result.code).toBe(code);
      expect(result.report).toMatchObject(report);
      expect(probe.events.slice(0, 2)).toEqual(["release:", `transcribe:${started.recording.wav}`]);
      expect(existsSync(started.recording.wav)).toBe(false);
      await started.finished;
      expect(startTicks(started.recording.pid)).toBeNull();
      expect(leftovers()).toEqual([]);
      expect(readState()).toMatchObject({ phase: "idle", caption: { text: caption } });
    });
  }

  test("the caption holds the transcript before the decision runs", async () => {
    await record(0n);
    const { probe, deps } = probeDeps({ ok: true, text: "幫我看一下這個錯誤" }, 1000n);
    const result = await finishListening(STOP, deps);
    expect(probe.seen).toEqual([{ text: "幫我看一下這個錯誤", done: false, phase: "routing" }]);
    expect(result.report).toMatchObject({ ok: true, outcome: "heard", origin: "microphone", transcript: "幫我看一下這個錯誤", decision: SAID.report });
    expect(readState().caption.text).toBe("幫我看一下這個錯誤");
    const heard = readJournal().filter((entry) => entry.kind === "listen.heard");
    expect(heard).toHaveLength(1);
    expect(heard[0]).toMatchObject({ outcome: "microphone", timing: { t_intent: String(1000n * MS) } });
    // The decision is timed from the key release, not from when `say` starts.
    expect(probe.said[0]?.intentNs).toBe(1000n * MS);
    expect(JSON.stringify(heard)).not.toContain("幫我看一下這個錯誤");
  });

  test("the window and card are taken before the transcriber starts, and that release is what is decided on", async () => {
    await record(0n);
    const { probe, deps } = probeDeps({ ok: true, text: "全螢幕" }, 1000n);
    await finishListening({ ...STOP, target: PINNED_ID }, deps);
    expect(probe.events).toEqual([`release:${PINNED_ID}`, expect.stringMatching(/^transcribe:/), "say"]);
    expect(probe.said).toHaveLength(1);
    expect(probe.said[0]).toMatchObject({ text: "全螢幕", origin: "microphone", dryRun: true });
    expect(probe.said[0]?.release).toBe(RELEASE);
  });

  test("the window pinned at release is the decision's target, though another is active when the transcript arrives", async () => {
    fake.setReply("activewindow", JSON.stringify(handed));
    process.env["TANDEM_CONTEXT_FILE"] = cardFixture;
    await record(0n);
    const decided: SayResult[] = [];
    const deps: ListenDeps = {
      clock: clockAt(1000n * MS),
      release,
      transcribe: async () => {
        fake.setReply("activewindow", JSON.stringify(clientB));
        return { ok: true, text: "全螢幕" };
      },
      say: async (asked) => {
        const said = await say(asked);
        decided.push(said);
        return said;
      },
    };
    const result = await finishListening(STOP, deps);
    expect(result.code).toBe(EXIT.OK);
    expect(decided[0]?.report).toMatchObject({ kind: "instant", run: "window_verb", verb: "fullscreen", target: PINNED_ID, confirm: false });
    expect(result.report).toMatchObject({ decision: { target: PINNED_ID } });
  });

  test("a stale target exits 5 and discards the recording", async () => {
    const started = await record(0n);
    const { probe, deps } = probeDeps({ ok: true, text: "x" }, 1000n, "stale");
    expect(await finishListening({ ...STOP, target: "999" }, deps)).toEqual({ code: EXIT.STALE_TARGET, report: { ok: false, error: "stale_target", code: EXIT.STALE_TARGET } });
    expect(probe.events).toEqual(["release:999"]);
    await started.finished;
    expect(leftovers()).toEqual([]);
  });

  test("--wav transcribes that file as file input, never deletes it, and discards the recording", async () => {
    const started = await record(0n);
    const fixture = join(base, "fixture.wav");
    const { probe, deps } = probeDeps({ ok: true, text: "全螢幕" }, 50n);
    const result = await finishListening({ ...STOP, wav: fixture }, deps);
    expect(result.report).toMatchObject({ outcome: "heard", origin: "file" });
    expect(probe.events).toEqual(["release:", `transcribe:${fixture}`, "say"]);
    expect(probe.said[0]?.origin).toBe("file");
    expect(readFileSync(fixture, "utf8")).toBe("RIFF-fixture");
    await started.finished;
    expect(leftovers()).toEqual([]);
  });

  test("stop while idle exits 0 and changes nothing", async () => {
    const { probe, deps } = probeDeps({ ok: true, text: "x" }, 1000n);
    expect(await finishListening(STOP, deps)).toEqual({ code: EXIT.OK, report: { ok: true, outcome: "idle" } });
    expect(probe.events).toEqual([]);
    const ran = await tandem(["listen", "stop", "--json"]);
    expect(ran.code).toBe(EXIT.OK);
    expect(JSON.parse(ran.stdout)).toEqual({ ok: true, outcome: "idle" });
    expect(existsSync(stateFile())).toBe(false);
    expect(calls()).toEqual([]);
  });

  test("a recording whose start process is gone is discarded, not transcribed", async () => {
    const dead = Bun.spawn(["true"]);
    await dead.exited;
    const id = "00000000-0000-4000-8000-000000000002";
    const wav = join(runtime, `utt-${id}.wav`);
    mkdirSync(runtime, { recursive: true });
    writeFileSync(wav, "RIFF-orphan");
    writeFileSync(pidFile(), JSON.stringify({ v: 1, id, pid: dead.pid, pid_ticks: "1", owner_pid: dead.pid, owner_ticks: "1", wav, t_start_mono_ns: "0" }));
    const { probe, deps } = probeDeps({ ok: true, text: "x" }, 1000n);
    expect((await finishListening(STOP, deps)).report).toEqual({ ok: true, outcome: "discarded", origin: "microphone" });
    expect(probe.events).toEqual(["release:"]);
    expect(leftovers()).toEqual([]);
  });

  test("a pid file that is not a recording is removed and read as idle", async () => {
    mkdirSync(runtime, { recursive: true });
    writeFileSync(pidFile(), "not json");
    const { probe, deps } = probeDeps({ ok: true, text: "x" }, 1000n);
    expect((await finishListening(STOP, deps)).report).toEqual({ ok: true, outcome: "idle" });
    expect(probe.events).toEqual([]);
    expect(leftovers()).toEqual([]);
  });

  test("with the stop latch set, stop cancels the recording, shows 已停止 and exits 6", async () => {
    const started = await record(0n);
    writeFileSync(join(runtime, "ctl"), "1 1\n");
    const { probe, deps } = probeDeps({ ok: true, text: "x" }, 1000n);
    expect(await finishListening(STOP, deps)).toEqual({ code: EXIT.STOPPED, report: { ok: false, error: "stopped", code: EXIT.STOPPED } });
    expect(probe.events).toEqual([]);
    await started.finished;
    expect(leftovers()).toEqual([]);
    expect(readState()).toMatchObject({ phase: "idle", caption: { text: "已停止" } });
  });
});

describe("stop effect", () => {
  test("the stop effect cancels a recording: recorder gone, pid file and WAV removed", async () => {
    const started = await record(0n);
    expect(await stopEffect()).toEqual({ acted_on: started.recording.id });
    expect(existsSync(started.recording.wav)).toBe(false);
    await started.finished;
    expect(startTicks(started.recording.pid)).toBeNull();
    expect(leftovers()).toEqual([]);
    expect(readState().phase).toBe("idle");
  });

  test("with nothing recording the effect does nothing", async () => {
    expect(await stopEffect()).toBeUndefined();
    expect(leftovers()).toEqual([]);
  });

  test("tandem stop during a recording ends it and removes the file", async () => {
    const started = await record(0n);
    const ran = await tandem(["stop", "--json"]);
    expect(ran.code).toBe(EXIT.OK);
    const effects = (JSON.parse(ran.stdout) as { effects: { name: string; acted_on?: string }[] }).effects;
    expect(effects.find((effect) => effect.name === "listen")).toMatchObject({ ok: true, acted_on: started.recording.id });
    await started.finished;
    expect(startTicks(started.recording.pid)).toBeNull();
    expect(leftovers()).toEqual([]);
  });
});

describe("transcriber", () => {
  test("the backend is run with the measured args and `transcribe FILE`, never --insert or --help", async () => {
    const file = join(base, "fixture.wav");
    expect(await transcribe(file)).toEqual({ ok: true, text: "把音量調小一點" });
    const { args } = loadConfig().stt;
    expect(args.slice(0, 2)).toEqual(["-c", "/dev/null"]);
    expect(calls("voxtype").map((call) => call.argv)).toEqual([[...args, "transcribe", file]]);
    expect(calls("voxtype").flatMap((call) => call.argv).filter((arg) => arg === "--insert" || arg === "--help")).toEqual([]);
  });

  test("a backend that fails or is missing is reported as unavailable", async () => {
    script([{ match: ["voxtype"], stderr: "Error: No such file or directory (os error 2)\n", exit: 1 }]);
    expect(await transcribe(join(base, "missing.wav"))).toEqual({ ok: false, detail: "voxtype transcribe exited 1: Error: No such file or directory (os error 2)" });
    process.env["PATH"] = join(base, "no-such-dir");
    expect(await transcribe(join(base, "fixture.wav"))).toEqual({ ok: false, detail: "voxtype is not on PATH" });
  });

  test("the transcript follows the progress lines; silence reads as empty", () => {
    const text = { shape: "text", text_field: null } as const;
    const progress = 'Loading audio file: "a.wav"\nAudio format: 16000 Hz, 1 channel(s), Int\nProcessing 16000 samples (1.00s)...\n';
    expect(parseTranscript(`${progress}\n把音量調小一點\n`, text)).toBe("把音量調小一點");
    expect(parseTranscript(`${progress}\n\n`, text)).toBe("");
    expect(parseTranscript("just the words\n", text)).toBe("just the words");
    expect(parseTranscript('{"text":" hi ","session_id":1}', { shape: "json", text_field: "text" })).toBe("hi");
    expect(parseTranscript("not json", { shape: "json", text_field: "text" })).toBe("");
  });
});

describe("listen through the CLI", () => {
  test("malformed arguments exit 2 and change nothing", async () => {
    const bad = [
      ["listen"],
      ["listen", "bogus"],
      ["listen", "start", "--target", PINNED_ID],
      ["listen", "stop", "--target"],
      ["listen", "stop", "--wav", "--json"],
      ["listen", "stop", "--print-context"],
      ["listen", "stop", "--bogus"],
      ["listen", "cancel", "--dry-run"],
    ];
    for (const args of bad) {
      const ran = await tandem(args);
      expect(ran.code).toBe(EXIT.USAGE);
      if (args.includes("--json")) expect(JSON.parse(ran.stdout)).toMatchObject({ ok: false, code: EXIT.USAGE });
      else expect(ran.stdout).toBe("");
    }
    expect(calls()).toEqual([]);
    expect(existsSync(runtime)).toBe(false);
  });

  test("stop prints the snapshot line, the transcript and the decision on the window pinned at release", async () => {
    fake.setReply("activewindow", JSON.stringify(handed));
    script(heardBy("全螢幕"));
    const started = await record(0n);
    const ran = await tandem(["listen", "stop", "--dry-run", "--json"]);
    expect(ran.code).toBe(EXIT.OK);
    expect(ran.stderr.split("\n")).toContain('{"snapshot":"taken"}');
    expect(JSON.parse(ran.stdout)).toMatchObject({
      ok: true,
      outcome: "heard",
      origin: "microphone",
      transcript: "全螢幕",
      decision: { ok: true, dry_run: true, kind: "instant", run: "window_verb", target: PINNED_ID, confirm: false },
    });
    expect(readState().caption.text).toBe("全螢幕");
    await started.finished;
    expect(startTicks(started.recording.pid)).toBeNull();
    expect(leftovers()).toEqual([]);
    expect(fake.dispatches).toEqual([]);
  });

  test("a file is file input: a verb on a window not handed over waits for approval, from the microphone it does not", async () => {
    fake.setClients([mine, clientB]);
    fake.setReply("activewindow", JSON.stringify(mine));
    script(heardBy("全螢幕"));
    const fixture = join(base, "fixture.wav");
    const asFile = await tandem(["listen", "stop", "--wav", fixture, "--target", PINNED_ID, "--dry-run", "--json"]);
    expect(JSON.parse(asFile.stdout)).toMatchObject({ origin: "file", decision: { target: PINNED_ID, confirm: true } });
    expect(existsSync(fixture)).toBe(true);
    await record(0n);
    const spoken = await tandem(["listen", "stop", "--target", PINNED_ID, "--dry-run", "--json"]);
    expect(JSON.parse(spoken.stdout)).toMatchObject({ origin: "microphone", decision: { target: PINNED_ID, confirm: false } });
  });

  test("with no speech-to-text, a start then stop exits 7 with 語音辨識無法使用 and leaves no WAV", async () => {
    process.env["PATH"] = NO_STT_PATH;
    delete process.env["TANDEM_SHIM_SCRIPT"];
    const started = await beginRecording(clockAt(0n));
    if (started.kind !== "started") throw new Error("expected a recording");
    begun.push(started);
    const ran = await tandem(["listen", "stop", "--json"], { PATH: NO_STT_PATH, TANDEM_SHIM_SCRIPT: undefined });
    expect(ran.code).toBe(EXIT.UNSUPPORTED);
    expect(JSON.parse(ran.stdout)).toMatchObject({ ok: false, error: "stt_unavailable", code: EXIT.UNSUPPORTED });
    expect(readState().caption).toMatchObject({ text: "語音辨識無法使用", done: true });
    await started.finished;
    expect(leftovers()).toEqual([]);
    expect(calls("voxtype")).toHaveLength(1);
  });

  test("toggle starts when idle and stops when listening; a second start meanwhile is a no-op", async () => {
    script(heardBy("把音量調小一點"));
    const first = spawnTandem(["listen", "toggle", "--json"]);
    const recording = await recordingOf();
    await awaitPath(recording.wav);
    await awaitIn(base, () => calls("pw-record").length === 1);
    const again = await tandem(["listen", "start", "--json"]);
    expect(again.code).toBe(EXIT.OK);
    expect(JSON.parse(again.stdout)).toEqual({ ok: true, outcome: "already_listening" });
    const second = await tandem(["listen", "toggle", "--wav", join(base, "fixture.wav"), "--dry-run", "--json"]);
    expect(second.code).toBe(EXIT.OK);
    expect(JSON.parse(second.stdout)).toMatchObject({ outcome: "heard", origin: "file", transcript: "把音量調小一點" });
    expect(await first.exited).toBe(EXIT.OK);
    expect(JSON.parse(await new Response(first.stdout).text())).toMatchObject({ ok: true, outcome: "recorded", id: recording.id });
    expect(startTicks(recording.pid)).toBeNull();
    expect(leftovers()).toEqual([]);
    expect(calls("pw-record")).toHaveLength(1);
  });

  test("cancel discards the recording", async () => {
    const started = await record(0n);
    const ran = await tandem(["listen", "cancel", "--json"]);
    expect(JSON.parse(ran.stdout)).toEqual({ ok: true, outcome: "cancelled", id: started.recording.id });
    await started.finished;
    expect(leftovers()).toEqual([]);
    expect(calls("voxtype")).toEqual([]);
  });
});
