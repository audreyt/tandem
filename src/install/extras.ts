import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ExecResult, InstallEnv } from "./env.ts";
import type { Changes } from "./files.ts";
import { missingRecommendedKeys, renderConfig } from "./render.ts";
import type { Report } from "./report.ts";

// Steps 8-10 of `tandem install`, and the dotfiles status run that uninstall
// shares. None of these fails the install: each reports and moves on.

export interface InstallOptions {
  readonly drawerSeed: readonly string[] | null;
  readonly dotfilesStatus: readonly string[] | null;
}

/** Creates config.toml from the options, or leaves an existing one alone and
 * returns the recommended keys it lacks. */
export function writeConfig(env: InstallEnv, changes: Changes, options: InstallOptions, report: Report): string[] {
  const file = env.paths.config;
  if (!existsSync(file)) {
    changes.ensureDir(dirname(file), 0o700);
    changes.write(file, renderConfig(options.drawerSeed, options.dotfilesStatus), 0o600);
    report.done("ok", `created ${file}`);
    return [];
  }
  const missing = missingRecommendedKeys(readFileSync(file, "utf8"));
  if (missing.length === 0) report.done("ok", `kept ${file}`);
  else report.done("warning", `kept ${file} unchanged; it lacks the recommended key(s) ${missing.join(", ")}`);
  return missing;
}

export interface DotfilesStatus {
  readonly code: number;
  readonly output: string;
}

/** Exit 2 means a file needs the owner's decision: it is reported, never acted on. */
export async function runDotfilesStatus(
  env: InstallEnv,
  report: Report,
  command: readonly string[],
): Promise<DotfilesStatus | null> {
  if (command.length === 0) {
    report.done("skipped", "dotfiles.status_command is not configured");
    return null;
  }
  const result: ExecResult = await env.exec(command);
  const output = `${result.stdout}${result.stderr}`;
  if (result.code === 0) report.done("ok", "exit 0");
  else if (result.code === 2) report.done("warning", "exit 2: a file needs the owner's decision; Tandem did not act on it");
  else report.done("warning", `exit ${result.code}`);
  return { code: result.code, output };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

export function savedTunnelArgs(text: string): string[] | null {
  let record: unknown;
  try {
    record = JSON.parse(text);
  } catch (e) {
    if (e instanceof SyntaxError) return null;
    throw e;
  }
  if (!isRecord(record)) return null;
  const { host, remote_port: remote, local_port: local, identity } = record;
  if (typeof host !== "string" || !isPort(remote) || !isPort(local)) return null;
  if (identity !== undefined && identity !== null && typeof identity !== "string") return null;
  const args = ["--host", host, "--remote-port", String(remote), "--local-port", String(local)];
  return typeof identity === "string" ? [...args, "--identity", identity] : args;
}

export type TunnelOutcome = "restored" | "failed" | "absent";

/** The tunnel's own probe decides; when it fails the decider stays off. */
export async function restoreTunnel(env: InstallEnv, report: Report): Promise<TunnelOutcome> {
  const { paths } = env;
  if (!existsSync(paths.tunnelSaved)) {
    report.done("skipped", "no saved tunnel record");
    return "absent";
  }
  const args = savedTunnelArgs(readFileSync(paths.tunnelSaved, "utf8"));
  if (args === null) {
    report.done("warning", `${paths.tunnelSaved} is not a tunnel record; the decider stays off`);
    return "failed";
  }
  const result = await env.exec([paths.launcher, "tunnel", "install", ...args]);
  if (result.code === 0) {
    report.done("ok", "tunnel installed again from the saved record");
    return "restored";
  }
  const reason = result.stderr.trim().split("\n").at(-1) ?? "";
  report.done("warning", `tunnel install exited ${result.code}; the decider stays off: ${reason}`);
  return "failed";
}
