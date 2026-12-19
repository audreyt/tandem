import type { Command } from "../cli.ts";
import { HANDED_TAG } from "../core/ownership.ts";
import { loadHyprDecision } from "../hypr/decision.ts";
import { activeWorkspace, returnLua } from "../hypr/window-ops.ts";
import { defaultDeps } from "./_attempt.ts";
import type { ToolDeps, ToolOutcome } from "./_attempt.ts";
import { UsageError, actOnWindow, report, runCli } from "./_window.ts";
import type { WindowTool } from "./_window.ts";

export const name = "return" as const;
export const summary = "Give a handed-over window back on the owner's workspace, unfocused" as const;

const USAGE = "usage: tandem return <stable_id> [--json]";

export interface ReturnRequest {
  readonly stableId: string;
  readonly json: boolean;
}

export function parseArgs(argv: readonly string[]): ReturnRequest {
  const words: string[] = [];
  let json = false;
  for (const arg of argv) {
    if (arg === "--json") json = true;
    else if (arg.startsWith("-")) throw new UsageError(`unknown flag: ${arg}`);
    else words.push(arg);
  }
  const [stableId, ...extra] = words;
  if (stableId === undefined) throw new UsageError("a window stable_id is required");
  if (extra.length > 0) throw new UsageError(`unexpected argument: ${extra[0]}`);
  return { stableId, json };
}

export const returnTool: WindowTool = {
  tool: "return",
  accepts: ["handed_over"],
  refusal: "not_handed_over",
  async plan(_window, { ipc }) {
    const shown = await activeWorkspace(ipc);
    const handed = `${HANDED_TAG}${loadHyprDecision().tag.dynamic_suffix}`;
    return {
      lua: returnLua(shown.id, HANDED_TAG),
      effect: {
        holds: (state) => state !== null && state.window.workspace === shown.name && !state.window.tags.includes(handed),
      },
    };
  },
};

export function returnWindow(request: ReturnRequest, deps: ToolDeps = defaultDeps): Promise<ToolOutcome> {
  return actOnWindow(returnTool, request.stableId, deps);
}

export function run(argv: readonly string[]): Promise<number> {
  return runCli(argv, {
    tool: name,
    usage: USAGE,
    parse: parseArgs,
    execute: async (request) => report(name, await returnWindow(request), request.json),
  });
}

export const command: Command = { name, summary, run };
