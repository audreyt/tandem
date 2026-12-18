import type { Command } from "../cli.ts";
import { EXIT } from "../core/exit.ts";
import { readLatch } from "../core/latch.ts";
import { listLocks } from "../core/lock.ts";
import { readState, type TandemState } from "../core/state.ts";

export const name = "status" as const;
export const summary = "Show the state file merged with the latch and held locks" as const;

const USAGE = "usage: tandem status [--json]";

interface StatusLock {
  readonly key: string;
  readonly owner: string | null;
  readonly pid: number | null;
  readonly start_ticks: string | null;
  readonly live: boolean;
}

export type StatusReport = TandemState & {
  readonly stopped: boolean;
  readonly epoch: number;
  readonly locks: readonly StatusLock[];
};

class UsageError extends Error {}

function parseArgs(argv: readonly string[]): { readonly json: boolean } {
  let json = false;
  for (const arg of argv) {
    if (arg === "--json") json = true;
    else throw new UsageError(`unknown argument: ${arg}`);
  }
  return { json };
}

export function buildStatus(): StatusReport {
  const state = readState();
  const latch = readLatch();
  const locks = listLocks().map((lock) => ({
    key: lock.key,
    owner: lock.holder?.owner ?? null,
    pid: lock.holder?.pid ?? null,
    start_ticks: lock.holder?.start_ticks ?? null,
    live: lock.live,
  }));
  return { ...state, stopped: latch.stopped, epoch: latch.epoch, locks };
}

function lines(status: StatusReport): string {
  const caption =
    status.caption.text === ""
      ? "(none)"
      : `${status.caption.text}${status.caption.done ? " (done)" : ""}`;
  const lockLines =
    status.locks.length === 0
      ? ["  (none)"]
      : status.locks.map(
          (lock) =>
            `  ${lock.key} owner=${lock.owner ?? "-"} pid=${lock.pid ?? "-"} live=${lock.live}`,
        );
  return [
    `phase: ${status.phase}`,
    `stopped: ${status.stopped} (epoch ${status.epoch})`,
    `caption: ${caption}`,
    `seat: ${status.seat.up ? "up" : "down"}${status.seat.backend === "" ? "" : ` (${status.seat.backend})`}`,
    `pending_approval: ${status.pending_approval === null ? "none" : status.pending_approval.summary}`,
    `locks: ${status.locks.length}`,
    ...lockLines,
  ].join("\n");
}

export function run(argv: readonly string[]): number {
  let options: { readonly json: boolean };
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
  const status = buildStatus();
  if (options.json) console.log(JSON.stringify(status));
  else console.log(lines(status));
  return EXIT.OK;
}

export const command: Command = { name, summary, run };
