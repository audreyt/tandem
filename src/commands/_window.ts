import { loadConfig, loadDecisionFile } from "../core/config.ts";
import type { TandemConfig } from "../core/config.ts";
import { EXIT } from "../core/exit.ts";
import { digest } from "../core/journal.ts";
import { acquireLock } from "../core/lock.ts";
import { isHandedOver, ownerEntry, readOwned } from "../core/ownership.ts";
import { classify, snapshotFrom } from "../core/policy.ts";
import type { Ownership } from "../core/policy.ts";
import { mintRef, observeWorld } from "../core/target.ts";
import type { WindowRef } from "../core/target.ts";
import { loadHyprDecision } from "../hypr/decision.ts";
import type { IpcOptions } from "../hypr/ipc.ts";
import type { Point, Size } from "../hypr/window-ops.ts";
import type { HyprWindow } from "../hypr/windows.ts";
import { Attempt, settle } from "./_attempt.ts";
import type { Effect, ToolDeps, ToolOutcome } from "./_attempt.ts";

// What the window tools share: their argument forms, their output, and the
// one path from a stable id to a single dispatched action on that window.

export class UsageError extends Error {}

export function takeValue(rest: string[], flag: string): string {
  const value = rest.shift();
  // A flag where the value belongs (`--workspace --json`) means the value was left out.
  if (value === undefined || value.startsWith("--")) throw new UsageError(`${flag} needs a value`);
  return value;
}

function positive(text: string | undefined): number {
  const value = Number(text);
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export function parseSize(text: string): Size {
  const [, w, h] = /^(\d+)x(\d+)$/.exec(text) ?? [];
  const width = positive(w);
  const height = positive(h);
  if (width === 0 || height === 0) throw new UsageError(`--size takes WxH in pixels, not ${JSON.stringify(text)}`);
  return { width, height };
}

export function parsePos(text: string): Point {
  const [, x, y] = /^(-?\d+),(-?\d+)$/.exec(text) ?? [];
  const point = { x: Number(x), y: Number(y) };
  if (!Number.isSafeInteger(point.x) || !Number.isSafeInteger(point.y)) {
    throw new UsageError(`--pos takes X,Y in pixels, not ${JSON.stringify(text)}`);
  }
  return point;
}

export interface PlanContext {
  readonly config: TandemConfig;
  readonly ipc: IpcOptions;
}

export interface Plan {
  readonly lua: string;
  readonly effect: Effect;
  /** Runs once the effect is confirmed applied. */
  readonly applied?: (ref: WindowRef) => void;
}

export interface WindowTool {
  readonly tool: string;
  /** The standings this tool acts on; any other is refused with `refusal`. */
  readonly accepts: readonly Ownership[];
  readonly refusal: string;
  /** Runs once the action is allowed, before it is journalled. */
  plan(window: HyprWindow, context: PlanContext): Promise<Plan>;
}

function standing(window: HyprWindow, owned: boolean): Ownership {
  if (owned) return "owned";
  return isHandedOver(window, loadHyprDecision()) ? "handed_over" : "none";
}

export function actOnWindow(tool: WindowTool, stableId: string, deps: ToolDeps): Promise<ToolOutcome> {
  const attempt = new Attempt(tool.tool, digest(`${tool.tool} ${stableId}`).sha256);
  attempt.stableId = stableId;
  return settle(attempt, async () => {
    if (attempt.latch.stopped) return attempt.refuse(EXIT.STOPPED, "stopped");
    const config = loadConfig();
    const lock = acquireLock(`window:${stableId}`, `tandem ${tool.tool}`);
    try {
      const world = await observeWorld(deps.ipc);
      const window = world.windows.find((candidate) => candidate.stable_id === stableId);
      if (window === undefined) return attempt.refuse(EXIT.STALE_TARGET, "stale_target");
      const entry = ownerEntry(window, world, readOwned());
      const ref = entry ?? mintRef(window, world);
      if (ref === null) return attempt.refuse(EXIT.STALE_TARGET, "stale_target");
      const ownership = standing(window, entry !== null);
      const { pid, initial_class } = ref.fingerprint;
      attempt.target = { instance: ref.instance, stable_id: stableId, pid, initial_class, ownership };
      const verdict = classify(
        { kind: "tool", tool: tool.tool },
        { kind: "window", stable_id: stableId, classes: [window.class, window.initial_class], ownership },
        snapshotFrom(config, loadDecisionFile("binds"), []),
      );
      if (verdict.decision === "deny") return attempt.refuse(EXIT.REFUSED, verdict.rule);
      if (!tool.accepts.includes(ownership)) return attempt.refuse(EXIT.REFUSED, tool.refusal);
      if (verdict.decision === "confirm") {
        const payload = `${tool.tool} ${window.initial_class} window ${stableId}: ${window.title}`;
        const refused = await attempt.approve(`Tandem wants to ${tool.tool} a window`, payload, deps.approval);
        if (refused !== null) return refused;
      }
      const plan = await tool.plan(window, { config, ipc: deps.ipc });
      try {
        const outcome = await attempt.act(plan.lua, ref, plan.effect, deps.ipc);
        if (outcome.exit === EXIT.OK) plan.applied?.(ref);
        return outcome;
      } finally {
        plan.effect.event?.stream.close();
      }
    } finally {
      lock.release();
    }
  });
}

export function report(tool: string, outcome: ToolOutcome, json: boolean, extra: Readonly<Record<string, unknown>> = {}): number {
  const ok = outcome.exit === EXIT.OK;
  if (json) {
    console.log(JSON.stringify({ ok, tool, ...outcome, code: outcome.exit, ...extra }));
  } else if (ok) {
    console.log(outcome.stable_id ?? "");
  } else {
    console.error(`${tool}: ${outcome.error ?? "failed"}`);
  }
  return outcome.exit;
}

export interface ToolCli<T extends { readonly json: boolean }> {
  readonly tool: string;
  readonly usage: string;
  parse(argv: readonly string[]): T;
  execute(request: T): Promise<number>;
}

export async function runCli<T extends { readonly json: boolean }>(argv: readonly string[], cli: ToolCli<T>): Promise<number> {
  let request: T;
  try {
    request = cli.parse(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    console.error(`${e.message}\n${cli.usage}`);
    // Words after `--` belong to the program `open` starts, not to Tandem.
    const end = argv.indexOf("--");
    if ((end < 0 ? argv : argv.slice(0, end)).includes("--json")) console.log(JSON.stringify({ ok: false, tool: cli.tool, error: "usage", code: EXIT.USAGE }));
    return EXIT.USAGE;
  }
  return cli.execute(request);
}
