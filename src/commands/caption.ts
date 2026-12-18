import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Command } from "../cli.ts";
import { ConfigError, loadConfig } from "../core/config.ts";
import { EXIT } from "../core/exit.ts";
import { appendJournal, digest } from "../core/journal.ts";
import { readLatch } from "../core/latch.ts";
import { ensureRuntimeDir, runtimeDir } from "../core/paths.ts";
import { updateState } from "../core/state.ts";

export const name = "caption" as const;
export const summary = "Store a plain-text caption in the shared state file" as const;

const USAGE = "usage: tandem caption [--done] [--json] <text>";
const MAX_CODE_POINTS = 200;

interface Options {
  readonly done: boolean;
  readonly json: boolean;
  readonly text: string;
}

class UsageError extends Error {}

function parseArgs(argv: readonly string[]): Options {
  let done = false;
  let json = false;
  let separator = false;
  const words: string[] = [];
  for (const arg of argv) {
    if (!separator && arg === "--") {
      separator = true;
    } else if (!separator && arg === "--done") {
      done = true;
    } else if (!separator && arg === "--json") {
      json = true;
    } else if (!separator && arg.startsWith("-") && arg !== "-") {
      throw new UsageError(`unknown flag: ${arg}`);
    } else {
      words.push(arg);
    }
  }
  const joined = words.join(" ");
  if (joined.trim() === "") throw new UsageError("caption text is required");
  // Code points, not UTF-16 units, so CJK and astral characters are
  // never split and a caption is at most 200 characters.
  const text = [...joined].slice(0, MAX_CODE_POINTS).join("");
  return { done, json, text };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function omarchyVersion(): string {
  const envPath = process.env["OMARCHY_PATH"];
  const base = envPath !== undefined && envPath !== "" ? envPath : "/usr/share/omarchy";
  try {
    const text = readFileSync(join(base, "version"), "utf8").trim();
    return text === "" ? "unknown" : text;
  } catch (e) {
    if (e instanceof Error) return "unknown";
    throw e;
  }
}

function doctorCacheFile(): string {
  return join(runtimeDir(), "voice-doctor-cache.json");
}

/** Cached readiness for this exact version+binary, or null on a miss. */
function readDoctorCache(version: string, voicePath: string): boolean | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(doctorCacheFile(), "utf8"));
  } catch (e) {
    if (e instanceof Error) return null;
    throw e;
  }
  if (!isRecord(parsed)) return null;
  if (parsed["omarchy_version"] !== version || parsed["omarchy_voice_path"] !== voicePath) {
    return null;
  }
  const ready = parsed["speech_ready"];
  return ready === true ? true : ready === false ? false : null;
}

function writeDoctorCache(version: string, voicePath: string, speechReady: boolean): void {
  try {
    ensureRuntimeDir();
    writeFileSync(
      doctorCacheFile(),
      `${JSON.stringify({
        omarchy_version: version,
        omarchy_voice_path: voicePath,
        speech_ready: speechReady,
      })}\n`,
      { mode: 0o600 },
    );
  } catch (e) {
    // The cache is an optimisation only; a failed write never fails a caption.
    if (e instanceof Error) return;
    throw e;
  }
}

async function probeSpeechReady(): Promise<boolean> {
  let stdout: string;
  let exitCode: number;
  try {
    const proc = Bun.spawn(["omarchy-voice", "doctor", "--json"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const stream = proc.stdout;
    if (typeof stream === "number" || stream === undefined) return false;
    stdout = await new Response(stream).text();
    exitCode = await proc.exited;
  } catch (e) {
    if (e instanceof Error) return false;
    throw e;
  }
  if (exitCode !== 0) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (e) {
    if (e instanceof SyntaxError) return false;
    throw e;
  }
  return isRecord(parsed) && parsed["speech_ready"] === true;
}

async function speechReady(): Promise<boolean> {
  const voicePath = Bun.which("omarchy-voice");
  if (voicePath === null) return false;
  const version = omarchyVersion();
  const cached = readDoctorCache(version, voicePath);
  if (cached !== null) return cached;
  const ready = await probeSpeechReady();
  writeDoctorCache(version, voicePath, ready);
  return ready;
}

function speakDetached(text: string): boolean {
  try {
    const proc = Bun.spawn(["omarchy-voice", "say", text], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      detached: true,
    });
    proc.unref();
    return true;
  } catch (e) {
    // Speech is attached to a caption that already succeeded; a failure to
    // start it never fails the caption.
    if (e instanceof Error) return false;
    throw e;
  }
}

export async function run(argv: readonly string[]): Promise<number> {
  let options: Options;
  try {
    options = parseArgs(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    console.error(`${e.message}\n${USAGE}`);
    if (argv.includes("--json")) {
      console.log(JSON.stringify({ ok: false, error: e.message, code: EXIT.USAGE }));
    }
    return EXIT.USAGE;
  }

  let speak: boolean;
  try {
    speak = loadConfig().replies.speak;
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    console.error(e.message);
    if (options.json) {
      console.log(JSON.stringify({ ok: false, error: e.message, code: EXIT.USAGE }));
    }
    return EXIT.USAGE;
  }

  const state = await updateState((current) => ({
    ...current,
    caption: { text: options.text, ts: new Date().toISOString(), done: options.done },
  }));

  // The journal carries only the length and the hash of the (already
  // truncated) text, never the caption itself.
  const hashed = digest(options.text);
  const length = [...options.text].length;
  appendJournal({
    kind: "caption.set",
    ctl_epoch: readLatch().epoch,
    tool: "caption",
    payload_sha256: hashed.sha256,
    outcome: `length:${length}`,
    target: { length, sha256: hashed.sha256 },
  });

  const spoken = speak && (await speechReady()) ? speakDetached(options.text) : false;

  if (options.json) {
    console.log(JSON.stringify({ ok: true, caption: state.caption, length, spoken }));
  } else {
    console.log(`caption: ${length} chars${options.done ? ", done" : ""}`);
  }
  return EXIT.OK;
}

export const command: Command = { name, summary, run };
