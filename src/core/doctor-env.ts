import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { runInCompositor } from "../hypr/dispatch.ts";
import type { CompositorValue } from "../hypr/dispatch.ts";
import { dispatch, queryJson, realSchedule } from "../hypr/ipc.ts";
import type { GuardedExpression, JsonQuery, Schedule } from "../hypr/ipc.ts";
import { stateDir } from "./paths.ts";

// What every doctor check returns, and the one seam through which checks
// reach the outside world. Tests replace any part of DoctorEnv; nothing in
// a check starts, stops or repairs anything.

export type CheckStatus = "ok" | "degraded" | "down" | "disabled" | "not_installed";

export interface Check {
  readonly name: string;
  readonly status: CheckStatus;
  readonly detail: string;
  /** Plain words; empty only when nothing needs doing. */
  readonly fix: string;
  /** A component version this check observed, compared by --contracts. */
  readonly version?: string;
}

export type RunResult =
  | { readonly found: false }
  | { readonly found: true; readonly code: number; readonly stdout: string; readonly stderr: string };

export interface DoctorEnv {
  /** Runs argv (never a shell string), bounded; `found: false` when the program is absent. */
  readonly run: (argv: readonly string[]) => Promise<RunResult>;
  readonly fetch: (url: string, init?: RequestInit) => Promise<Response>;
  readonly now: () => number;
  readonly home: string;
  readonly omarchyPath: string;
  /** The absolute tandem executable the compositor is asked to start. */
  readonly tandemBin: string;
  readonly helpersDir: string;
  readonly hyprQuery: (query: JsonQuery) => Promise<unknown>;
  readonly hyprDispatch: (expression: GuardedExpression) => Promise<unknown>;
  /** Evaluates a Lua body in the compositor and returns its value. */
  readonly compositorRead: (luaBody: string) => Promise<CompositorValue>;
  readonly schedule: Schedule;
}

const COMMAND_BOUND_MS = 5000;
const NOT_FOUND = 127;

async function runCommand(argv: readonly string[]): Promise<RunResult> {
  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = Bun.spawn([...argv], { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: COMMAND_BOUND_MS, env: { ...process.env } });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { found: false };
    throw e;
  }
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code === NOT_FOUND) return { found: false };
  return { found: true, code, stdout, stderr };
}

async function readInCompositor(luaBody: string): Promise<CompositorValue> {
  const result = await runInCompositor(luaBody, { result: true });
  switch (result.status) {
    case "ok":
      return result.value;
    case "error":
      throw new Error(result.message);
    case "stale":
      throw new Error("the compositor reported a stale target for a read that has none");
  }
}

const repoRoot = join(import.meta.dir, "..", "..");

// The installed launcher (generated.json paths.tandem) pins absolute bun, so
// the compositor can spawn it without bun on its PATH; the repo bin/tandem
// runs bare `bun`. Probing the repo bin would fail the spawn check on any
// machine where Hyprland's PATH lacks ~/.bun/bin. When generated.json names
// an absolute launcher it is returned as-is, even if missing on disk, so
// spawnCheck reports a broken install instead of probing the wrong file.
export function resolveTandemBin(
  state: string = stateDir(),
  fallback: string = realpathSync(join(repoRoot, "bin", "tandem")),
): string {
  let text: string;
  try {
    text = readFileSync(join(state, "generated.json"), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw e;
  }
  const paths = parseJsonObject(text)?.["paths"];
  if (typeof paths !== "object" || paths === null || Array.isArray(paths)) return fallback;
  const tandem = (paths as Record<string, unknown>)["tandem"];
  return typeof tandem === "string" && isAbsolute(tandem) ? tandem : fallback;
}

export function realDoctorEnv(): DoctorEnv {
  const omarchy = process.env["OMARCHY_PATH"];
  return {
    run: runCommand,
    fetch: (url, init) => fetch(url, { signal: AbortSignal.timeout(COMMAND_BOUND_MS), ...init }),
    now: () => performance.now(),
    home: homedir(),
    omarchyPath: omarchy !== undefined && omarchy !== "" ? omarchy : "/usr/share/omarchy",
    tandemBin: resolveTandemBin(),
    helpersDir: join(repoRoot, "helpers"),
    hyprQuery: (query) => queryJson(query),
    hyprDispatch: (expression) => dispatch(expression),
    compositorRead: readInCompositor,
    schedule: realSchedule,
  };
}

export function check(name: string, status: CheckStatus, detail: string, fix = ""): Check {
  return { name, status, detail, fix };
}

export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}

export function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch (e) {
    if (e instanceof SyntaxError) return undefined;
    throw e;
  }
}
