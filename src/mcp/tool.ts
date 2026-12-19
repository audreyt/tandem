import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { EXIT } from "../core/exit.ts";
import { readLatch } from "../core/latch.ts";
import { BusyError, LockError, releaseRetainedLock, retainLock } from "../core/lock.ts";
import type { InputSchema, ToolArgs } from "./args.ts";
import { runCommand } from "./invoke.ts";
import type { CommandInvoker, CommandRun } from "./invoke.ts";
import { commandError, errorResult, imageResult, okResult } from "./result.ts";
import type { ImageFields } from "./result.ts";

// One MCP tool per file under src/mcp/tools, each exporting `tool`.
//
// The server process is the lock holder (plan todo 32): a tool that drives the
// seat or a window retains that lock before its command runs and keeps it
// until `tandem_release` or exit, so a second server gets `busy`. The command
// then takes the same lock in this process and is handed the retained one.
// A lock this call newly took is given back when the command refused before
// acting (usage, refusal, stale target, stopped, unsupported, busy): nothing
// was driven, so nothing is held. A lock retained earlier stays retained.
// While the stop latch reads stopped, no such tool takes a lock or runs.

export interface ToolContext {
  readonly invoke: CommandInvoker;
  readonly owner: () => string;
}

export interface TandemTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: InputSchema;
  call(args: ToolArgs, context: ToolContext): Promise<CallToolResult>;
}

/** The command line after `tandem <command>`; `rest` follows a `--`. */
export interface CommandLine {
  readonly args: readonly string[];
  readonly rest?: readonly string[];
}

export interface CommandToolSpec {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: InputSchema;
  readonly command: string;
  argv(args: ToolArgs): CommandLine;
  /** The lock this tool drives under: `seat` or `window:<stable_id>`. */
  readonly lock?: (args: ToolArgs) => string;
  readonly retainsOpened?: boolean;
  readonly image?: ImageFields;
}

const REFUSED_BEFORE_ACTING: ReadonlySet<number> = new Set([
  EXIT.USAGE,
  EXIT.REFUSED,
  EXIT.STALE_TARGET,
  EXIT.STOPPED,
  EXIT.UNSUPPORTED,
  EXIT.BUSY,
]);

export function windowLock(stableId: string): string {
  return `window:${stableId}`;
}

function lockError(e: unknown): CallToolResult {
  if (e instanceof BusyError) {
    return errorResult("busy", e.exitCode, { reason: "busy", message: e.message, detail: { key: e.key, holder: e.holder } });
  }
  if (e instanceof LockError) return errorResult("invalid_arguments", EXIT.USAGE, { reason: e.code, message: e.message });
  throw e;
}

function commandArgv(line: CommandLine): string[] {
  return [...line.args, "--json", ...(line.rest === undefined ? [] : ["--", ...line.rest])];
}

function openedId(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const id = (body as Record<string, unknown>)["stable_id"];
  return typeof id === "string" && id !== "" ? id : undefined;
}

function retainOpened(run: CommandRun, context: ToolContext): CallToolResult {
  const id = openedId(run.body);
  if (id === undefined) return okResult(run.body);
  try {
    retainLock(windowLock(id), context.owner());
  } catch (e) {
    if (!(e instanceof BusyError)) throw e;
    return okResult({ ...(run.body as Record<string, unknown>), lock_busy: e.key });
  }
  return okResult(run.body);
}

export function commandTool(spec: CommandToolSpec): TandemTool {
  return {
    name: spec.name,
    description: spec.description,
    inputSchema: spec.inputSchema,
    async call(args, context) {
      // argv may refuse a combination the schema cannot express (ArgsError),
      // so it is built before any lock is taken.
      const argv = commandArgv(spec.argv(args));
      const key = spec.lock?.(args);
      if ((key !== undefined || spec.retainsOpened === true) && readLatch().stopped) {
        return errorResult("stopped", EXIT.STOPPED, { reason: "stopped", message: "the stop latch is set" });
      }
      let took = false;
      if (key !== undefined) {
        try {
          took = retainLock(key, context.owner());
        } catch (e) {
          return lockError(e);
        }
      }
      let run: CommandRun | undefined;
      try {
        run = await runCommand(context.invoke, spec.command, argv);
      } finally {
        if (took && key !== undefined && (run === undefined || REFUSED_BEFORE_ACTING.has(run.exit))) releaseRetainedLock(key);
      }
      if (run.exit !== EXIT.OK) return commandError(run.exit, run.body);
      if (spec.image !== undefined) return imageResult(run.body, spec.image);
      return spec.retainsOpened === true ? retainOpened(run, context) : okResult(run.body);
    },
  };
}
