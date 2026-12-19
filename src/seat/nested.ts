import { ConfigError, loadConfig } from "../core/config.ts";
import { parseSeatDecision } from "./decision.ts";
import type { SeatDecision } from "./decision.ts";
import { SeatFault } from "./fault.ts";
import { seatPaths, seatStatus } from "./status.ts";
import type { SeatPaths } from "./status.ts";
import { realSystem } from "./system.ts";
import type { SeatProcess, SeatSystem } from "./system.ts";

// The seat as a command that drives it sees it: an up seat, its geometry,
// what the spike decided, and the one way programs are started on it.
// Every program run on the seat (swaymsg, wtype, grim) gets the seat's
// display and socket in an environment passed explicitly, never the host's.

export type ChildEnv = Readonly<Record<string, string | undefined>>;

export interface SeatHost {
  /** The seat lifecycle's system: the status probe, /proc reads and timers. */
  readonly system: SeatSystem;
  /** Starts a program whose output is read, with exactly `env`. */
  spawn(argv: readonly string[], env: ChildEnv): SeatProcess;
}

export const realSeatHost: SeatHost = {
  system: realSystem,
  spawn(argv, env) {
    const proc = Bun.spawn([...argv], { env: { ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    return { stdout: proc.stdout, stderr: proc.stderr, exited: proc.exited, kill: () => proc.kill() };
  },
};

const FOCUS_METHODS = ["ipc", "cursor"] as const;
export type FocusMethod = (typeof FOCUS_METHODS)[number];

export interface Output {
  readonly width: number;
  readonly height: number;
}

export interface SeatSession {
  readonly host: SeatHost;
  readonly decision: SeatDecision;
  readonly focusMethod: FocusMethod;
  readonly paths: SeatPaths;
  readonly display: string;
  readonly sock: string;
  readonly output: Output;
  /** The lifecycle's system with every program started on the seat's display. */
  readonly nested: SeatSystem;
}

function focusMethodOf(seat: Readonly<Record<string, unknown>>): FocusMethod {
  const method = FOCUS_METHODS.find((candidate) => candidate === seat["keyboard_focus_method"]);
  if (method === undefined) {
    throw new ConfigError(`invalid seat decision: seat.keyboard_focus_method: expected ${FOCUS_METHODS.join(" | ")}`, {
      key: "seat.keyboard_focus_method",
    });
  }
  return method;
}

/** The seat, once it is shown to be up; `seat_down` (exit 7) otherwise. */
export async function openSession(host: SeatHost): Promise<SeatSession> {
  const status = await seatStatus(host.system);
  if (!status.up) throw new SeatFault("seat_down", "the seat is not up; bring it up with `tandem seat up`");
  const seat = loadConfig().seat;
  const env: ChildEnv = { ...process.env, WAYLAND_DISPLAY: status.display, SWAYSOCK: status.sock };
  return {
    host,
    decision: parseSeatDecision(seat),
    focusMethod: focusMethodOf(seat),
    paths: seatPaths(),
    display: status.display,
    sock: status.sock,
    output: { width: status.width, height: status.height },
    nested: { ...host.system, spawn: (argv) => host.spawn(argv, env) },
  };
}
