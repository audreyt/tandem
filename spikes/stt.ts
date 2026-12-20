// allow: SIZE_OK — plan todo 7 names this single spike file as the only deliverable code file
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EXIT } from "../src/core/exit.ts";

const BACKENDS = ["superwhisper", "voxtype"] as const;
type Backend = (typeof BACKENDS)[number];
type Lang = "en" | "zh";
type Shape = "json" | "text";
type Verdict = "PASS" | "BLOCKED";
type Clip =
  | { readonly kind: "hash"; readonly sha256: string }
  | { readonly kind: "empty" }
  | { readonly kind: "unreadable" };
type ClipState = "equals_transcript" | "differs" | "empty" | "unreadable";

type Run = {
  readonly status: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly ms: number;
};
type Parsed = {
  readonly shape: Shape;
  readonly textField: string | null;
  readonly text: string;
  readonly jsonKeys: readonly string[];
  /** The `session_id` of a JSON answer, as text; `null` when there is none. */
  readonly session: string | null;
};
type Row = {
  readonly timestamp: string | null;
  readonly createdSec: number | null;
  readonly text: string;
  readonly texts: readonly string[];
  readonly settled: boolean;
  /** `undefined` when the row has no delivery field at all. */
  readonly delivery: unknown;
  readonly audioPath: boolean;
  readonly audioFile: boolean;
  readonly fromFile: boolean;
  readonly durationMs: number | null;
};
type Rows = { readonly rows: readonly Row[] | null; readonly detail: string };
type QueuedResult = { readonly row: Row | null; readonly ms: number; readonly detail: string };
type Sample = {
  readonly lang: Lang;
  readonly name: string;
  readonly path: string;
  readonly ms: number;
};
type Probe = {
  readonly backend: Backend;
  /** The voxtype model a probe ran with; `null` for superwhisper. */
  readonly model: string | null;
  readonly sample: Sample;
  readonly run: Run;
  readonly parsed: Parsed;
  /** Judged on the command's own output, as the decision rule is written. */
  readonly ok: boolean;
  /** Set when `transcribe` queued the file instead of printing a transcript. */
  readonly queued: QueuedResult | null;
  readonly clipboard: ClipState;
};
type BackendProbes = { readonly en: Probe; readonly zh: Probe };
type VoxtypeModel = { readonly model: string; readonly args: readonly string[] };
type VoxtypeTry = {
  readonly choice: VoxtypeModel;
  readonly probes: BackendProbes;
  readonly blockers: readonly string[];
};
type FileHash = { readonly name: string; readonly sha256: string };
type Audio = {
  readonly note: string;
  readonly hashes: readonly FileHash[];
  readonly en: Sample;
  readonly zh: Sample;
};
type TextMatches = {
  readonly state: "skipped" | "failed" | "read";
  readonly detail: string;
  readonly count: number;
  readonly matches: readonly Row[];
};
type Mic = {
  readonly endedBy: string;
  readonly status: number | null;
  readonly signal: string | null;
  readonly stderr: string;
  readonly written: boolean;
  readonly ffprobeStatus: number | null;
  readonly seconds: number | null;
  readonly ok: boolean;
};
type MeasuredOn = {
  readonly date: string;
  readonly hyprland: string | null;
  readonly omarchy: string | null;
  readonly sway: string | null;
  readonly rex: string | null;
  readonly voxtype: string | null;
};
type Decision = {
  readonly backend: Backend | null;
  /** Arguments between the chosen backend and `transcribe FILE`. */
  readonly args: readonly string[];
  readonly superwhisper: {
    readonly ok_en: boolean;
    readonly ok_zh: boolean;
    readonly shape: Shape;
    readonly text_field: string | null;
    readonly ms: number;
    readonly pasted: boolean;
    readonly history_row: boolean;
    readonly history_keeps_audio: boolean;
    readonly queued: boolean;
    readonly history_ok_en: boolean;
    readonly history_ok_zh: boolean;
    readonly history_ms: number | null;
  };
  readonly voxtype: {
    readonly ok_en: boolean;
    readonly ok_zh: boolean;
    readonly ms: number;
    readonly model: string;
    readonly args: readonly string[];
    readonly tried: readonly {
      readonly model: string;
      readonly ok_en: boolean;
      readonly ok_zh: boolean;
      readonly ms: number;
      readonly pasted: boolean;
    }[];
  };
  readonly record_ok: boolean;
  readonly measured_on: MeasuredOn;
};
type Findings = {
  readonly modeNote: string;
  readonly displayNote: string;
  readonly audio: Audio;
  readonly probes: Record<Backend, BackendProbes>;
  readonly voxtypeTries: readonly VoxtypeTry[];
  readonly voxtypeChoice: VoxtypeTry;
  readonly textMatches: TextMatches;
  readonly mic: Mic;
  readonly micPath: string;
  readonly micDeleted: boolean;
  readonly blockers: Record<Backend, readonly string[]>;
  readonly decision: Decision;
  readonly verdict: Verdict;
};

const SOURCES = [
  {
    lang: "en",
    name: "jfk.wav",
    converted: "jfk16.wav",
    url: "https://raw.githubusercontent.com/ggml-org/whisper.cpp/master/samples/jfk.wav",
  },
  {
    lang: "zh",
    name: "zh.wav",
    converted: "zh16.wav",
    url: "https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/test_wavs/zh.wav",
  },
] as const;
const SHIMMABLE = ["superwhisper", "voxtype", "pw-record"] as const;
// Voxtype models tried in this order; the first that passes English, Taiwanese Mandarin
// and the paste check is voxtype's answer. Each run reads an empty config
// (`-c /dev/null`: voxtype's built-in defaults), so the owner's own Voxtype
// config neither shapes the result nor is read, and each names a model by
// its catalog name (`voxtype info models`), never by a path. Fastest first.
const NO_CONFIG = ["-c", "/dev/null"] as const;
const VOXTYPE_MODELS: readonly VoxtypeModel[] = [
  {
    model: "SenseVoiceSmall-Q8_0.gguf",
    args: [...NO_CONFIG, "--engine", "gguf", "--gguf-model", "SenseVoiceSmall-Q8_0.gguf", "--gguf-architecture", "sensevoice"],
  },
  {
    model: "Qwen3-ASR-0.6B-Q8_0.gguf",
    args: [...NO_CONFIG, "--engine", "gguf", "--gguf-model", "Qwen3-ASR-0.6B-Q8_0.gguf", "--gguf-architecture", "qwen3_asr"],
  },
  {
    model: "small",
    args: [...NO_CONFIG, "--engine", "whisper", "--model", "small", "--initial-prompt", "以下是臺灣華語或英文的句子。"],
  },
];
const TEXT_FIELDS = ["text", "result", "transcript", "transcription"] as const;
const CJK = /[\u4e00-\u9fff]/g;
const SIMPLIFIED_ONLY = /[开时间点]/;
// wl-paste exits non-zero both for an empty clipboard and for no compositor;
// only its own wording for the first case counts as "empty".
const NOTHING_COPIED = /nothing is copied|no selection|no suitable type/i;
const MIN_CJK = 6;
const MIN_RECORD_SECONDS = 0.5;
// The recording length is the behaviour under test: one second of audio.
const RECORD_MS = 1000;
const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGKILL"] as const;
const STOP_GRACE_MS = 3000;
// Superwhisper announces no per-file event and its History rows carry no
// session id, so the row of a queued file is found by reading History again.
const QUEUE_POLL_MS = 250;
const QUEUE_TIMEOUT_MS = 60_000;
const TRANSCRIBE_TIMEOUT_MS = 120_000;
const TOOL_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tmpRoot = join(repoRoot, "spikes", "tmp");
const faultDir = join(tmpRoot, "fault");

function sha256(data: string | Uint8Array | ArrayBuffer): string {
  return new Bun.CryptoHasher("sha256").update(data).digest("hex");
}

function recordGet(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  const got: unknown = Reflect.get(value, key);
  return got;
}

function jsonOrUndefined(text: string): unknown {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch (e) {
    if (e instanceof SyntaxError) return undefined;
    throw e;
  }
}

function lastLine(text: string): string {
  const lines = text.split("\n").map((l) => l.trim());
  const last = lines.filter((l) => l !== "").at(-1) ?? "";
  const shown = last.replaceAll(repoRoot, ".").replaceAll(homedir(), "~");
  return shown.length > 200 ? `${shown.slice(0, 200)}...` : shown;
}

function exitText(status: number | null, signal: string | null): string {
  if (status !== null) return String(status);
  return signal ?? "not run";
}

function signalName(code: string | number | null): string | null {
  return code === null ? null : String(code);
}

async function run(argv: readonly string[], timeoutMs: number): Promise<Run> {
  const bin = argv[0];
  if (bin === undefined || Bun.which(bin) === null) {
    const stderr = `${bin ?? "(empty argv)"}: not found on PATH`;
    return { status: null, signal: null, stdout: "", stderr, ms: 0 };
  }
  const started = performance.now();
  const proc = Bun.spawn([...argv], {
    cwd: repoRoot,
    env: process.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: timeoutMs,
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const ms = Math.round(performance.now() - started);
  return { status: proc.exitCode, signal: signalName(proc.signalCode), stdout, stderr, ms };
}

/** Hash of the clipboard, never its content. */
async function readClipboard(): Promise<Clip> {
  if (Bun.which("wl-paste") === null) return { kind: "unreadable" };
  const proc = Bun.spawn(["wl-paste", "-n"], {
    env: process.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: TOOL_TIMEOUT_MS,
  });
  const [bytes, stderr, status] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (status === 0) return { kind: "hash", sha256: sha256(bytes) };
  return NOTHING_COPIED.test(stderr) ? { kind: "empty" } : { kind: "unreadable" };
}

function clipState(clip: Clip, transcripts: readonly string[]): ClipState {
  switch (clip.kind) {
    case "unreadable":
      return "unreadable";
    case "empty":
      return "empty";
    case "hash": {
      const pastedForms = transcripts
        .filter((t) => t.trim() !== "")
        .flatMap((t) => [t, t.trim(), `${t.trim()}\n`])
        .map(sha256);
      return pastedForms.includes(clip.sha256) ? "equals_transcript" : "differs";
    }
  }
}

/**
 * Children need the compositor's socket: the clipboard is unreadable without it.
 * Every spawn passes `env: process.env`, because Bun's default child environment
 * is the one the process started with and would miss the value set here.
 */
async function ensureWaylandDisplay(): Promise<string> {
  const current = process.env["WAYLAND_DISPLAY"];
  if (current !== undefined && current !== "") return `WAYLAND_DISPLAY=${current}, from the environment`;
  const res = await run(["hyprctl", "instances", "-j"], TOOL_TIMEOUT_MS);
  const instances = res.status === 0 ? jsonOrUndefined(res.stdout) : undefined;
  const socket = Array.isArray(instances) ? recordGet(instances[0], "wl_socket") : undefined;
  if (typeof socket !== "string" || socket === "") {
    return "WAYLAND_DISPLAY is unset and `hyprctl instances -j` names no socket: the clipboard cannot be read";
  }
  process.env["WAYLAND_DISPLAY"] = socket;
  return `WAYLAND_DISPLAY=${socket}, taken from \`hyprctl instances -j\` because the environment had none`;
}

function parseTranscript(stdout: string): Parsed {
  const trimmed = stdout.trim();
  // Plain output may open with progress lines (voxtype prints three, then a
  // blank line); the transcript is the last paragraph.
  const lastParagraph = trimmed.split(/\n\s*\n/).at(-1)?.trim() ?? "";
  const asText: Parsed = { shape: "text", textField: null, text: lastParagraph, jsonKeys: [], session: null };
  if (!trimmed.startsWith("{")) return asText;
  const parsed = jsonOrUndefined(trimmed);
  if (typeof parsed !== "object" || parsed === null) return asText;
  const jsonKeys = Object.keys(parsed);
  const sessionId = recordGet(parsed, "session_id");
  const session = typeof sessionId === "string" || typeof sessionId === "number" ? String(sessionId) : null;
  for (const field of TEXT_FIELDS) {
    const value = recordGet(parsed, field);
    if (typeof value === "string") return { shape: "json", textField: field, text: value, jsonKeys, session };
  }
  return { shape: "json", textField: null, text: "", jsonKeys, session };
}

function cjkCount(text: string): number {
  return text.match(CJK)?.length ?? 0;
}

function passes(lang: Lang, text: string): boolean {
  switch (lang) {
    case "en":
      return text.toLowerCase().includes("country");
    case "zh":
      return cjkCount(text) >= MIN_CJK && !SIMPLIFIED_ONLY.test(text);
  }
}

function toRow(item: unknown): Row {
  const metadata = recordGet(item, "metadata");
  const linux = recordGet(metadata, "linux");
  const texts = [recordGet(metadata, "result"), recordGet(metadata, "rawResult"), recordGet(item, "text")]
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim())
    .filter((v) => v !== "");
  const timestamp = recordGet(item, "timestamp");
  const created = typeof timestamp === "string" ? Number(timestamp) : recordGet(linux, "createdAt");
  const error = recordGet(linux, "error");
  const linuxDelivery = recordGet(linux, "delivery");
  const audioPath = recordGet(item, "audioPath");
  const hasPath = typeof audioPath === "string" && audioPath !== "";
  const duration = recordGet(metadata, "duration");
  return {
    timestamp: typeof timestamp === "string" ? timestamp : null,
    createdSec: typeof created === "number" && Number.isFinite(created) ? created : null,
    text: texts[0] ?? "",
    texts,
    settled: texts.length > 0 || (typeof error === "string" && error !== ""),
    delivery: linuxDelivery !== undefined ? linuxDelivery : recordGet(item, "delivery"),
    audioPath: hasPath,
    audioFile: hasPath && existsSync(audioPath),
    fromFile: recordGet(metadata, "recordingDevice") === "From File",
    durationMs: typeof duration === "number" ? duration : null,
  };
}

async function readRows(): Promise<Rows> {
  const res = await run(["superwhisper", "history", "list", "--limit", "5"], TOOL_TIMEOUT_MS);
  if (res.status !== 0) {
    return { rows: null, detail: `exit ${exitText(res.status, res.signal)}: ${lastLine(res.stderr)}` };
  }
  const parsed = jsonOrUndefined(res.stdout);
  const items: unknown = Array.isArray(parsed) ? parsed : recordGet(parsed, "items");
  if (!Array.isArray(items)) return { rows: null, detail: "output is not JSON with a row array" };
  return { rows: items.map(toRow), detail: "exit 0, JSON" };
}

/**
 * The History row of a file `transcribe` queued: recorded "From File", as long
 * as the sample, created no earlier than the call. The owner's own dictations
 * come from a microphone, so they cannot be taken for it.
 */
async function awaitQueuedRow(sample: Sample, enqueuedSec: number): Promise<QueuedResult> {
  const started = performance.now();
  for (;;) {
    const { rows, detail } = await readRows();
    const ms = Math.round(performance.now() - started);
    if (rows === null) return { row: null, ms, detail };
    const row = rows.find(
      (r) =>
        r.fromFile &&
        r.settled &&
        r.durationMs !== null &&
        Math.abs(r.durationMs - sample.ms) <= 1 &&
        r.createdSec !== null &&
        r.createdSec >= enqueuedSec,
    );
    if (row !== undefined) return { row, ms, detail };
    if (ms >= QUEUE_TIMEOUT_MS) return { row: null, ms, detail: `no row within ${QUEUE_TIMEOUT_MS} ms` };
    await Bun.sleep(QUEUE_POLL_MS);
  }
}

async function probe(backend: Backend, choice: VoxtypeModel | null, sample: Sample): Promise<Probe> {
  const enqueuedSec = Math.floor(Date.now() / 1000);
  const result = await run([backend, ...(choice?.args ?? []), "transcribe", sample.path], TRANSCRIBE_TIMEOUT_MS);
  const parsed = parseTranscript(result.stdout);
  const wasQueued = result.status === 0 && parsed.text === "" && parsed.session !== null;
  const queued = wasQueued ? await awaitQueuedRow(sample, enqueuedSec) : null;
  const clip = await readClipboard();
  return {
    backend,
    model: choice?.model ?? null,
    sample,
    run: result,
    parsed,
    ok: result.status === 0 && passes(sample.lang, parsed.text),
    queued,
    clipboard: clipState(clip, [parsed.text, ...(queued?.row?.texts ?? [])]),
  };
}

async function probeBackend(backend: Backend, choice: VoxtypeModel | null, audio: Audio): Promise<BackendProbes> {
  const en = await probe(backend, choice, audio.en);
  const zh = await probe(backend, choice, audio.zh);
  return { en, zh };
}

async function tryVoxtype(audio: Audio): Promise<{ readonly tries: readonly VoxtypeTry[]; readonly choice: VoxtypeTry }> {
  const tries: VoxtypeTry[] = [];
  for (const choice of VOXTYPE_MODELS) {
    const probes = await probeBackend("voxtype", choice, audio);
    tries.push({ choice, probes, blockers: blockersFor(probes, []) });
  }
  const choice = tries.find((t) => t.blockers.length === 0) ?? tries[0];
  if (choice === undefined) throw new Error("VOXTYPE_MODELS is empty");
  return { tries, choice };
}

async function download(url: string, dest: string): Promise<void> {
  const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`download failed (HTTP ${res.status}): ${url}`);
  writeFileSync(dest, new Uint8Array(await res.arrayBuffer()));
}

async function probeSeconds(path: string): Promise<{ readonly status: number | null; readonly seconds: number | null }> {
  const res = await run(
    ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", path],
    TOOL_TIMEOUT_MS,
  );
  const parsed = res.status === 0 ? Number.parseFloat(res.stdout.trim()) : Number.NaN;
  return { status: res.status, seconds: Number.isFinite(parsed) ? parsed : null };
}

async function sampleAt(dir: string, source: (typeof SOURCES)[number]): Promise<Sample> {
  const path = join(dir, source.converted);
  const { seconds } = await probeSeconds(path);
  if (seconds === null) throw new Error(`ffprobe cannot read the duration of ${source.converted}`);
  return { lang: source.lang, name: source.converted, path, ms: Math.round(seconds * 1000) };
}

async function prepareAudio(isFault: boolean): Promise<Audio> {
  const liveDir = join(tmpRoot, "audio");
  const reuse = isFault && SOURCES.every((s) => existsSync(join(liveDir, s.converted)));
  const dir = isFault && !reuse ? join(faultDir, "audio") : liveDir;
  if (!reuse) {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    for (const source of SOURCES) {
      const raw = join(dir, source.name);
      await download(source.url, raw);
      const converted = await run(
        ["ffmpeg", "-nostdin", "-v", "error", "-i", raw, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", "-y", join(dir, source.converted)],
        TOOL_TIMEOUT_MS,
      );
      if (converted.status !== 0) {
        throw new Error(`ffmpeg failed on ${source.name} (${exitText(converted.status, converted.signal)}): ${lastLine(converted.stderr)}`);
      }
    }
  }
  const hashes: FileHash[] = [];
  for (const name of SOURCES.flatMap((s) => [s.name, s.converted])) {
    const path = join(dir, name);
    if (existsSync(path)) hashes.push({ name, sha256: sha256(readFileSync(path)) });
  }
  const shownDir = dir.replace(`${repoRoot}/`, "");
  return {
    note: reuse
      ? `reused read-only from ${shownDir}/ (downloaded by an earlier live run)`
      : `downloaded as data into the new empty directory ${shownDir}/`,
    hashes,
    en: await sampleAt(dir, SOURCES[0]),
    zh: await sampleAt(dir, SOURCES[1]),
  };
}

/** The plan's attribution: rows whose text equals a transcript `transcribe` printed. */
async function readTextMatches(probes: BackendProbes): Promise<TextMatches> {
  const printed = [probes.en, probes.zh].map((p) => p.parsed.text.trim()).filter((t) => t !== "");
  if (printed.length === 0) {
    return { state: "skipped", detail: "`superwhisper transcribe` printed no transcript to look for", count: 0, matches: [] };
  }
  const { rows, detail } = await readRows();
  if (rows === null) return { state: "failed", detail, count: 0, matches: [] };
  const matches = rows.filter((r) => r.texts.some((t) => printed.includes(t)));
  return { state: "read", detail, count: rows.length, matches };
}

function deliveryText(delivery: unknown): string {
  return delivery === undefined ? "absent" : JSON.stringify(delivery);
}

function deliveredSomewhere(row: Row): boolean {
  return row.delivery !== undefined && row.delivery !== null && row.delivery !== "none";
}

function exitedWithin(proc: { readonly exited: Promise<number> }, ms: number): Promise<boolean> {
  return new Promise((done) => {
    const timer = setTimeout(() => done(false), ms);
    void proc.exited.then(() => {
      clearTimeout(timer);
      done(true);
    });
  });
}

async function recordMic(path: string): Promise<Mic> {
  if (Bun.which("pw-record") === null) {
    return { endedBy: "never started", status: null, signal: null, stderr: "pw-record: not found on PATH", written: false, ffprobeStatus: null, seconds: null, ok: false };
  }
  rmSync(path, { force: true });
  try {
    const proc = Bun.spawn(["pw-record", "--rate", "16000", "--channels", "1", "--format", "s16", path], {
      cwd: repoRoot,
      env: process.env,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    });
    await Bun.sleep(RECORD_MS);
    let endedBy = "its own exit before SIGINT";
    if (proc.exitCode === null && proc.signalCode === null) {
      for (const signal of STOP_SIGNALS) {
        proc.kill(signal);
        endedBy = signal;
        if (await exitedWithin(proc, STOP_GRACE_MS)) break;
      }
    }
    await proc.exited;
    const stderr = await new Response(proc.stderr).text();
    const written = existsSync(path);
    const probed = written ? await probeSeconds(path) : null;
    const seconds = probed?.seconds ?? null;
    return {
      endedBy,
      status: proc.exitCode,
      signal: signalName(proc.signalCode),
      stderr,
      written,
      ffprobeStatus: probed?.status ?? null,
      seconds,
      ok: seconds !== null && seconds >= MIN_RECORD_SECONDS,
    };
  } finally {
    rmSync(path, { force: true });
  }
}

function firstNonEmptyLine(text: string): string | null {
  const line = text.split("\n").map((l) => l.trim()).find((l) => l !== "");
  return line ?? null;
}

function rexVersion(text: string): string | null {
  const version = recordGet(jsonOrUndefined(text), "rex_version");
  return typeof version === "string" && version !== "" ? version : null;
}

async function versionOrNull(argv: readonly string[], extract: (text: string) => string | null): Promise<string | null> {
  const res = await run(argv, TOOL_TIMEOUT_MS);
  return res.status === 0 ? extract(res.stdout) : null;
}

async function measureVersions(): Promise<MeasuredOn> {
  const signature = process.env["HYPRLAND_INSTANCE_SIGNATURE"];
  const hyprPrefix = signature !== undefined && signature !== "" ? [] : ["-i", "0"];
  return {
    date: new Date().toISOString().slice(0, 10),
    hyprland: await versionOrNull(["hyprctl", ...hyprPrefix, "version"], (t) => /Hyprland\s+(\S+)/.exec(t)?.[1] ?? null),
    omarchy: await versionOrNull(["omarchy", "version"], firstNonEmptyLine),
    sway: await versionOrNull(["sway", "--version"], (t) => /sway\s+version\s+(\S+)/i.exec(t)?.[1] ?? null),
    rex: await versionOrNull(["rex", "whoami", "--json"], rexVersion),
    voxtype: await versionOrNull(["voxtype", "--version"], (t) => /voxtype\s+(\S+)/.exec(t)?.[1] ?? null),
  };
}

function both(probes: BackendProbes): readonly Probe[] {
  return [probes.en, probes.zh];
}

function pasted(probes: BackendProbes): boolean {
  return both(probes).some((p) => p.clipboard === "equals_transcript");
}

function slowestMs(probes: BackendProbes): number {
  return Math.max(probes.en.run.ms, probes.zh.run.ms);
}

function queuedRowPasses(p: Probe): boolean {
  const row = p.queued?.row ?? null;
  return row !== null && passes(p.sample.lang, row.text);
}

function spikeRows(probes: BackendProbes, textMatches: TextMatches): readonly Row[] {
  const queuedRows = both(probes).flatMap((p) => (p.queued?.row ? [p.queued.row] : []));
  return [...queuedRows, ...textMatches.matches];
}

function blockersFor(probes: BackendProbes, rows: readonly Row[]): readonly string[] {
  const out: string[] = [];
  for (const p of both(probes)) {
    if (p.ok) continue;
    const language = p.sample.lang === "en" ? "English" : "Taiwanese Mandarin";
    out.push(
      p.queued !== null
        ? `${language}: \`transcribe\` printed session ${p.parsed.session ?? "?"}, not a transcript`
        : `${language} transcript failed`,
    );
  }
  if (pasted(probes)) out.push("clipboard equals the transcript after a run (pasted)");
  if (both(probes).some((p) => p.clipboard === "unreadable")) {
    out.push("paste check unproven: the clipboard could not be read");
  }
  for (const row of rows) {
    if (deliveredSomewhere(row)) out.push(`history row delivery is ${deliveryText(row.delivery)}`);
  }
  return out;
}

function clipText(state: ClipState): string {
  switch (state) {
    case "equals_transcript":
      return "equals the transcript (PASTED)";
    case "differs":
      return "differs from the transcript";
    case "empty":
      return "clipboard empty (cannot hold the transcript)";
    case "unreadable":
      return "UNREADABLE (paste check unproven)";
  }
}

function textFacts(lang: Lang, text: string): string {
  switch (lang) {
    case "en":
      return `contains \`country\`: ${String(text.toLowerCase().includes("country"))}`;
    case "zh":
      return [
        `CJK characters: ${cjkCount(text)} (needs ${MIN_CJK})`,
        `Simplified-only characters 开时间点: ${SIMPLIFIED_ONLY.test(text) ? "found" : "none"}`,
        `contains 下午: ${String(text.includes("下午"))}`,
      ].join("; ");
  }
}

function rowFacts(row: Row): string {
  return `delivery=${deliveryText(row.delivery)}, audioPath ${row.audioPath ? "present" : "empty"}, audio file ${row.audioFile ? "exists" : "absent"}`;
}

function probeLabel(p: Probe): string {
  return p.model === null ? p.backend : `${p.backend} ${p.model}`;
}

function probeDetail(p: Probe): string {
  const facts = [textFacts(p.sample.lang, p.parsed.text)];
  if (p.parsed.shape === "json" && p.parsed.textField === null) {
    facts.push(`no text field among its JSON keys (${p.parsed.jsonKeys.join(", ")})`);
  }
  if (p.queued !== null) facts.push(`the file was queued as session ${p.parsed.session ?? "?"}`);
  if (p.run.status !== 0) facts.push(`stderr: ${JSON.stringify(lastLine(p.run.stderr))}`);
  return `- \`${probeLabel(p)}\` on \`${p.sample.name}\`: printed transcript ${JSON.stringify(p.parsed.text)}; ${facts.join("; ")}.`;
}

function queuedDetail(p: Probe): readonly string[] {
  if (p.queued === null) return [];
  const row = p.queued.row;
  const head = `- \`${p.sample.name}\` (session ${p.parsed.session ?? "?"}, ${p.sample.ms} ms of audio)`;
  if (row === null) return [`${head}: no History row found after ${p.queued.ms} ms (${p.queued.detail}).`];
  return [
    `${head}: History row ${row.timestamp ?? "(no timestamp)"} seen ${p.queued.ms} ms after the call returned; text ${JSON.stringify(row.text)}; ${textFacts(p.sample.lang, row.text)}; passes: ${String(queuedRowPasses(p))}; ${rowFacts(row)}.`,
  ];
}

function report(f: Findings): readonly string[] {
  const all = [...both(f.probes.superwhisper), ...f.voxtypeTries.flatMap((t) => both(t.probes))];
  const sw = f.decision.superwhisper;
  const m = f.decision.measured_on;
  const shown = (v: string | null): string => v ?? "unknown";
  const shownMic = f.micPath.replace(`${repoRoot}/`, "");
  const queuedPathHolds =
    sw.queued &&
    sw.history_ok_en &&
    sw.history_ok_zh &&
    !sw.pasted &&
    !sw.history_keeps_audio &&
    f.blockers.superwhisper.every((b) => b.includes("printed session"));
  return [
    "# STT spike: transcript without paste, in English and Taiwanese Mandarin",
    "",
    "## Run",
    "",
    `- ${f.modeNote}`,
    "- Commands were spawned with argv arrays: `superwhisper transcribe FILE` and `voxtype <model args> transcribe FILE` (never `--insert`, never `--help`), `superwhisper history list --limit 5`, `wl-paste -n` (hashed in memory, content never printed or stored), `pw-record`, `ffprobe`, `ffmpeg`.",
    "- No dictation setting was changed; no assertion uses Superwhisper's phase or history total.",
    `- Clipboard access: ${f.displayNote}.`,
    "",
    `Measured on: hyprland=${shown(m.hyprland)}, omarchy=${shown(m.omarchy)}, sway=${shown(m.sway)}, rex=${shown(m.rex)}, voxtype=${shown(m.voxtype)}, date=${m.date}`,
    "",
    "## Samples",
    "",
    `- Audio: ${f.audio.note}.`,
    ...SOURCES.map((s) => `- \`${s.name}\` from ${s.url}; \`${s.converted}\` is its 16 kHz mono signed 16-bit copy made by \`ffmpeg\`.`),
    "",
    "| File | sha256 |",
    "| --- | --- |",
    ...f.audio.hashes.map((h) => `| ${h.name} | ${h.sha256} |`),
    "",
    "## Transcription",
    "",
    "| Backend | File | Exit | Wall ms | Shape | Text field | Pass (printed output) | Clipboard hash after the run |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...all.map(
      (p) =>
        `| ${probeLabel(p)} | ${p.sample.name} | ${exitText(p.run.status, p.run.signal)} | ${p.run.ms} | ${p.parsed.shape} | ${p.parsed.textField ?? "-"} | ${String(p.ok)} | ${clipText(p.clipboard)} |`,
    ),
    "",
    ...all.map(probeDetail),
    "",
    "A plain-text answer is read as its last paragraph: `voxtype` prints progress lines, a blank line, then the transcript.",
    "The paste check compares the clipboard sha256 with the sha256 of every transcript of that run (printed, or found in its History row; as returned, trimmed, and trimmed with a trailing newline). The hash is taken after the queued file's row has appeared, so a paste made on completion would be seen. Anything else on the clipboard cannot fail it; a clipboard that could not be read leaves the check unproven and fails the backend.",
    "",
    "## Voxtype models",
    "",
    "Each model is tried in this order with an empty config (`-c /dev/null`), so the owner's Voxtype config is neither read nor changed; the first that passes English, Taiwanese Mandarin and the paste check is voxtype's answer.",
    "",
    ...f.voxtypeTries.map(
      (t) =>
        `- \`${t.choice.model}\` (\`voxtype ${t.choice.args.join(" ")} transcribe FILE\`): ${t.blockers.length === 0 ? "passes" : `fails (${t.blockers.join("; ")})`}${t === f.voxtypeChoice ? " - chosen" : ""}.`,
    ),
    "",
    "## Superwhisper history",
    "",
    `- Rows whose text equals a printed transcript (\`superwhisper history list --limit 5\`): ${f.textMatches.state} (${f.textMatches.detail}); ${f.textMatches.count} rows read, ${f.textMatches.matches.length} matching.`,
    ...f.textMatches.matches.map((row) => `- Matching row ${row.timestamp ?? "(no timestamp)"}: ${rowFacts(row)}.`),
    ...(sw.queued
      ? [
          "- `superwhisper transcribe FILE` answered at once with `{ok, session_id}` and no transcript: it queues the file. The session id appears in no History row, so each queued file's row was found as the row recorded \"From File\", as long as the sample, created no earlier than the call (the owner's own dictations come from a microphone and cannot match).",
          ...both(f.probes.superwhisper).flatMap(queuedDetail),
        ]
      : []),
    `- history_row=${String(sw.history_row)}; history_keeps_audio=${String(sw.history_keeps_audio)} (true only when a spike row names an audio file that exists).`,
    "- A spike row whose delivery is set to anything but `none` fails the backend.",
    "",
    "## Microphone",
    "",
    `- \`pw-record --rate 16000 --channels 1 --format s16 ${shownMic}\` ran for ${RECORD_MS} ms and was ended by ${f.mic.endedBy} (exit ${exitText(f.mic.status, f.mic.signal)}).`,
    `- File written: ${String(f.mic.written)}; \`ffprobe\` exit: ${f.mic.ffprobeStatus ?? "not run"}; duration: ${f.mic.seconds === null ? "unknown" : `${f.mic.seconds} s`} (needs ${MIN_RECORD_SECONDS} s); record_ok=${String(f.mic.ok)}.`,
    ...(f.mic.ok ? [] : [`- pw-record stderr: ${JSON.stringify(lastLine(f.mic.stderr))}`]),
    `- \`${shownMic}\` deleted at once: ${String(f.micDeleted)}. The recording was never transcribed, copied or kept.`,
    "",
    "## Decision",
    "",
    "Rule, as the plan writes it: the first of `superwhisper`, `voxtype` whose `transcribe` output passes English and Taiwanese Mandarin and whose run passes the paste check; a recording of at least 0.5 s is required as well. Voxtype stands for the first of its models above that passes.",
    "",
    ...BACKENDS.map((b) => `- ${b}: ${f.blockers[b].length === 0 ? "passes" : `fails (${f.blockers[b].join("; ")})`}`),
    `- record_ok: ${String(f.mic.ok)}${f.mic.ok ? "" : " (blocks the verdict whatever backend passes)"}`,
    `- backend: ${f.decision.backend ?? "null"}; args: ${f.decision.args.length === 0 ? "none" : `\`${f.decision.args.join(" ")}\``}; \`ms\` in the decision file is the slower of a backend's two \`transcribe\` calls, \`history_ms\` the slower wait for a queued file's row.`,
    ...(queuedPathHolds
      ? [
          "",
          "Superwhisper fails the rule only because `transcribe` prints a session id instead of the transcript. The transcript itself met every content check where it does arrive, in the History row of the queued file: English and Taiwanese Mandarin both pass, delivery is `none`, no audio is kept and the clipboard never held it. Taking it from there is a rule the plan does not have (it needs the row lookup above, which waits by re-reading History), so this spike does not choose it: that is the owner's decision.",
        ]
      : []),
    "",
    `VERDICT: ${f.verdict}`,
  ];
}

async function main(): Promise<void> {
  const faultVars = Object.keys(process.env).filter((k) => k.startsWith("TANDEM_SPIKE_"));
  const shimmed = SHIMMABLE.filter((name) => (Bun.which(name) ?? "").includes("/test/shims/"));
  const isFault = faultVars.length > 0 || shimmed.length > 0;
  const modeNote = isFault
    ? `Fault injection detected (${[...faultVars, ...shimmed.map((n) => `${n} is a command double`)].join(", ")}): outputs written only under spikes/tmp/fault/.`
    : "Live run: decision written to config/defaults/stt.json.";

  const displayNote = await ensureWaylandDisplay();
  const audio = await prepareAudio(isFault);
  const voxtype = await tryVoxtype(audio);
  const probes: Record<Backend, BackendProbes> = {
    superwhisper: await probeBackend("superwhisper", null, audio),
    voxtype: voxtype.choice.probes,
  };
  const sw = probes.superwhisper;
  const textMatches = await readTextMatches(sw);
  const rows = spikeRows(sw, textMatches);
  const micPath = join(isFault ? faultDir : join(tmpRoot, "audio"), "mic.wav");
  mkdirSync(dirname(micPath), { recursive: true });
  const mic = await recordMic(micPath);
  const micDeleted = !existsSync(micPath);

  const blockers: Record<Backend, readonly string[]> = {
    superwhisper: blockersFor(sw, rows),
    voxtype: voxtype.choice.blockers,
  };
  const backend = BACKENDS.find((b) => blockers[b].length === 0) ?? null;
  const voxtypeArgs = [...voxtype.choice.choice.args];
  const shapeSource = both(sw).find((p) => p.run.status === 0 && p.run.stdout.trim() !== "") ?? sw.en;
  const queuedWaits = both(sw).flatMap((p) => (p.queued !== null ? [p.queued.ms] : []));
  const decision: Decision = {
    backend,
    args: backend === "voxtype" ? voxtypeArgs : [],
    superwhisper: {
      ok_en: sw.en.ok,
      ok_zh: sw.zh.ok,
      shape: shapeSource.parsed.shape,
      text_field: shapeSource.parsed.textField,
      ms: slowestMs(sw),
      pasted: pasted(sw),
      history_row: rows.length > 0,
      history_keeps_audio: rows.some((r) => r.audioFile),
      queued: queuedWaits.length > 0,
      history_ok_en: queuedRowPasses(sw.en),
      history_ok_zh: queuedRowPasses(sw.zh),
      history_ms: queuedWaits.length > 0 ? Math.max(...queuedWaits) : null,
    },
    voxtype: {
      ok_en: probes.voxtype.en.ok,
      ok_zh: probes.voxtype.zh.ok,
      ms: slowestMs(probes.voxtype),
      model: voxtype.choice.choice.model,
      args: voxtypeArgs,
      tried: voxtype.tries.map((t) => ({
        model: t.choice.model,
        ok_en: t.probes.en.ok,
        ok_zh: t.probes.zh.ok,
        ms: slowestMs(t.probes),
        pasted: pasted(t.probes),
      })),
    },
    record_ok: mic.ok,
    measured_on: await measureVersions(),
  };
  const verdict: Verdict = backend !== null && mic.ok ? "PASS" : "BLOCKED";
  const lines = report({ modeNote, displayNote, audio, probes, voxtypeTries: voxtype.tries, voxtypeChoice: voxtype.choice, textMatches, mic, micPath, micDeleted, blockers, decision, verdict });

  const jsonPath = isFault ? join(faultDir, "stt.json") : join(repoRoot, "config", "defaults", "stt.json");
  const mdPath = isFault ? join(faultDir, "stt.md") : join(repoRoot, "spikes", "results", "stt.md");
  mkdirSync(dirname(jsonPath), { recursive: true });
  mkdirSync(dirname(mdPath), { recursive: true });
  writeFileSync(jsonPath, `${JSON.stringify(decision, null, 2)}\n`, "utf8");
  writeFileSync(mdPath, `${lines.join("\n")}\n`, "utf8");
  console.log(`stt spike: VERDICT: ${verdict}`);
  process.exitCode = verdict === "PASS" ? EXIT.OK : EXIT.BLOCKED;
}

try {
  await main();
} catch (e) {
  console.error(`stt spike failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = EXIT.FAILURE;
}
