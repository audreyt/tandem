import type { Command } from "../cli.ts";
import { ConfigError } from "../core/config.ts";
import { DrawerError } from "../core/drawer.ts";
import { EXIT } from "../core/exit.ts";
import type { ExitCode } from "../core/exit.ts";
import { BusyError } from "../core/lock.ts";
import { HyprError } from "../hypr/ipc.ts";
import { SEAT_ACTION_USAGE, isSeatActionVerb } from "../seat/args.ts";
import { runSeatAction } from "../seat/commands.ts";
import { SeatError } from "../seat/error.ts";
import { seatDown, seatUp } from "../seat/lifecycle.ts";
import { realSeatHost } from "../seat/nested.ts";
import { seatStatus } from "../seat/status.ts";
import type { SeatStatus } from "../seat/status.ts";
import { realSystem } from "../seat/system.ts";
import type { SeatSystem } from "../seat/system.ts";

export const name = "seat" as const;
export const summary = "Bring the agent's nested seat up or down, show its state, or drive the windows inside it" as const;

const USAGE = `usage: tandem seat up [--workspace W] [--json] | tandem seat down [--json] | tandem seat status [--json] | ${SEAT_ACTION_USAGE}`;

type Request =
  | { readonly verb: "up"; readonly json: boolean; readonly workspace?: string }
  | { readonly verb: "down"; readonly json: boolean }
  | { readonly verb: "status"; readonly json: boolean };

class UsageError extends Error {}

function parseArgs(argv: readonly string[]): Request {
  const [verb, ...rest] = argv;
  if (verb !== "up" && verb !== "down" && verb !== "status") {
    throw new UsageError(verb === undefined ? "a seat subcommand is required" : `unknown seat subcommand: ${verb}`);
  }
  let json = false;
  let workspace: string | undefined;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--workspace" && verb === "up") {
      index += 1;
      workspace = rest[index];
      if (workspace === undefined || workspace === "") throw new UsageError("--workspace needs a workspace name");
    } else {
      throw new UsageError(`unknown argument: ${String(arg)}`);
    }
  }
  if (verb !== "up") return { verb, json };
  return workspace === undefined ? { verb, json } : { verb, json, workspace };
}

interface Failure {
  /** The short token a caller reads, such as `seat_config_changed`. */
  readonly error: string;
  readonly message: string;
  readonly code: ExitCode;
}

// The failures a seat command names. Anything else is not expected here and
// goes to the top-level boundary in cli.ts.
function failureOf(e: unknown): Failure | null {
  if (e instanceof SeatError || e instanceof DrawerError || e instanceof HyprError) {
    return { error: e.code, message: e.message, code: e.exitCode };
  }
  if (e instanceof BusyError) return { error: "busy", message: e.message, code: e.exitCode };
  if (e instanceof ConfigError) return { error: "invalid_config", message: e.message, code: EXIT.USAGE };
  return null;
}

function statusLines(status: SeatStatus): string {
  return Object.entries(status)
    .map(([key, value]) => `${key}: ${String(value)}`)
    .join("\n");
}

async function perform(request: Request, system: SeatSystem): Promise<void> {
  switch (request.verb) {
    case "up": {
      const { already_up, ...status } = await seatUp(request.workspace === undefined ? {} : { workspace: request.workspace }, system);
      if (request.json) console.log(JSON.stringify({ ok: true, already_up, ...status }));
      else console.log(already_up ? "already_up" : "up");
      return;
    }
    case "down": {
      await seatDown(system);
      if (request.json) console.log(JSON.stringify({ ok: true, up: false }));
      else console.log("down");
      return;
    }
    case "status": {
      const status = await seatStatus(system);
      console.log(request.json ? JSON.stringify(status) : statusLines(status));
      return;
    }
    default: {
      const unhandled: never = request;
      throw new Error(`unhandled seat request: ${JSON.stringify(unhandled)}`);
    }
  }
}

/** The seat command against a given system; `run` uses the real one. */
export async function runSeat(argv: readonly string[], system: SeatSystem): Promise<number> {
  let request: Request;
  try {
    request = parseArgs(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    console.error(`${e.message}\n${USAGE}`);
    if (argv.includes("--json")) console.log(JSON.stringify({ ok: false, error: e.message, code: EXIT.USAGE }));
    return EXIT.USAGE;
  }
  try {
    await perform(request, system);
    return EXIT.OK;
  } catch (e) {
    const failure = failureOf(e);
    if (failure === null) throw e;
    console.error(`${failure.error}: ${failure.message}`);
    if (request.json) console.log(JSON.stringify({ ok: false, ...failure }));
    return failure.code;
  }
}

export function run(argv: readonly string[]): Promise<number> {
  const [verb, ...rest] = argv;
  return isSeatActionVerb(verb) ? runSeatAction(verb, rest, realSeatHost) : runSeat(argv, realSystem);
}

export const command: Command = { name, summary, run };
