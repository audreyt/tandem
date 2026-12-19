import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PLUGIN_ID, VERSION, type Compositor, type ExecResult, type InstallEnv } from "./env.ts";
import { sha256, type Changes } from "./files.ts";
import type { SavedCopy } from "./manifest.ts";
import {
  buildGenerated,
  hasManagedLine,
  renderGeneratedJson,
  renderGeneratedLua,
  renderHook,
  renderLauncher,
  renderLoader,
  withManagedLine,
  withoutManagedLine,
} from "./render.ts";
import { defaultSection, disablePlugin, enablePlugin, isPluginEnabled } from "./shell-json.ts";

// Steps 1-7 of `tandem install`. Each records its changes in `changes`; a
// StepFailure (or any error) makes the caller roll all of them back.

export class StepFailure extends Error {}

export interface Tools {
  readonly omarchyShell: string;
  readonly notify: string;
}

/** The pre-install copy of a file edited in place. When the file already
 * carries Tandem's edit and an earlier run saved a copy, that copy stays. */
function saveCopy(
  changes: Changes,
  original: string,
  copyPath: string,
  pristine: string | null,
  earlier: SavedCopy | null,
): SavedCopy {
  if (earlier !== null && (earlier.copy === null || existsSync(earlier.copy))) return earlier;
  if (pristine === null) {
    changes.remove(copyPath);
    return { original, copy: null, sha256: null };
  }
  changes.write(copyPath, pristine, 0o600);
  return { original, copy: copyPath, sha256: sha256(pristine) };
}

export function writeLauncher(env: InstallEnv, changes: Changes): Tools {
  const bun = env.which("bun");
  const omarchyShell = env.which("omarchy-shell");
  if (bun === null) throw new StepFailure("bun is not on PATH");
  if (omarchyShell === null) throw new StepFailure("omarchy-shell is not on PATH");
  changes.write(env.paths.launcher, renderLauncher(bun, env.repo), 0o755);
  return { omarchyShell, notify: env.which("omarchy-notification-send") ?? "omarchy-notification-send" };
}

export function writeGenerated(env: InstallEnv, changes: Changes, tools: Tools, quietS: number): void {
  const { paths } = env;
  changes.ensureDir(paths.state, 0o700);
  const generated = buildGenerated({
    tandem: paths.launcher,
    omarchyShell: tools.omarchyShell,
    runtime: paths.runtime,
    quietS,
    version: VERSION,
  });
  changes.write(paths.generatedLua, renderGeneratedLua(generated), 0o600);
  changes.write(paths.generatedJson, renderGeneratedJson(generated), 0o600);
}

// The shell loads a newly linked plugin a moment after it sees the link and
// the shell.json entry (about 300 ms on the reference desktop); until then
// it answers that the IPC target is not found. The bound is the window
// Omarchy's own `omarchy bar put` gives the shell to settle: 50 x 100 ms.
const PING_INTERVAL_MS = 100;
const PING_ATTEMPTS = 50;

async function ping(env: InstallEnv, omarchyShell: string): Promise<ExecResult> {
  for (let attempt = 1; ; attempt += 1) {
    const result = await env.exec([omarchyShell, "tandem", "ping"]);
    const loading = result.code !== 0 && `${result.stdout}${result.stderr}`.includes("Target not found");
    if (!loading || attempt === PING_ATTEMPTS) return result;
    await env.pause(PING_INTERVAL_MS);
  }
}

export async function enableShellPlugin(
  env: InstallEnv,
  changes: Changes,
  tools: Tools,
  earlier: SavedCopy | null,
): Promise<SavedCopy> {
  const { paths } = env;
  const source = join(env.repo, "plugin", PLUGIN_ID);
  const pluginManifest = join(source, "manifest.json");
  if (!existsSync(pluginManifest)) throw new StepFailure(`${pluginManifest} is missing`);
  changes.link(paths.pluginLink, source);
  if (!existsSync(paths.shellJson)) {
    throw new StepFailure(`${paths.shellJson} is missing; run: omarchy refresh shell`);
  }
  const text = readFileSync(paths.shellJson, "utf8");
  const enabled = isPluginEnabled(text, PLUGIN_ID);
  const saved = saveCopy(
    changes,
    paths.shellJson,
    paths.shellCopy,
    disablePlugin(text, PLUGIN_ID) ?? text,
    enabled ? earlier : null,
  );
  const section = defaultSection(JSON.parse(readFileSync(pluginManifest, "utf8")));
  const updated = enablePlugin(text, PLUGIN_ID, section);
  if (updated !== null) changes.edit(paths.shellJson, updated);
  const answer = await ping(env, tools.omarchyShell);
  if (answer.code !== 0 || answer.stdout.trim() !== "pong") {
    const said = `${answer.stdout}${answer.stderr}`.trim();
    throw new StepFailure(
      `omarchy-shell tandem ping exited ${answer.code} answering ${JSON.stringify(said)}: the shell has not loaded ${PLUGIN_ID}`,
    );
  }
  return saved;
}

export async function reloadAndCheck(compositor: Compositor): Promise<void> {
  const reload = await compositor.reload();
  if (reload.code !== 0) throw new StepFailure(`hyprctl reload exited ${reload.code}: ${reload.stderr.trim()}`);
  const errors = await compositor.configErrors();
  if (errors.length > 0) throw new StepFailure(`the compositor reports config errors: ${errors.join("; ")}`);
}

export interface HyprRecord {
  readonly host: SavedCopy;
  readonly bindingsSha256: string | null;
}

export async function loadHyprModule(env: InstallEnv, changes: Changes, earlier: SavedCopy | null): Promise<HyprRecord> {
  const { paths } = env;
  changes.write(paths.loader, renderLoader(env.repo, paths.generatedLua), 0o644);
  const before = existsSync(paths.hostLua) ? readFileSync(paths.hostLua, "utf8") : null;
  const edited = before !== null && hasManagedLine(before);
  const host = saveCopy(
    changes,
    paths.hostLua,
    paths.hostCopy,
    before === null ? null : withoutManagedLine(before),
    edited ? earlier : null,
  );
  const bindingsSha256 = existsSync(paths.bindingsLua) ? sha256(readFileSync(paths.bindingsLua)) : null;
  if (!edited) changes.edit(paths.hostLua, withManagedLine(before ?? ""));
  await reloadAndCheck(env.compositor);
  // pcall in host.lua hides a load error; only the version read back proves the module ran.
  const version = await env.compositor.moduleVersion();
  if (version !== VERSION) {
    throw new StepFailure(`o.tandem_version is ${version ?? "unset"} after the reload, not ${VERSION}: the module did not load`);
  }
  return { host, bindingsSha256 };
}

export function copySkill(env: InstallEnv, changes: Changes): void {
  const source = join(env.repo, "skill", "SKILL.md");
  if (!existsSync(source)) throw new StepFailure(`${source} is missing`);
  changes.makeDir(env.paths.skillDir);
  changes.write(env.paths.skillFile, readFileSync(source), 0o644);
}

export function writeHook(env: InstallEnv, changes: Changes, tools: Tools): void {
  changes.write(env.paths.hook, renderHook(env.paths.launcher, tools.notify), 0o755);
}

function brokenChecks(stdout: string): string | null {
  try {
    const parsed: unknown = JSON.parse(stdout);
    const failing = (parsed as { contracts?: { failing?: unknown } } | null)?.contracts?.failing;
    return Array.isArray(failing) ? `broken checks: ${failing.join(", ")}` : null;
  } catch (e) {
    if (e instanceof SyntaxError) return null;
    throw e;
  }
}

export async function recordContracts(env: InstallEnv, changes: Changes): Promise<void> {
  const { paths } = env;
  changes.remember(paths.contracts);
  const result = await env.exec([paths.launcher, "doctor", "--contracts", "--json"]);
  if (result.code !== 0) {
    throw new StepFailure(
      `tandem doctor --contracts exited ${result.code}: ${brokenChecks(result.stdout) ?? result.stderr.trim()}`,
    );
  }
  if (!existsSync(paths.contracts)) throw new StepFailure(`tandem doctor --contracts wrote no ${paths.contracts}`);
}
