import { existsSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ConfigError, loadConfig } from "../core/config.ts";
import { EXIT } from "../core/exit.ts";
import { PLUGIN_ID, type InstallEnv } from "./env.ts";
import { runDotfilesStatus, type DotfilesStatus } from "./extras.ts";
import { kindOf, removePath } from "./files.ts";
import { readManifest, type OwnedPath, type SavedCopy } from "./manifest.ts";
import { hasManagedLine, withoutManagedLine } from "./render.ts";
import type { Report } from "./report.ts";
import { disablePlugin } from "./shell-json.ts";
import { reloadAndCheck, StepFailure } from "./steps.ts";

// `tandem uninstall [--purge]`: removes what the manifest names, takes the
// managed line out of host.lua and the plugin out of shell.json, reloads,
// and checks host.lua against the copy saved before install.

export const INCONCLUSIVE = "INCONCLUSIVE: host.lua was edited by someone else";

function depth(path: string): number {
  return path.split("/").length;
}

/** Files and links first, then directories deepest first, each only while
 * it is still the kind install made; a directory goes only when empty. */
function removeOwned(owned: readonly OwnedPath[]): { removed: number; kept: string[] } {
  const ordered = [...owned].sort(
    (a, b) => Number(a.kind === "dir") - Number(b.kind === "dir") || depth(b.path) - depth(a.path),
  );
  let removed = 0;
  const kept: string[] = [];
  for (const entry of ordered) {
    const now = kindOf(entry.path);
    if (now === null) continue;
    if (now === entry.kind) removePath(entry.path, entry.kind);
    if (kindOf(entry.path) === null) removed += 1;
    else kept.push(entry.path);
  }
  return { removed, kept };
}

/** A host.lua that did not exist before install, and holds nothing but the
 * managed line, is deleted rather than left empty. */
function stripHost(path: string, saved: SavedCopy): boolean {
  if (!existsSync(path)) return false;
  const text = readFileSync(path, "utf8");
  if (!hasManagedLine(text)) return false;
  const stripped = withoutManagedLine(text);
  if (saved.copy === null && stripped === "") unlinkSync(path);
  else writeFileSync(path, stripped);
  return true;
}

function matchesCopy(path: string, saved: SavedCopy): boolean {
  const current = existsSync(path) ? readFileSync(path, "utf8") : null;
  if (saved.copy === null) return current === null;
  return existsSync(saved.copy) && current === readFileSync(saved.copy, "utf8");
}

function disableShellPlugin(path: string): boolean {
  if (!existsSync(path)) return false;
  const updated = disablePlugin(readFileSync(path, "utf8"), PLUGIN_ID);
  if (updated !== null) writeFileSync(path, updated);
  return updated !== null;
}

function tandemCommand(env: InstallEnv): string[] {
  return existsSync(env.paths.launcher)
    ? [env.paths.launcher]
    : [process.execPath, "run", join(env.repo, "src", "cli.ts")];
}

async function removeInstalled(env: InstallEnv, report: Report, fields: Record<string, unknown>): Promise<boolean> {
  const { paths } = env;
  const manifest = readManifest(paths.manifest);
  if (manifest === null) {
    report.begin("uninstall");
    report.done("skipped", "Tandem is not installed");
    return true;
  }
  let ok = true;
  report.begin("tunnel");
  if (existsSync(paths.tunnelRecord)) {
    const result = await env.exec([...tandemCommand(env), "tunnel", "remove", "--keep-record"]);
    ok = result.code === 0;
    report.done(ok ? "ok" : "failed", `tunnel remove --keep-record exited ${result.code} ${result.stderr.trim()}`.trim());
  } else {
    report.done("skipped", "no tunnel record");
  }

  report.begin("paths");
  const { removed, kept } = removeOwned(manifest.owned);
  report.done(kept.length === 0 ? "ok" : "warning", `removed ${removed} path(s)${kept.length === 0 ? "" : `; kept ${kept.join(", ")}`}`);

  report.begin("host.lua");
  report.done("ok", stripHost(paths.hostLua, manifest.host_lua) ? "managed line removed" : "no managed line");

  report.begin("shell.json");
  report.done("ok", disableShellPlugin(paths.shellJson) ? `${PLUGIN_ID} disabled` : `${PLUGIN_ID} was not enabled`);

  report.begin("hyprland");
  try {
    await reloadAndCheck(env.compositor);
    report.done("ok", "config errors: none");
  } catch (e) {
    if (!(e instanceof StepFailure)) throw e;
    ok = false;
    report.fail(e.message);
  }

  report.begin("verify");
  const clean = matchesCopy(paths.hostLua, manifest.host_lua);
  report.done(clean ? "ok" : "warning", clean ? "host.lua matches the copy saved before install" : INCONCLUSIVE);
  fields["host_lua"] = clean ? "clean" : "inconclusive";
  rmSync(paths.manifest);
  return ok;
}

async function dotfilesStatus(env: InstallEnv, report: Report): Promise<DotfilesStatus | null> {
  report.begin("dotfiles");
  let command: readonly string[];
  try {
    command = loadConfig().dotfiles.status_command;
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    report.done("warning", e.message);
    return null;
  }
  const status = await runDotfilesStatus(env, report, command);
  if (status !== null) report.say(status.output.trimEnd());
  return status;
}

export async function uninstall(env: InstallEnv, purge: boolean, report: Report): Promise<number> {
  const fields: Record<string, unknown> = { installed: existsSync(env.paths.manifest) };
  const ok = await removeInstalled(env, report, fields);
  const status = await dotfilesStatus(env, report);
  if (status !== null) fields["dotfiles"] = { exit_code: status.code, output: status.output };
  if (purge) {
    report.begin("purge");
    rmSync(env.paths.config, { force: true });
    removePath(dirname(env.paths.config), "dir");
    rmSync(env.paths.state, { recursive: true, force: true });
    report.done("ok", `removed ${env.paths.config} and ${env.paths.state}`);
  }
  return report.finish(ok ? EXIT.OK : EXIT.FAILURE, fields);
}
