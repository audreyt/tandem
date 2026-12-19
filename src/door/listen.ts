import { existsSync, readFileSync, renameSync, rmSync, watch, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ConfigError, loadConfig, loadDecisionFile } from "../core/config.ts";
import { EXIT } from "../core/exit.ts";
import { appendJournal, digest } from "../core/journal.ts";
import { readLatch } from "../core/latch.ts";
import { BusyError, acquireLock } from "../core/lock.ts";
import type { Lock } from "../core/lock.ts";
import { ensureRuntimeDir, runtimeDir } from "../core/paths.ts";
import type { Origin } from "../core/policy.ts";
import { StateError, startTicks, updateState } from "../core/state.ts";
import type { TandemState } from "../core/state.ts";
import { monotonicNs } from "../core/timing.ts";
import type { MonotonicClock } from "../core/timing.ts";
import { STOP_BOUND_MS } from "../stop/effects/seat.ts";
import { release, say } from "./execute.ts";
import type { Release, SayReport, SayRequest, SayResult } from "./execute.ts";

// Push-to-talk. `tandem listen start` records the microphone into
// <runtime>/utt-<id>.wav under `timeout <listen.max_seconds>`, so a lost key
// release can never leave the microphone open, and stays alive while the
// recorder runs: it holds the `listen` lock (a second start is a no-op) and
// cleans up if it is killed. <runtime>/listen.pid names the recording.
//
// Whoever ends a recording first claims it by renaming listen.pid to
// listen-<id>.claim: `listen stop`, `listen cancel`, the stop effect, or the
// start process itself when the recorder ended on its own. rename(2) lets
// exactly one of them win. When the recorder exits, the start process
// removes the claim file; that removal is how a claimer learns the WAV is
// complete.

export const MIN_RECORDING_MS = 300;
const STOPPED_CAPTION = "已停止";
const NOT_HEARD_CAPTION = "沒聽清楚";
const STT_UNAVAILABLE_CAPTION = "語音辨識無法使用";
const CAPTION_MAX = 200;
const LOCK_KEY = "listen";
const SAMPLE_FORMAT = ["--rate", "16000", "--channels", "1", "--format", "s16"] as const;
const NS_PER_MS = 1_000_000n;

/** The contents of <runtime>/listen.pid. `pid` is the `timeout` process
 * around the recorder; `owner_pid` the `tandem listen start` process. Each
 * pid travels with its start time, so a reused pid is never signalled. */
export interface Recording {
  readonly v: 1;
  readonly id: string;
  readonly pid: number;
  readonly pid_ticks: string;
  readonly owner_pid: number;
  readonly owner_ticks: string;
  readonly wav: string;
  readonly t_start_mono_ns: string;
}

export function pidFile(): string {
  return join(runtimeDir(), "listen.pid");
}

function claimFile(id: string): string {
  return join(runtimeDir(), `listen-${id}.claim`);
}

function isErrno(e: unknown, code: string): boolean {
  return e instanceof Error && (e as NodeJS.ErrnoException).code === code;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const ID = /^[0-9a-f-]{36}$/;
const DIGITS = /^\d+$/;

function parseRecording(text: string): Recording | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (e) {
    if (e instanceof SyntaxError) return null;
    throw e;
  }
  if (!isRecord(value) || value["v"] !== 1) return null;
  const { id, pid, pid_ticks, owner_pid, owner_ticks, wav, t_start_mono_ns } = value;
  const ok =
    typeof id === "string" && ID.test(id) &&
    Number.isSafeInteger(pid) && Number.isSafeInteger(owner_pid) &&
    typeof pid_ticks === "string" && typeof owner_ticks === "string" &&
    typeof t_start_mono_ns === "string" && DIGITS.test(t_start_mono_ns) &&
    wav === join(runtimeDir(), `utt-${id}.wav`);
  return ok ? (value as unknown as Recording) : null;
}

/** The recording a file names; null when it is missing. A file that is not
 * a recording is removed: nothing can be stopped through it. */
function readRecording(path: string): Recording | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if (isErrno(e, "ENOENT")) return null;
    throw e;
  }
  const recording = parseRecording(text);
  if (recording === null) rmSync(path, { force: true });
  return recording;
}

function alive(pid: number, ticks: string): boolean {
  return startTicks(pid) === ticks;
}

function signal(recording: Recording, sig: NodeJS.Signals): void {
  if (!alive(recording.pid, recording.pid_ticks)) return;
  try {
    process.kill(recording.pid, sig);
  } catch (e) {
    if (!isErrno(e, "ESRCH")) throw e;
  }
}

/** `timeout` leads its own process group. Once it has exited, whatever is
 * left in that group (a recorder orphaned when `timeout` was killed
 * outright) is stopped, so the microphone never stays open. */
function reapGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGTERM");
  } catch (e) {
    if (!isErrno(e, "ESRCH")) throw e;
  }
}

/** Takes the current recording for the caller, or null when there is none
 * (or `id` is given and the current one is another). */
function claim(id?: string): Recording | null {
  const named = readRecording(pidFile());
  if (named === null || (id !== undefined && named.id !== id)) return null;
  try {
    renameSync(pidFile(), claimFile(named.id));
  } catch (e) {
    if (isErrno(e, "ENOENT")) return null;
    throw e;
  }
  // listen.pid may have been replaced between the read and the rename; the
  // claim file then holds that newer recording and is renamed to match it.
  // A claim file already gone was removed by a start process whose recorder
  // has just exited: the recording renamed is the one read.
  const held = readRecording(claimFile(named.id)) ?? named;
  if (held.id !== named.id) renameSync(claimFile(named.id), claimFile(held.id));
  return held;
}

/** Resolves true once `path` is gone, false when `boundMs` passes first. */
function awaitRemoved(path: string, boundMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const watcher = watch(dirname(path));
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const settle = (gone: boolean): void => {
      if (settled) return;
      settled = true;
      watcher.close();
      clearTimeout(timer);
      resolve(gone);
    };
    watcher.on("change", () => {
      if (!existsSync(path)) settle(true);
    });
    watcher.on("error", () => settle(!existsSync(path)));
    timer = setTimeout(() => settle(!existsSync(path)), boundMs);
    if (!existsSync(path)) settle(true);
  });
}

/** Updates the state file. What listen reports does not depend on it, so a
 * failure to write it is only a diagnostic. */
async function setState(fn: (state: TandemState) => TandemState): Promise<void> {
  try {
    await updateState(fn);
  } catch (e) {
    if (!(e instanceof StateError)) throw e;
    console.error(`listen: the state file was not updated: ${e.message}`);
  }
}

function show(text: string, done: boolean, phase?: TandemState["phase"]): Promise<void> {
  return setState((state) => ({
    ...state,
    ...(phase === undefined ? {} : { phase }),
    caption: { text: [...text].slice(0, CAPTION_MAX).join(""), ts: new Date().toISOString(), done },
  }));
}

/** Moves to `phase`, but only from one of `from`: another command may have
 * moved on meanwhile, and its phase is not ours to overwrite. */
function enterPhase(phase: TandemState["phase"], from: readonly TandemState["phase"][]): Promise<void> {
  return setState((state) => (from.includes(state.phase) ? { ...state, phase } : state));
}

const toIdle = (): Promise<void> => enterPhase("idle", ["listening", "transcribing", "routing"]);

/** Ends a claimed recording without using it: the recorder is stopped, the
 * WAV deleted and the claim removed. Waits at most `boundMs` for the
 * recorder to be gone. */
async function discard(recording: Recording, boundMs: number): Promise<void> {
  signal(recording, "SIGTERM");
  rmSync(recording.wav, { force: true });
  if (alive(recording.owner_pid, recording.owner_ticks)) await awaitRemoved(claimFile(recording.id), boundMs);
  rmSync(claimFile(recording.id), { force: true });
  rmSync(recording.wav, { force: true });
}

/** `listen cancel` and the stop effect: ends any recording and discards it.
 * Returns the id of the recording it ended. */
export async function cancelRecording(boundMs: number = STOP_BOUND_MS): Promise<string | undefined> {
  const recording = claim();
  if (recording === null) return undefined;
  await discard(recording, boundMs);
  await enterPhase("idle", ["listening"]);
  return recording.id;
}

/** A pid file whose start process is gone (it was killed outright): its
 * recorder is stopped and its WAV deleted. Called under the listen lock. */
function clearStale(): void {
  const stale = claim();
  if (stale === null) return;
  signal(stale, "SIGTERM");
  rmSync(stale.wav, { force: true });
  rmSync(claimFile(stale.id), { force: true });
}

function spawnRecorder(maxSeconds: number, wav: string): Bun.Subprocess<"ignore", "ignore", "inherit"> {
  return Bun.spawn(["timeout", String(maxSeconds), "pw-record", ...SAMPLE_FORMAT, wav], {
    env: { ...process.env },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "inherit",
  });
}

function writeAtomic(path: string, text: string): void {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, text, { mode: 0o600 });
  renameSync(temp, path);
}

export type Begun =
  | { readonly kind: "stopped" }
  | { readonly kind: "already" }
  | {
      readonly kind: "started";
      readonly recording: Recording;
      /** The recorder's exit status, once it has exited and the recording
       * is settled. */
      readonly finished: Promise<number>;
      /** While the recorder still runs, stops it and deletes the WAV at
       * once (for a signal trap or an exit hook). A recorder that has ended
       * left its WAV to whoever claimed it. */
      kill(): void;
    };

/** `tandem listen start`. */
export async function beginRecording(clock: MonotonicClock = monotonicNs): Promise<Begun> {
  if (readLatch().stopped) {
    await show(STOPPED_CAPTION, true);
    return { kind: "stopped" };
  }
  const max = loadConfig().listen.max_seconds;
  if (!(max > 0)) {
    throw new ConfigError("listen.max_seconds must be above 0: it is the cap that closes the microphone", { key: "listen.max_seconds" });
  }
  let lock: Lock;
  try {
    lock = acquireLock(LOCK_KEY, "listen");
  } catch (e) {
    if (e instanceof BusyError) return { kind: "already" };
    throw e;
  }
  try {
    clearStale();
    const runtime = ensureRuntimeDir();
    const id = crypto.randomUUID();
    const wav = join(runtime, `utt-${id}.wav`);
    await enterPhase("listening", ["idle", "listening", "transcribing", "routing"]);
    let proc: Bun.Subprocess<"ignore", "ignore", "inherit">;
    try {
      proc = spawnRecorder(max, wav);
    } catch (e) {
      await enterPhase("idle", ["listening"]);
      throw e;
    }
    const recording: Recording = {
      v: 1,
      id,
      pid: proc.pid,
      pid_ticks: startTicks(proc.pid) ?? "",
      owner_pid: process.pid,
      owner_ticks: startTicks(process.pid) ?? "",
      wav,
      t_start_mono_ns: clock().toString(),
    };
    writeAtomic(pidFile(), `${JSON.stringify(recording)}\n`);
    const finished = proc.exited.then(async (status) => {
      reapGroup(proc.pid);
      // Nobody claimed it: the recorder ended on its own (the cap, or it
      // failed). The recording is not used.
      if (claim(id) !== null) {
        rmSync(wav, { force: true });
        await enterPhase("idle", ["listening"]);
      }
      rmSync(claimFile(id), { force: true });
      return status;
    }).finally(() => lock.release());
    const kill = (): void => {
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      proc.kill("SIGTERM");
      rmSync(wav, { force: true });
    };
    return { kind: "started", recording, finished, kill };
  } catch (e) {
    lock.release();
    throw e;
  }
}

export type Transcript = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly detail: string };

interface Shape {
  readonly shape: "text" | "json";
  readonly text_field: string | null;
}

/** How the backend's answer is read, as the speech-to-text spike recorded
 * it; plain text when nothing was recorded for this backend. */
function recordedShape(backend: string): Shape {
  const measured = loadDecisionFile("stt");
  const entry = isRecord(measured) ? measured[backend] : undefined;
  const fields = isRecord(entry) ? entry : {};
  const field = fields["text_field"];
  return { shape: fields["shape"] === "json" ? "json" : "text", text_field: typeof field === "string" ? field : null };
}

/** The transcript in a backend's output. Plain text may open with progress
 * lines and a blank line (voxtype prints three); the transcript is what
 * follows the first blank line, so silence reads as empty rather than as
 * the progress lines. */
export function parseTranscript(stdout: string, shape: Shape): string {
  if (shape.shape === "json" && shape.text_field !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch (e) {
      if (e instanceof SyntaxError) return "";
      throw e;
    }
    const value = isRecord(parsed) ? parsed[shape.text_field] : undefined;
    return typeof value === "string" ? value.trim() : "";
  }
  const blank = /\n[ \t]*\n/.exec(stdout);
  return (blank === null ? stdout : stdout.slice(blank.index + blank[0].length)).trim();
}

/** Runs the configured backend on `file`: `<backend> <stt.args> transcribe
 * FILE`, never `--insert` and never `--help`. Nothing is pasted, and no
 * dictation setting is read or changed (the measured args start with
 * `-c /dev/null`). */
export async function transcribe(file: string): Promise<Transcript> {
  const { backend, args } = loadConfig().stt;
  if (backend === "") return { ok: false, detail: "no speech-to-text backend is configured" };
  const env = { ...process.env };
  if (Bun.which(backend, { PATH: env["PATH"] ?? "" }) === null) return { ok: false, detail: `${backend} is not on PATH` };
  const proc = Bun.spawn([backend, ...args, "transcribe", file], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, status] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (status !== 0) {
    const last = stderr.trim().split("\n").at(-1) ?? "";
    return { ok: false, detail: `${backend} transcribe exited ${status}${last === "" ? "" : `: ${last}`}` };
  }
  return { ok: true, text: parseTranscript(stdout, recordedShape(backend)) };
}

export interface ListenDeps {
  readonly clock: MonotonicClock;
  /** Pins the window and takes its context card. */
  readonly release: (target: string | undefined) => Promise<Release | "stale">;
  readonly transcribe: (file: string) => Promise<Transcript>;
  readonly say: (asked: SayRequest) => Promise<SayResult>;
}

export const realDeps: ListenDeps = { clock: monotonicNs, release, transcribe, say };

export interface StopRequest {
  readonly target?: string;
  /** Transcribe this file instead of the recording; it is never deleted. */
  readonly wav?: string;
  readonly dryRun: boolean;
  readonly printContext: boolean;
}

export type ListenReport =
  | { readonly ok: false; readonly error: string; readonly code: number; readonly detail?: string }
  | {
      readonly ok: boolean;
      readonly outcome: "idle" | "discarded" | "not_heard" | "heard";
      readonly origin?: Origin;
      readonly transcript?: string;
      readonly decision?: SayReport;
      readonly t_intent_mono_ns?: string;
    };

export interface ListenResult {
  readonly code: number;
  readonly report: ListenReport;
}

function failure(error: string, code: number, detail?: string): ListenResult {
  return { code, report: { ok: false, error, code, ...(detail === undefined ? {} : { detail }) } };
}

interface Ended {
  readonly t_intent: bigint;
  readonly ms: number;
}

/** Stops a claimed recording and waits until its WAV is complete. Null when
 * the recording is lost: its start process is gone, or the recorder outlived
 * its cap. */
async function endRecording(recording: Recording, clock: MonotonicClock, capMs: number): Promise<Ended | null> {
  if (!alive(recording.owner_pid, recording.owner_ticks)) {
    await discard(recording, 0);
    return null;
  }
  signal(recording, "SIGINT");
  const t_intent = clock();
  // The recorder cannot outlive its cap; past that and the stop budget it is stuck.
  if (!(await awaitRemoved(claimFile(recording.id), capMs + STOP_BOUND_MS))) {
    await discard(recording, 0);
    return null;
  }
  return { t_intent, ms: Number((t_intent - BigInt(recording.t_start_mono_ns)) / NS_PER_MS) };
}

/** `tandem listen stop`. The window is pinned and its card taken before
 * anything slow, so what the owner was looking at when she let go of the key
 * is what gets sent, whatever she does while the audio is transcribed. */
export async function finishListening(asked: StopRequest, deps: ListenDeps = realDeps): Promise<ListenResult> {
  const latch = readLatch();
  if (latch.stopped) {
    await cancelRecording();
    await show(STOPPED_CAPTION, true, "idle");
    return failure("stopped", EXIT.STOPPED);
  }
  const recording = claim();
  if (recording === null && asked.wav === undefined) return { code: EXIT.OK, report: { ok: true, outcome: "idle" } };
  const capMs = loadConfig().listen.max_seconds * 1000;

  let released: Release | "stale";
  try {
    released = await deps.release(asked.target);
  } catch (e) {
    if (recording !== null) await discard(recording, capMs + STOP_BOUND_MS);
    await toIdle();
    throw e;
  }
  process.stderr.write(`${JSON.stringify({ snapshot: "taken" })}\n`);
  if (released === "stale") {
    if (recording !== null) await discard(recording, capMs + STOP_BOUND_MS);
    await toIdle();
    return failure("stale_target", EXIT.STALE_TARGET);
  }

  const ended = recording === null ? null : await endRecording(recording, deps.clock, capMs);
  const origin: Origin = asked.wav === undefined ? "microphone" : "file";
  if (asked.wav === undefined && (ended === null || ended.ms < MIN_RECORDING_MS)) {
    // An accidental tap, or a recording that was lost: dropped silently.
    if (recording !== null) rmSync(recording.wav, { force: true });
    await toIdle();
    return { code: EXIT.OK, report: { ok: true, outcome: "discarded", origin } };
  }
  const t_intent = ended?.t_intent ?? deps.clock();

  await enterPhase("transcribing", ["idle", "listening", "routing"]);
  const input = asked.wav ?? recording?.wav ?? "";
  let heard: Transcript;
  try {
    heard = await deps.transcribe(input);
  } finally {
    if (recording !== null) rmSync(recording.wav, { force: true });
  }
  if (!heard.ok) {
    console.error(`listen: ${heard.detail}`);
    await show(STT_UNAVAILABLE_CAPTION, true, "idle");
    return failure("stt_unavailable", EXIT.UNSUPPORTED, heard.detail);
  }
  if (heard.text === "") {
    await show(NOT_HEARD_CAPTION, true, "idle");
    return { code: EXIT.OK, report: { ok: true, outcome: "not_heard", origin, transcript: "" } };
  }

  // What was heard is shown before anything is decided.
  await show(heard.text, false, "routing");
  appendJournal({
    kind: "listen.heard",
    ctl_epoch: latch.epoch,
    tool: "listen",
    payload_sha256: digest(heard.text).sha256,
    outcome: origin,
    timing: { t_intent: t_intent.toString() },
  });
  const said = await deps.say({ text: heard.text, origin, dryRun: asked.dryRun, printContext: asked.printContext, release: released });
  await enterPhase("idle", ["routing"]);
  return {
    code: said.code,
    report: {
      ok: said.code === EXIT.OK,
      outcome: "heard",
      origin,
      transcript: heard.text,
      decision: said.report,
      t_intent_mono_ns: t_intent.toString(),
    },
  };
}

/** True while a recording is running: listen.pid names a live start process. */
export function listening(): boolean {
  let text: string;
  try {
    text = readFileSync(pidFile(), "utf8");
  } catch (e) {
    if (isErrno(e, "ENOENT")) return false;
    throw e;
  }
  const recording = parseRecording(text);
  return recording !== null && alive(recording.owner_pid, recording.owner_ticks);
}
