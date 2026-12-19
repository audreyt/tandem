import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import pkg from "../../package.json";
import { tunnelPath } from "../core/config.ts";
import { configFile, runtimeDir, stateDir } from "../core/paths.ts";
import { runInCompositor } from "../hypr/dispatch.ts";
import { queryJson } from "../hypr/ipc.ts";

// Everything install and uninstall touch outside their own code: the paths
// (all derived from HOME, XDG_* and TANDEM_* at the edge), the programs they
// run, and the compositor they reload.

export const VERSION: string = pkg.version;
export const PLUGIN_ID = "au.tandem";

export interface ExecResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type Exec = (argv: readonly string[]) => Promise<ExecResult>;

export interface Compositor {
  reload(): Promise<ExecResult>;
  /** The non-empty entries of the compositor's config-error list (convention C5). */
  configErrors(): Promise<readonly string[]>;
  /** `o.tandem_version` as the running compositor holds it; null when unset. */
  moduleVersion(): Promise<string | null>;
}

export interface InstallPaths {
  readonly launcher: string;
  readonly pluginLink: string;
  readonly shellJson: string;
  readonly hostLua: string;
  readonly bindingsLua: string;
  readonly loader: string;
  readonly skillDir: string;
  readonly skillFile: string;
  readonly hook: string;
  readonly state: string;
  readonly runtime: string;
  readonly generatedLua: string;
  readonly generatedJson: string;
  readonly manifest: string;
  readonly hostCopy: string;
  readonly shellCopy: string;
  readonly contracts: string;
  readonly tunnelRecord: string;
  readonly tunnelSaved: string;
  readonly config: string;
}

export interface InstallEnv {
  readonly repo: string;
  readonly paths: InstallPaths;
  readonly which: (name: string) => string | null;
  readonly exec: Exec;
  readonly compositor: Compositor;
  /** Waits `ms` milliseconds; tests pass one that returns at once. */
  readonly pause: (ms: number) => Promise<void>;
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === "" ? undefined : value;
}

export function installPaths(): InstallPaths {
  const home = nonEmpty(process.env["HOME"]) ?? homedir();
  const configHome = nonEmpty(process.env["XDG_CONFIG_HOME"]) ?? join(home, ".config");
  const state = stateDir();
  const skillDir = join(home, ".agents", "skills", "tandem");
  const backups = join(state, "install-backup");
  return {
    launcher: join(home, ".local", "bin", "tandem"),
    pluginLink: join(configHome, "omarchy", "plugins", PLUGIN_ID),
    shellJson: join(configHome, "omarchy", "shell.json"),
    hostLua: join(configHome, "hypr", "host.lua"),
    bindingsLua: join(configHome, "hypr", "bindings.lua"),
    loader: join(configHome, "hypr", "tandem.lua"),
    skillDir,
    skillFile: join(skillDir, "SKILL.md"),
    hook: join(configHome, "omarchy", "hooks", "post-update.d", "tandem-contracts"),
    state,
    runtime: runtimeDir(),
    generatedLua: join(state, "generated.lua"),
    generatedJson: join(state, "generated.json"),
    manifest: join(state, "install-manifest.json"),
    hostCopy: join(backups, "host.lua"),
    shellCopy: join(backups, "shell.json"),
    contracts: join(state, "contracts.json"),
    tunnelRecord: tunnelPath(),
    tunnelSaved: join(state, "tunnel.saved.json"),
    config: configFile(),
  };
}

export const realExec: Exec = async (argv) => {
  let child;
  try {
    child = Bun.spawn([...argv], { env: { ...process.env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  } catch (e) {
    // A program that cannot start answers like a shell does: 127.
    if (!(e instanceof Error)) throw e;
    return { code: 127, stdout: "", stderr: `${argv[0] ?? ""}: ${e.message}` };
  }
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
};

function instanceDirCount(root: string): number {
  try {
    return readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).length;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw e;
  }
}

/** Convention C5: with HYPRLAND_INSTANCE_SIGNATURE unset the compositor is
 * the one `hyprctl -i 0` talks to. Compositors that have exited leave their
 * directories under <XDG_RUNTIME_DIR>/hypr, so when there are several the
 * live instance is pinned in the environment: every query install makes and
 * every program it runs (doctor, tunnel) then talks to that one. When
 * hyprctl cannot name it, nothing is pinned and the first query reports why. */
export async function pinInstance(exec: Exec): Promise<void> {
  if (nonEmpty(process.env["HYPRLAND_INSTANCE_SIGNATURE"]) !== undefined) return;
  const runtime = nonEmpty(process.env["XDG_RUNTIME_DIR"]);
  if (runtime === undefined || instanceDirCount(join(runtime, "hypr")) < 2) return;
  const result = await exec(["hyprctl", "-i", "0", "instances", "-j"]);
  if (result.code !== 0) return;
  let instances: unknown;
  try {
    instances = JSON.parse(result.stdout);
  } catch (e) {
    if (e instanceof SyntaxError) return;
    throw e;
  }
  const first: unknown = Array.isArray(instances) ? instances[0] : undefined;
  const signature = typeof first === "object" && first !== null ? (first as Record<string, unknown>)["instance"] : undefined;
  if (typeof signature === "string" && signature !== "") process.env["HYPRLAND_INSTANCE_SIGNATURE"] = signature;
}

function hyprctl(): string[] {
  return nonEmpty(process.env["HYPRLAND_INSTANCE_SIGNATURE"]) === undefined ? ["hyprctl", "-i", "0"] : ["hyprctl"];
}

export function realCompositor(exec: Exec): Compositor {
  return {
    reload: () => exec([...hyprctl(), "reload"]),
    async configErrors() {
      const reply = await queryJson("configerrors");
      if (!Array.isArray(reply)) throw new Error("the compositor's configerrors reply is not a list");
      return reply.filter((entry) => entry !== "").map((entry) => String(entry));
    },
    async moduleVersion() {
      const result = await runInCompositor("return o.tandem_version", { result: true });
      switch (result.status) {
        case "ok":
          return result.value === null ? null : String(result.value);
        case "error":
          throw new Error(`reading o.tandem_version failed: ${result.message}`);
        case "stale":
          throw new Error("reading o.tandem_version reported a stale target");
      }
    },
  };
}

export function realInstallEnv(): InstallEnv {
  return {
    repo: join(import.meta.dir, "..", ".."),
    paths: installPaths(),
    which: (name) => Bun.which(name, { PATH: process.env["PATH"] ?? "" }),
    exec: realExec,
    compositor: realCompositor(realExec),
    pause: (ms) => Bun.sleep(ms),
  };
}
