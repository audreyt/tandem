import { rmSync } from "node:fs";
import { join } from "node:path";
import type { Command } from "../cli.ts";
import { loadConfig, loadDecisionFile } from "../core/config.ts";
import { awaitWindow, ensureDrawerSeeded, launchSilently, shellCommand, shellQuote } from "../core/drawer.ts";
import type { FoundWindow } from "../core/drawer.ts";
import { EXIT } from "../core/exit.ts";
import { digest } from "../core/journal.ts";
import { acquireLock } from "../core/lock.ts";
import { recordOwned } from "../core/ownership.ts";
import { ensureDir, ensureRuntimeDir } from "../core/paths.ts";
import { classify, snapshotFrom } from "../core/policy.ts";
import { mintRef } from "../core/target.ts";
import { EventStream } from "../hypr/events.ts";
import { HyprError } from "../hypr/ipc.ts";
import type { Point, Size } from "../hypr/window-ops.ts";
import { Attempt, defaultDeps, settle, wasNotSent } from "./_attempt.ts";
import type { ToolDeps, ToolOutcome } from "./_attempt.ts";
import { UsageError, actOnWindow, parsePos, parseSize, report, runCli, takeValue } from "./_window.ts";
import { arrangeTool } from "./arrange.ts";

export const name = "open" as const;
export const summary = "Start a program on a workspace, unfocused, and own its window" as const;

const USAGE = "usage: tandem open [--label L] [--workspace W] [--float] [--size WxH] [--pos X,Y] [--json] -- <argv...>";

export interface OpenRequest {
  readonly label: string;
  readonly workspace: string | null;
  readonly float: boolean;
  readonly size: Size | null;
  readonly pos: Point | null;
  readonly argv: readonly string[];
  readonly json: boolean;
}

export function parseArgs(argv: readonly string[]): OpenRequest {
  const rest = [...argv];
  let request: OpenRequest = { label: "", workspace: null, float: false, size: null, pos: null, argv: [], json: false };
  for (let arg = rest.shift(); arg !== undefined; arg = rest.shift()) {
    if (arg === "--") {
      request = { ...request, argv: rest.splice(0) };
    } else if (arg === "--json") request = { ...request, json: true };
    else if (arg === "--float") request = { ...request, float: true };
    else if (arg === "--label") request = { ...request, label: takeValue(rest, arg) };
    else if (arg === "--workspace") request = { ...request, workspace: takeValue(rest, arg) };
    else if (arg === "--size") request = { ...request, size: parseSize(takeValue(rest, arg)) };
    else if (arg === "--pos") request = { ...request, pos: parsePos(takeValue(rest, arg)) };
    else if (arg.startsWith("-")) throw new UsageError(`unknown flag: ${arg}`);
    else throw new UsageError(`the program goes after --: ${arg}`);
  }
  if (request.label === "seat") throw new UsageError(`--label seat is not allowed: "seat" is reserved for the second seat`);
  if (request.argv.length === 0) throw new UsageError("a program to open is required after --");
  return request;
}

// C11: a window on a hidden workspace is capturable only with this rule
// when the capture spike measured that it needs it.
function needsRenderUnfocused(): boolean {
  const capture = loadDecisionFile("capture");
  return typeof capture === "object" && capture !== null && (capture as Record<string, unknown>)["needs_render_unfocused"] === true;
}

/** The R5 launch: the program leads a session of its own whose id it writes
 * to `pidFile` before it starts, in the caller's directory and PATH. */
export function launchCommand(argv: readonly string[], pidFile: string): string {
  const path = process.env["PATH"];
  const env = path === undefined ? "" : `export PATH=${shellQuote(path)} && `;
  const inner = `echo $$ >${shellQuote(pidFile)}; cd ${shellQuote(process.cwd())} && ${env}exec ${shellCommand(argv)}`;
  return `setsid bash -c ${shellQuote(inner)}`;
}

async function launch(attempt: Attempt, request: OpenRequest, workspace: string, deps: ToolDeps): Promise<ToolOutcome> {
  const { processes } = deps;
  const stream = await EventStream.connect(deps.ipc);
  const pidFile = join(ensureDir(join(ensureRuntimeDir(), "open")), `${crypto.randomUUID()}.pid`);
  try {
    const started = attempt.begin();
    if ("stopped" in started) return started.stopped;
    const { actionId } = started;
    try {
      await launchSilently(
        {
          command: launchCommand(request.argv, pidFile),
          workspace,
          float: request.float,
          noInitialFocus: true,
          renderUnfocused: needsRenderUnfocused(),
          ...(request.size === null ? {} : { size: request.size }),
        },
        deps.ipc,
      );
    } catch (e) {
      if (!(e instanceof HyprError)) throw e;
      if (wasNotSent(e)) return attempt.end(actionId, "action.not_applied", e.exitCode, e.code);
    }
    let found: FoundWindow;
    try {
      found = await awaitWindow(
        stream,
        (window) => {
          const root = processes.launchedRoot(pidFile);
          return root !== null && processes.descends(window.pid, root);
        },
        deps.ipc,
      );
    } catch (e) {
      if (!(e instanceof HyprError)) throw e;
      const root = processes.launchedRoot(pidFile);
      if (root !== null) processes.killGroup(root);
      return attempt.end(actionId, "action.not_applied", e.exitCode, e.code);
    }
    const ref = mintRef(found.window, found.world);
    if (ref === null) return attempt.end(actionId, "action.not_applied", EXIT.STALE_TARGET, "stale_target");
    recordOwned(ref, request.label);
    attempt.stableId = ref.stable_id;
    const { pid, initial_class } = ref.fingerprint;
    attempt.target = { instance: ref.instance, stable_id: ref.stable_id, pid, initial_class, ownership: "owned", workspace };
    return attempt.end(actionId, "action.applied", EXIT.OK, null);
  } finally {
    stream.close();
    rmSync(pidFile, { force: true });
  }
}

export function openWindow(request: OpenRequest, deps: ToolDeps = defaultDeps): Promise<ToolOutcome> {
  const command = shellCommand(request.argv);
  const attempt = new Attempt("open", digest(command).sha256);
  return settle(attempt, async () => {
    if (attempt.latch.stopped) return attempt.refuse(EXIT.STOPPED, "stopped");
    const config = loadConfig();
    const workspace = request.workspace ?? config.drawer.workspace;
    attempt.target = { workspace };
    let opened: ToolOutcome;
    // Held while the drawer rule runs, so two opens cannot both seed it.
    const lock = acquireLock(`workspace:${workspace}`, "tandem open");
    try {
      const verdict = classify({ kind: "tool", tool: "open" }, { kind: "none" }, snapshotFrom(config, loadDecisionFile("binds"), []));
      if (verdict.decision === "deny") return attempt.refuse(EXIT.REFUSED, verdict.rule);
      if (verdict.decision === "confirm") {
        const refused = await attempt.approve("Tandem wants to open a program", `open on ${workspace}: ${command}`, deps.approval);
        if (refused !== null) return refused;
      }
      await ensureDrawerSeeded(workspace, config.drawer, deps.ipc);
      opened = await launch(attempt, request, workspace, deps);
    } finally {
      lock.release();
    }
    if (opened.exit !== EXIT.OK || opened.stable_id === null || request.pos === null) return opened;
    return actOnWindow(arrangeTool({ pos: request.pos }, "open"), opened.stable_id, deps);
  });
}

export function run(argv: readonly string[]): Promise<number> {
  return runCli(argv, {
    tool: name,
    usage: USAGE,
    parse: parseArgs,
    execute: async (request) => report(name, await openWindow(request), request.json, { label: request.label }),
  });
}

export const command: Command = { name, summary, run };
