import type { Command } from "../cli.ts";
import { ConfigError } from "../core/config.ts";
import { EXIT } from "../core/exit.ts";
import { HyprError } from "../hypr/ipc.ts";
import type { IpcOptions } from "../hypr/ipc.ts";
import { WAIT_EVENTS, waitForWindowEvent } from "../hypr/wait.ts";
import type { WaitEvent, WaitOptions, WaitRequest, WaitResult } from "../hypr/wait.ts";

export { WAIT_EVENTS, waitForWindowEvent };
export type { WaitEvent, WaitOptions, WaitRequest, WaitResult };

export const name = "wait" as const;
export const summary = "Wait for one window event and print it as JSON" as const;

const USAGE =
  "usage: tandem wait --event open|close|title|active|workspace|handed [--stable-id ID | --class REGEX] [--timeout SECONDS] [--json]";

// Convention C9: 15 s is what a window may take to open.
const DEFAULT_TIMEOUT_S = 15;

class UsageError extends Error {}

function parseArgs(argv: readonly string[]): WaitRequest {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === "--json") continue;
    if (!["--event", "--stable-id", "--class", "--timeout"].includes(arg)) throw new UsageError(`unknown argument: ${arg}`);
    // A flag where a value belongs (`--class --json`) means the value is missing.
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new UsageError(`${arg} needs a value`);
    if (values.has(arg)) throw new UsageError(`${arg} was given twice`);
    values.set(arg, value);
    index += 1;
  }
  const event = WAIT_EVENTS.find((candidate) => candidate === values.get("--event"));
  if (event === undefined) throw new UsageError(`--event must be one of ${WAIT_EVENTS.join(", ")}`);
  const stableId = values.get("--stable-id");
  const classSource = values.get("--class");
  if (stableId !== undefined && classSource !== undefined) throw new UsageError("--stable-id and --class exclude each other");
  if (stableId === "") throw new UsageError("--stable-id needs a value");
  const seconds = Number(values.get("--timeout") ?? DEFAULT_TIMEOUT_S);
  if (values.get("--timeout") === "" || !Number.isFinite(seconds) || seconds <= 0) {
    throw new UsageError("--timeout must be a positive number of seconds");
  }
  let classPattern: RegExp | undefined;
  if (classSource !== undefined) {
    try {
      classPattern = new RegExp(classSource);
    } catch (e) {
      if (!(e instanceof SyntaxError)) throw e;
      throw new UsageError(`--class is not a regular expression: ${e.message}`);
    }
  }
  return {
    event,
    timeoutMs: Math.round(seconds * 1000),
    ...(stableId === undefined ? {} : { stableId }),
    ...(classPattern === undefined ? {} : { classPattern }),
  };
}

function fail(message: string, code: number, json: boolean, usage: boolean, reason: string): number {
  console.error(usage ? `${message}\n${USAGE}` : message);
  if (json) console.log(JSON.stringify({ ok: false, error: message, code, reason }));
  return code;
}

export async function runWait(argv: readonly string[], options: IpcOptions = {}): Promise<number> {
  const json = argv.includes("--json");
  try {
    const request = parseArgs(argv);
    const result = await waitForWindowEvent(request, {
      ...options,
      onWaiting: () => console.error(JSON.stringify({ waiting: true })),
    });
    console.log(JSON.stringify(result));
    return EXIT.OK;
  } catch (e) {
    if (e instanceof UsageError) return fail(e.message, EXIT.USAGE, json, true, "usage");
    if (e instanceof ConfigError) return fail(e.message, e.code, json, false, "config_error");
    if (e instanceof HyprError) return fail(e.message, e.exitCode, json, false, e.code);
    return fail(e instanceof Error ? e.message : "failure", EXIT.FAILURE, json, false, "failure");
  }
}

export function run(argv: readonly string[]): Promise<number> {
  return runWait(argv);
}

export const command: Command = { name, summary, run };
