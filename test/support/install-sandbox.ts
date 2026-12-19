import { spyOn } from "bun:test";
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { realInstallEnv, type Compositor, type ExecResult, type InstallEnv } from "../../src/install/env.ts";
import { sha256 } from "../../src/install/files.ts";

// An isolated desktop for test/install.test.ts: a temporary HOME with the
// owner's files, XDG_* (except the cache: a sibling of HOME) and PATH
// pointed at it and at the command doubles, a
// copy of the repository to install from, and a compositor that loads the
// installed config with the real `lua`. Nothing outside the temporary
// directory is read or written.

export const ROOT = join(import.meta.dir, "..", "..");
export const FIXTURES = join(import.meta.dir, "..", "fixtures", "install");
const SHIMS = join(import.meta.dir, "..", "shims", "bin");

export const HOST_LUA = [
  "-- Host layer: loaded last by hypr/hyprland.lua.",
  "hl.config({",
  "  input = { touchpad = { natural_scroll = true } },",
  "})",
  "",
].join("\n");
export const BINDINGS_LUA = 'o.bind("SUPER + RETURN", "Terminal", hl.dsp.exec_cmd("foot"))\n';
export const SHELL_JSON = `${JSON.stringify(
  {
    bar: { layout: { left: [{ id: "omarchy.menu" }], right: [{ id: "omarchy.clock", format: "HH:mm" }] } },
    disabledPlugins: ["omarchy.dock"],
    plugins: [{ id: "io.voxtype.settings" }, { id: "au.dock" }],
    version: 1,
  },
  null,
  2,
)}\n`;

/** Loads <config>/hypr/host.lua through test/fixtures/install/compositor.lua on every reload. */
export class LuaCompositor implements Compositor {
  reloads = 0;
  binds: string[] = [];
  /** Config errors the next check reports in addition to what the load found. */
  injectedErrors: string[] = [];
  private errors: string[] = [];
  private version: string | null = null;

  constructor(private readonly configHome: string) {}

  async reload(): Promise<ExecResult> {
    this.reloads += 1;
    const lua = Bun.spawn(["lua", join(FIXTURES, "compositor.lua"), this.configHome], {
      env: { ...process.env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(lua.stdout).text(), new Response(lua.stderr).text(), lua.exited]);
    if (code !== 0) throw new Error(`compositor.lua failed: ${err}`);
    const lines = out.split("\n").filter((line) => line !== "").map((line) => line.split("\t"));
    const values = (kind: string): string[] => lines.filter(([found]) => found === kind).map(([, value]) => value ?? "");
    this.errors = values("error");
    this.binds = values("bind");
    this.version = values("version")[0] ?? null;
    return { code: 0, stdout: "ok\n", stderr: "" };
  }

  async configErrors(): Promise<readonly string[]> {
    const errors = [...this.injectedErrors, ...this.errors];
    this.injectedErrors = [];
    return errors;
  }

  async moduleVersion(): Promise<string | null> {
    return this.version;
  }
}

export interface Sandbox {
  readonly root: string;
  readonly home: string;
  readonly cacheHome: string;
  readonly configHome: string;
  readonly state: string;
  readonly repo: string;
  readonly logs: { readonly shell: string; readonly tunnel: string; readonly notify: string };
  readonly compositor: LuaCompositor;
  readonly env: InstallEnv;
}

/** A repository to install from: this one, with stand-ins for the doctor and
 * tunnel commands. */
export function copyRepo(dst: string): string {
  for (const entry of ["src", "hypr", "config", "plugin", "skill", "package.json"]) {
    cpSync(join(ROOT, entry), join(dst, entry), { recursive: true });
  }
  symlinkSync(join(ROOT, "node_modules"), join(dst, "node_modules"));
  for (const stub of ["doctor.ts", "tunnel.ts"]) cpSync(join(FIXTURES, "commands", stub), join(dst, "src", "commands", stub));
  return dst;
}

const saved = new Map<string, string | undefined>();

/** Sets an environment variable until the sandbox is disposed. */
export function setEnv(name: string, value: string | undefined): void {
  if (!saved.has(name)) saved.set(name, process.env[name]);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

export function restoreEnv(): void {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  saved.clear();
}

export function sandbox(shellAnswers = '[{"match":["omarchy-shell","tandem","ping"],"stdout":"pong\\n"}]'): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "tandem-install-"));
  const home = join(root, "home");
  const cacheHome = join(root, "cache");
  const configHome = join(home, ".config");
  const logs = { shell: join(root, "shell.log"), tunnel: join(root, "tunnel.log"), notify: join(root, "notify.log") };
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("TANDEM_") || name.startsWith("FIXTURE_")) setEnv(name, undefined);
  }
  setEnv("HYPRLAND_INSTANCE_SIGNATURE", undefined);
  setEnv("HOME", home);
  setEnv("XDG_CONFIG_HOME", configHome);
  setEnv("XDG_STATE_HOME", join(home, ".local", "state"));
  // Child Bun processes derive their transpiler (`*.pile`) cache from
  // XDG_CACHE_HOME, falling back to `$HOME/.bun/install/cache` when it is
  // unset (plain non-login SSH). Pin it to a sibling of the fake HOME so
  // those caches never pollute the watched tree, and drop any inherited
  // override that would send them elsewhere. A test may still override
  // either via setEnv afterwards; dispose() restores both.
  setEnv("XDG_CACHE_HOME", cacheHome);
  setEnv("BUN_RUNTIME_TRANSPILER_CACHE_PATH", undefined);
  setEnv("XDG_RUNTIME_DIR", join(root, "run"));
  setEnv("PATH", [join(FIXTURES, "bin"), SHIMS, dirname(process.execPath), "/usr/bin", "/bin"].join(":"));
  writeFileSync(join(root, "shell-script.json"), shellAnswers);
  setEnv("TANDEM_SHIM_SCRIPT", join(root, "shell-script.json"));
  setEnv("TANDEM_SHIM_LOG", logs.shell);
  setEnv("FIXTURE_TUNNEL_LOG", logs.tunnel);
  setEnv("FIXTURE_NOTIFY_LOG", logs.notify);
  for (const [path, text] of [
    ["hypr/host.lua", HOST_LUA],
    ["hypr/bindings.lua", BINDINGS_LUA],
    ["omarchy/shell.json", SHELL_JSON],
  ] as const) {
    mkdirSync(dirname(join(configHome, path)), { recursive: true });
    writeFileSync(join(configHome, path), text);
  }
  const repo = copyRepo(join(root, "repo"));
  const compositor = new LuaCompositor(configHome);
  return {
    root,
    home,
    cacheHome,
    configHome,
    state: join(home, ".local", "state", "tandem"),
    repo,
    logs,
    compositor,
    env: { ...realInstallEnv(), repo, compositor },
  };
}

export function dispose(box: Sandbox): void {
  restoreEnv();
  rmSync(box.root, { recursive: true, force: true });
}

/** Every path under `dir` with its kind and content: equal snapshots mean an identical tree. */
export function snapshot(dir: string, skip: readonly string[] = []): string[] {
  const out: string[] = [];
  const walk = (at: string): void => {
    for (const name of readdirSync(at).sort()) {
      const path = join(at, name);
      if (skip.includes(path)) continue;
      const stat = lstatSync(path);
      const rel = relative(dir, path);
      if (stat.isSymbolicLink()) out.push(`${rel} -> ${readlinkSync(path)}`);
      else if (stat.isDirectory()) {
        out.push(`${rel}/`);
        walk(path);
      } else out.push(`${rel} ${(stat.mode & 0o777).toString(8)} ${sha256(readFileSync(path))}`);
    }
  };
  walk(dir);
  return out;
}

export interface Outcome {
  readonly code: number;
  readonly out: string[];
  readonly json: Record<string, unknown>;
}

export async function capture(run: () => Promise<number>): Promise<Outcome> {
  const out: string[] = [];
  const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => void out.push(args.join(" ")));
  const error = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const code = await run();
    const last = out.at(-1) ?? "{}";
    return { code, out, json: last.startsWith("{") ? JSON.parse(last) : {} };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

export function stepStatus(outcome: Outcome, step: string): string | undefined {
  const steps = outcome.json["steps"] as { step: string; status: string }[] | undefined;
  return steps?.find((entry) => entry.step === step)?.status;
}

export function managedLines(path: string): number {
  return readFileSync(path, "utf8").split("\n").filter((line) => line.includes("hypr.tandem")).length;
}
