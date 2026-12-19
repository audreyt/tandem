import type { Command } from "../cli.ts";
import { ensureDrawerSeeded } from "../core/drawer.ts";
import { arrangeLua, arrangementHolds } from "../hypr/window-ops.ts";
import type { Arrangement } from "../hypr/window-ops.ts";
import { defaultDeps } from "./_attempt.ts";
import type { ToolDeps, ToolOutcome } from "./_attempt.ts";
import { UsageError, actOnWindow, parsePos, parseSize, report, runCli, takeValue } from "./_window.ts";
import type { WindowTool } from "./_window.ts";

export const name = "arrange" as const;
export const summary = "Move, float, resize or place a window Tandem opened" as const;

const USAGE = "usage: tandem arrange <stable_id> [--workspace W] [--float on|off] [--size WxH] [--pos X,Y] [--json]";

export interface ArrangeRequest {
  readonly stableId: string;
  readonly change: Arrangement;
  readonly json: boolean;
}

function parseSwitch(value: string): boolean {
  if (value === "on") return true;
  if (value === "off") return false;
  throw new UsageError(`--float takes on or off, not ${JSON.stringify(value)}`);
}

export function parseArgs(argv: readonly string[]): ArrangeRequest {
  const rest = [...argv];
  const change: { -readonly [K in keyof Arrangement]: Arrangement[K] } = {};
  const words: string[] = [];
  let json = false;
  for (let arg = rest.shift(); arg !== undefined; arg = rest.shift()) {
    if (arg === "--json") json = true;
    else if (arg === "--workspace") change.workspace = takeValue(rest, arg);
    else if (arg === "--float") change.float = parseSwitch(takeValue(rest, arg));
    else if (arg === "--size") change.size = parseSize(takeValue(rest, arg));
    else if (arg === "--pos") change.pos = parsePos(takeValue(rest, arg));
    else if (arg.startsWith("-")) throw new UsageError(`unknown flag: ${arg}`);
    else words.push(arg);
  }
  const [stableId, ...extra] = words;
  if (stableId === undefined) throw new UsageError("a window stable_id is required");
  if (extra.length > 0) throw new UsageError(`unexpected argument: ${extra[0]}`);
  if (Object.keys(change).length === 0) throw new UsageError("nothing to arrange: give --workspace, --float, --size or --pos");
  return { stableId, change, json };
}

/** Arranges an owned window; `open` uses it under its own name for --pos. */
export function arrangeTool(change: Arrangement, tool = "arrange"): WindowTool {
  return {
    tool,
    accepts: ["owned"],
    refusal: "not_owned",
    async plan(_window, { config, ipc }) {
      if (change.workspace !== undefined) await ensureDrawerSeeded(change.workspace, config.drawer, ipc);
      return { lua: arrangeLua(change), effect: { holds: (state) => arrangementHolds(change, state) } };
    },
  };
}

export function arrange(request: ArrangeRequest, deps: ToolDeps = defaultDeps): Promise<ToolOutcome> {
  return actOnWindow(arrangeTool(request.change), request.stableId, deps);
}

export function run(argv: readonly string[]): Promise<number> {
  return runCli(argv, {
    tool: name,
    usage: USAGE,
    parse: parseArgs,
    execute: async (request) => report(name, await arrange(request), request.json),
  });
}

export const command: Command = { name, summary, run };
