import type { Command } from "../cli.ts";
import { OPEN_BOUND_MS } from "../core/drawer.ts";
import { forgetOwned } from "../core/ownership.ts";
import { EventStream } from "../hypr/events.ts";
import { CLOSE_LUA, eventAddress } from "../hypr/window-ops.ts";
import { defaultDeps } from "./_attempt.ts";
import type { ToolDeps, ToolOutcome } from "./_attempt.ts";
import { actOnWindow, report, runCli } from "./_window.ts";
import type { WindowTool } from "./_window.ts";
import { parseArgs } from "./return.ts";
import type { ReturnRequest } from "./return.ts";

export const name = "close" as const;
export const summary = "Close a window Tandem opened, or a handed-over one with approval" as const;

const USAGE = "usage: tandem close <stable_id> [--json]";

// A close is a request the program answers by unmapping its window. The
// slowest program to answer is the one slowest to open (C9), so its close
// is awaited as long as its window was; after that the probe decides.
export const CLOSE_BOUND_MS = OPEN_BOUND_MS;

export const closeTool: WindowTool = {
  tool: "close",
  accepts: ["owned", "handed_over"],
  refusal: "not_owned",
  async plan(window, { ipc }) {
    const stream = await EventStream.connect(ipc);
    const address = eventAddress(window);
    return {
      lua: CLOSE_LUA,
      effect: {
        holds: (state) => state === null,
        event: { stream, filter: (event) => event.kind === "close" && event.address === address, boundMs: CLOSE_BOUND_MS },
      },
      // A closed window is no longer Tandem's; its record goes with it.
      applied: forgetOwned,
    };
  },
};

export function closeWindow(request: ReturnRequest, deps: ToolDeps = defaultDeps): Promise<ToolOutcome> {
  return actOnWindow(closeTool, request.stableId, deps);
}

export function run(argv: readonly string[]): Promise<number> {
  return runCli(argv, {
    tool: name,
    usage: USAGE,
    parse: parseArgs,
    execute: async (request) => report(name, await closeWindow(request), request.json),
  });
}

export const command: Command = { name, summary, run };
