import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { loadDecisionFile } from "../../src/core/config.ts";
import { escapeLuaString, targetlessExpression } from "../../src/hypr/dispatch.ts";
import { dispatch } from "../../src/hypr/ipc.ts";
import type { GuardedExpression } from "../../src/hypr/ipc.ts";
import { E2eError, within } from "./outcome.ts";
import type { FailCode } from "./outcome.ts";

// What the approval scenarios drive on the desktop: the owner-side functions
// through the call form recorded in hypr.json, the `tandem` and
// `omarchy-shell` programs found on PATH, and the fixture scripts. The guard,
// the fixture scripts and the step bound can be pointed elsewhere through
// TANDEM_E2E_* variables; by default they are the repository's own.

export const REPO_ROOT = join(import.meta.dir, "..", "..");

// C9: the slowest step a scenario waits on is a window opening (chromium's
// cold start, 15 s); no other step of this flow is slower.
const STEP_BOUND_MS = 15_000;

export interface Tools {
  readonly guard: string;
  readonly launch: string;
  readonly kill: string;
  readonly fixtureDir: string;
  readonly boundMs: number;
}

export function toolsFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): Tools {
  const pick = (name: string, fallback: string): string => {
    const value = env[name];
    return value === undefined || value === "" ? fallback : value;
  };
  const boundMs = Number(pick("TANDEM_E2E_BOUND_MS", String(STEP_BOUND_MS)));
  if (!Number.isSafeInteger(boundMs) || boundMs <= 0) {
    throw new E2eError("usage", "TANDEM_E2E_BOUND_MS must be a positive number of milliseconds");
  }
  return {
    guard: pick("TANDEM_E2E_GUARD", join(REPO_ROOT, "test", "live", "guard.sh")),
    launch: pick("TANDEM_E2E_LAUNCH", join(REPO_ROOT, "test", "fixtures", "launch.sh")),
    kill: pick("TANDEM_E2E_KILL", join(REPO_ROOT, "test", "fixtures", "kill.sh")),
    fixtureDir: pick("TANDEM_E2E_FIXTURE_DIR", join(REPO_ROOT, "spikes", "tmp", "fixtures")),
    boundMs,
  };
}

// The owner-side functions the approval scenarios call; the end-to-end suite
// (run.ts) also takes a window back. o.tandem_give is not here: it tags the
// owner's active window.
export const OWNER_FUNCTIONS = ["tandem_give_id", "tandem_approve", "tandem_deny", "tandem_stop", "tandem_resume"] as const;
export type OwnerFunction = (typeof OWNER_FUNCTIONS)[number] | "tandem_take_id";

export function callForm(): string {
  const decision = loadDecisionFile("hypr");
  if (typeof decision !== "object" || decision === null || !("call_form" in decision)) {
    throw new E2eError("usage", "hypr.json records no call_form");
  }
  const form = decision.call_form;
  if (typeof form !== "string" || !form.includes("<name>") || !form.includes("<args>")) {
    throw new E2eError("usage", "hypr.json call_form must hold <name> and <args>");
  }
  return form;
}

/** The dispatch that calls o.<name> with string arguments, each written
 * through the one Lua escaping function. */
export function ownerExpression(name: OwnerFunction, ...args: readonly string[]): GuardedExpression {
  const lua = callForm()
    .replace("<name>", () => name)
    .replace("<args>", () => args.map(escapeLuaString).join(", "));
  return targetlessExpression(lua);
}

export async function callOwner(name: OwnerFunction, ...args: readonly string[]): Promise<void> {
  const reply = await dispatch(ownerExpression(name, ...args));
  if (!reply.ok) throw new E2eError("owner_call", `o.${name} was rejected: ${reply.error}`);
}

/** A custom event; reading it back proves every earlier event was read. */
export async function sendEvent(name: string): Promise<void> {
  const reply = await dispatch(targetlessExpression(`hl.dsp.event(${escapeLuaString(name)})`));
  if (!reply.ok) throw new E2eError("marker", `the event ${name} was rejected: ${reply.error}`);
}

export interface Ran {
  readonly exit: number;
  readonly stdout: string;
}

export interface Running {
  readonly exited: Promise<Ran>;
  readonly done: () => boolean;
  kill(): void;
}

export function start(argv: readonly string[], env: Readonly<Record<string, string>> = {}): Running {
  const child = Bun.spawn([...argv], {
    env: { ...process.env, ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });
  let done = false;
  const exited = Promise.all([new Response(child.stdout).text(), child.exited]).then(([stdout, exit]) => {
    done = true;
    return { exit, stdout };
  });
  return { exited, done: () => done, kill: () => child.kill() };
}

/** Runs a command to its end. A bound is given for commands that have none
 * of their own; the fixture scripts and the guard bound themselves. */
export async function run(argv: readonly string[], boundMs?: number): Promise<Ran> {
  const running = start(argv);
  if (boundMs === undefined) return running.exited;
  try {
    return await within(running.exited, boundMs, "crash", argv.join(" "));
  } catch (e) {
    running.kill();
    throw e;
  }
}

export function jsonOf(ran: Ran, code: FailCode): Record<string, unknown> | unknown[] {
  const last = ran.stdout.trim().split("\n").at(-1) ?? "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(last);
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    throw new E2eError(code, `not one JSON line: ${JSON.stringify(last)}`);
  }
  if (typeof parsed !== "object" || parsed === null) throw new E2eError(code, `not a JSON object: ${last}`);
  return Array.isArray(parsed) ? parsed : { ...parsed };
}

export interface Fixture {
  readonly id: string;
  readonly stableId: string;
}

export async function launchFixture(tools: Tools, id: string): Promise<Fixture> {
  const ran = await run([tools.launch, "gtk4", "--id", id]);
  if (ran.exit !== 0) throw new E2eError("fixture", `launch.sh exited ${ran.exit} for ${id}`);
  const record = jsonOf(ran, "fixture");
  const stableId = Array.isArray(record) ? undefined : record["stableId"];
  if (typeof stableId !== "number" && typeof stableId !== "string") {
    throw new E2eError("fixture", `launch.sh reported no stableId for ${id}`);
  }
  return { id, stableId: String(stableId) };
}

export async function killFixtures(tools: Tools, which: { readonly id: string } | "all"): Promise<void> {
  const ran = await run(which === "all" ? [tools.kill, "--all"] : [tools.kill, "--id", which.id]);
  if (ran.exit !== 0) throw new E2eError("cleanup", `kill.sh exited ${ran.exit}`);
}

/** Ids of the fixtures launch.sh has recorded and kill.sh has not removed. */
export function fixtureRecords(tools: Tools): string[] {
  if (!existsSync(tools.fixtureDir)) return [];
  return readdirSync(tools.fixtureDir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.slice(0, -".json".length));
}
