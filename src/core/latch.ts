import { closeSync, constants, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { EXIT } from "./exit.ts";
import { ensureRuntimeDir, runtimeDir } from "./paths.ts";

// The stop latch: <runtime>/ctl holds one text line "<epoch> <0|1>", plain
// text so the Hyprland module can read and write it without a JSON library.
// A missing file means "0 0". A file that cannot be read as that one line
// means stopped: the latch fails closed.
//
// Nothing in the TypeScript code writes flag 0. Resuming is done only by the
// owner's resume chord, which writes the file from the Hyprland module.

export interface Latch {
  readonly epoch: number;
  readonly stopped: boolean;
}

export class StoppedError extends Error {
  readonly exitCode = EXIT.STOPPED;

  constructor(
    readonly latch: Latch,
    readonly epochAtStart: number,
  ) {
    super(
      latch.stopped
        ? `stopped: the stop latch is set (epoch ${latch.epoch})`
        : `stopped: the latch epoch moved from ${epochAtStart} to ${latch.epoch}`,
    );
    this.name = "StoppedError";
  }
}

export function latchFile(): string {
  return join(runtimeDir(), "ctl");
}

const LINE = /^(0|[1-9]\d*) ([01])\n?$/;

/** The latch as written, or null when the file is not a latch line. */
function load(): Latch | null {
  let text: string;
  try {
    text = readFileSync(latchFile(), "utf8");
  } catch (e) {
    // Only a missing file is "never stopped"; any other read failure leaves
    // the latch unknown, and unknown reads as stopped.
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? { epoch: 0, stopped: false } : null;
  }
  const match = LINE.exec(text);
  if (match === null) return null;
  const epoch = Number(match[1]);
  // The next epoch must still be exact, so the largest safe integer is out.
  if (epoch >= Number.MAX_SAFE_INTEGER) return null;
  return { epoch, stopped: match[2] === "1" };
}

export function readLatch(): Latch {
  return load() ?? { epoch: 0, stopped: true };
}

/** Sets the latch: writes the next epoch with flag 1 to a temp file and
 * renames it onto <runtime>/ctl, so a reader sees the old line or the new
 * one. It reads nothing but the latch file itself. */
export function stop(): Latch {
  const runtime = ensureRuntimeDir();
  const current = load();
  // The epoch of an unreadable latch is lost. The wall clock in milliseconds
  // is above every epoch reached by counting, so no earlier epoch comes back.
  const epoch = current === null ? Math.max(1, Date.now()) : current.epoch + 1;
  const temp = join(runtime, `ctl.${process.pid}.${crypto.randomUUID()}.tmp`);
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    try {
      writeSync(fd, `${epoch} 1\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, latchFile());
  } catch (e) {
    rmSync(temp, { force: true });
    throw e;
  }
  return { epoch, stopped: true };
}

/** Throws StoppedError (exit 6) when the latch is set, cannot be read, or
 * carries another epoch than the one the caller started under. */
export function checkGate(epochAtStart: number): void {
  const latch = readLatch();
  if (latch.stopped || latch.epoch !== epochAtStart) throw new StoppedError(latch, epochAtStart);
}
