import { readFileSync } from "node:fs";
import { realSchedule } from "../hypr/ipc.ts";
import type { Schedule } from "../hypr/ipc.ts";
import { SeatError } from "./error.ts";

// Everything the seat does outside this process goes through one SeatSystem:
// the programs it runs (sway, swaymsg, systemctl, systemd-run, inotifywait,
// python3), the signals it sends, the kernel files it reads and the timers
// that bound its waits. The rest of src/seat decides; this file acts.

export interface SeatProcess {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  kill(): void;
}

export interface SeatSystem {
  /** Starts a program whose output is read and whose end is awaited. */
  spawn(argv: readonly string[]): SeatProcess;
  /** Starts a program that outlives this process; nothing of it is read. */
  launch(argv: readonly string[]): void;
  /** Sends a signal. A process that is already gone is not an error. */
  signal(pid: number, name: NodeJS.Signals): void;
  /** A file under /proc or /sys as text, or null when it does not exist. */
  readText(path: string): string | null;
  readonly schedule: Schedule;
}

function errnoOf(e: unknown): string | undefined {
  return e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : undefined;
}

/** A file as text, or null when it does not exist. */
export function readTextFile(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    // Under /proc, a process that ends between a listing and the read is ESRCH.
    const code = errnoOf(e);
    if (code === "ENOENT" || code === "ESRCH") return null;
    throw e;
  }
}

// The environment is passed explicitly: a child must see this process's
// environment as it is now, not as it was when the process started.
export const realSystem: SeatSystem = {
  spawn(argv) {
    const proc = Bun.spawn([...argv], { env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    return { stdout: proc.stdout, stderr: proc.stderr, exited: proc.exited, kill: () => proc.kill() };
  },
  launch(argv) {
    Bun.spawn([...argv], { env: process.env, stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref();
  },
  signal(pid, name) {
    try {
      process.kill(pid, name);
    } catch (e) {
      if (errnoOf(e) !== "ESRCH") throw e;
    }
  },
  readText: readTextFile,
  schedule: realSchedule,
};

/** One swaymsg or systemctl call (the bound the seat spike used). */
export const CALL_BOUND_MS = 5_000;

export interface Ran {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function textOf(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new Response(stream).text();
}

/** Runs a program to its end. Throws `seat_call_timeout` (exit 3) when it is
 * still running after `boundMs`, and ends it. */
export async function run(system: SeatSystem, argv: readonly string[], boundMs: number = CALL_BOUND_MS): Promise<Ran> {
  const proc = system.spawn(argv);
  let cancel = (): void => {};
  const late = new Promise<never>((_, reject) => {
    cancel = system.schedule(() => {
      proc.kill();
      reject(new SeatError("seat_call_timeout", `${argv[0] ?? "the command"} did not finish within ${boundMs} ms`));
    }, boundMs);
  });
  try {
    const [stdout, stderr, code] = await Promise.race([
      Promise.all([textOf(proc.stdout), textOf(proc.stderr), proc.exited]),
      late,
    ]);
    return { code, stdout, stderr };
  } finally {
    cancel();
  }
}

export type InotifyEvent = "create" | "moved_to" | "delete";

export interface DirWatch {
  /** Whether a watched event has named `file` since the watch began. Waits
   * for it for at most `boundMs`. */
  next(file: string, boundMs: number): Promise<boolean>;
  close(): void;
}

const ESTABLISHED = "Watches established";

async function shows(stream: ReadableStream<Uint8Array>, marker: string): Promise<boolean> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of stream) {
    text += decoder.decode(chunk, { stream: true });
    if (text.includes(marker)) return true;
  }
  return false;
}

async function eachLine(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of stream) {
    const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) onLine(line);
  }
}

/** Watches one directory with inotifywait. The watch is established when
 * this resolves, so a file the caller causes afterwards cannot be missed. */
export async function watchDir(system: SeatSystem, dir: string, events: readonly InotifyEvent[]): Promise<DirWatch> {
  const proc = system.spawn(["inotifywait", "-m", ...events.flatMap((event) => ["-e", event]), "--format", "%f", dir]);
  const seen = new Set<string>();
  const waiting = new Set<() => void>();
  void eachLine(proc.stdout, (file) => {
    seen.add(file);
    for (const wake of [...waiting]) wake();
  });
  const established = await new Promise<boolean>((done) => {
    const cancel = system.schedule(() => done(false), CALL_BOUND_MS);
    void shows(proc.stderr, ESTABLISHED).then((shown) => {
      cancel();
      done(shown);
    });
  });
  if (!established) {
    proc.kill();
    throw new SeatError("seat_start_failed", `inotifywait could not watch ${dir}`);
  }
  return {
    next: (file, boundMs) =>
      new Promise((done) => {
        const check = (): void => {
          if (!seen.has(file)) return;
          cancel();
          waiting.delete(check);
          done(true);
        };
        const cancel = system.schedule(() => {
          waiting.delete(check);
          done(false);
        }, boundMs);
        waiting.add(check);
        check();
      }),
    close: () => proc.kill(),
  };
}
