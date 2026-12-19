import { loadConfig } from "../core/config.ts";
import { EXIT } from "../core/exit.ts";
import { VERSION, type InstallEnv, type InstallPaths } from "./env.ts";
import { Changes, kindOf } from "./files.ts";
import { ownedPaths, readManifest, writeManifest } from "./manifest.ts";
import { restoreTunnel, runDotfilesStatus, writeConfig, type InstallOptions } from "./extras.ts";
import type { Report } from "./report.ts";
import {
  copySkill,
  enableShellPlugin,
  loadHyprModule,
  recordContracts,
  writeGenerated,
  writeHook,
  writeLauncher,
} from "./steps.ts";

// `tandem install`: the ten steps in order. Any failure up to step 8 puts
// every path back as this run found it, reloads the compositor when the run
// had touched its config, and exits 1.

/** The paths uninstall removes: Tandem's own files, and the directories this
 * run created to hold them, except the state directory and its parents,
 * which outlive an uninstall with the journal and audit log. */
function ownedBy(paths: InstallPaths, changes: Changes): string[] {
  const files = [
    paths.launcher,
    paths.generatedLua,
    paths.generatedJson,
    paths.pluginLink,
    paths.loader,
    paths.skillDir,
    paths.skillFile,
    paths.hook,
  ];
  const parents = changes
    .created()
    .filter((path) => kindOf(path) === "dir" && files.some((file) => file.startsWith(`${path}/`)))
    .filter((path) => path !== paths.state && !paths.state.startsWith(`${path}/`));
  return [...parents, ...files];
}

async function rollBack(env: InstallEnv, changes: Changes, reload: boolean, report: Report): Promise<void> {
  report.begin("rollback");
  const restored = changes.rollback();
  if (!reload) {
    report.done("ok", `restored ${restored} path(s)`);
    return;
  }
  const reloaded = await env.compositor.reload();
  const errors = await env.compositor.configErrors();
  const clean = reloaded.code === 0 && errors.length === 0;
  const detail = `restored ${restored} path(s); hyprctl reload exited ${reloaded.code}; config errors: ${errors.length === 0 ? "none" : errors.join("; ")}`;
  report.done(clean ? "ok" : "failed", detail);
}

export async function install(env: InstallEnv, options: InstallOptions, report: Report): Promise<number> {
  const config = loadConfig();
  const { paths } = env;
  const earlier = readManifest(paths.manifest);
  const changes = new Changes();
  let hyprTouched = false;
  try {
    report.begin("1 launcher");
    const tools = writeLauncher(env, changes);
    report.done("ok", paths.launcher);

    report.begin("2 generated");
    writeGenerated(env, changes, tools, config.key.quiet_s);
    report.done("ok", paths.generatedLua);

    report.begin("3 plugin");
    const shell = await enableShellPlugin(env, changes, tools, earlier?.shell_json ?? null);
    report.done("ok", "omarchy-shell tandem ping answered pong");

    report.begin("4 hyprland");
    hyprTouched = true;
    const hypr = await loadHyprModule(env, changes, earlier?.host_lua ?? null);
    report.done("ok", `config errors: none; o.tandem_version is ${VERSION}`);

    report.begin("5 skill");
    copySkill(env, changes);
    report.done("ok", paths.skillFile);

    report.begin("6 hook");
    writeHook(env, changes, tools);
    report.done("ok", paths.hook);

    report.begin("7 contracts");
    await recordContracts(env, changes);
    report.done("ok", paths.contracts);

    report.begin("8 config");
    const missing = writeConfig(env, changes, options, report);

    report.begin("9 dotfiles");
    const dotfiles = await runDotfilesStatus(env, report, loadConfig().dotfiles.status_command);
    if (dotfiles !== null && dotfiles.code !== 0) report.diagnostic(dotfiles.output);

    report.begin("10 tunnel");
    const tunnel = await restoreTunnel(env, report);

    writeManifest(paths.manifest, {
      version: VERSION,
      repo: env.repo,
      installed_at: new Date().toISOString(),
      owned: ownedPaths(earlier?.owned ?? [], ownedBy(paths, changes)),
      host_lua: hypr.host,
      shell_json: shell,
      bindings_lua_sha256: hypr.bindingsSha256,
      dotfiles_status_exit: dotfiles?.code ?? null,
      tunnel,
    });
    return report.finish(EXIT.OK, {
      manifest: paths.manifest,
      missing_keys: missing,
      dotfiles_status_exit: dotfiles?.code ?? null,
      tunnel,
    });
  } catch (e) {
    if (!(e instanceof Error)) throw e;
    report.fail(e.message);
    await rollBack(env, changes, hyprTouched, report);
    return report.finish(EXIT.FAILURE, { rolled_back: true });
  }
}
