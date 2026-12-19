import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { run as installRun } from "../src/commands/install.ts";
import { run as uninstallRun } from "../src/commands/uninstall.ts";
import { pinInstance, VERSION, type ExecResult } from "../src/install/env.ts";
import { sha256 } from "../src/install/files.ts";
import { readManifest } from "../src/install/manifest.ts";
import { MANAGED_LINE } from "../src/install/render.ts";
import { INCONCLUSIVE } from "../src/install/uninstall.ts";
import {
  BINDINGS_LUA, capture, dispose, FIXTURES, HOST_LUA, managedLines, ROOT, sandbox, setEnv, SHELL_JSON, snapshot, stepStatus, type Sandbox,
} from "./support/install-sandbox.ts";

const TIMEOUT = 30_000;
const SEED = ["rex-drawer", "--session", "Drawer"];
const STATUS = [join(FIXTURES, "bin", "dotfiles-status")];

let box: Sandbox | undefined;
afterEach(() => { if (box !== undefined) dispose(box); box = undefined; });
const open = (shellAnswers?: string): Sandbox => (box = sandbox(shellAnswers));

const install = (b: Sandbox, ...argv: string[]) => capture(() => installRun(["--json", ...argv], b.env));
const uninstall = (b: Sandbox, ...argv: string[]) => capture(() => uninstallRun(["--json", ...argv], b.env));
const withOptions = (b: Sandbox) => install(b, "--drawer-seed", JSON.stringify(SEED), "--dotfiles-status", JSON.stringify(STATUS));
const read = (path: string): string => readFileSync(path, "utf8");

/** The sandbox's env, with a shell that answers the first `loading` pings as
 * one still loading the plugin, and pauses that return at once. */
function loadingShell(b: Sandbox, loading: number): { env: Sandbox["env"]; pauses: number[] } {
  const pauses: number[] = [];
  let left = loading;
  const exec = async (argv: readonly string[]): Promise<ExecResult> => {
    if (argv.slice(1).join(" ") !== "tandem ping" || left === 0) return b.env.exec(argv);
    left -= 1;
    return { code: 1, stdout: "", stderr: "Target not found.\n" };
  };
  return { env: { ...b.env, exec, pause: async (ms) => void pauses.push(ms) }, pauses };
}

async function spawn(argv: string[], extra: Record<string, string> = {}): Promise<{ code: number; stdout: string }> {
  const child = Bun.spawn(argv, { env: { ...process.env, ...extra }, stdout: "pipe", stderr: "pipe" });
  const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { code, stdout };
}

describe("tandem install", () => {
  test("runs the ten steps and leaves every artifact in place", async () => {
    const b = open();
    setEnv("FIXTURE_DOTFILES_EXIT", "2");
    const result = await withOptions(b);
    expect(result.code).toBe(0);
    const steps = (result.json["steps"] as { step: string; status: string }[]).map((s) => `${s.step}=${s.status}`);
    expect(steps).toEqual([
      "1 launcher=ok", "2 generated=ok", "3 plugin=ok", "4 hyprland=ok", "5 skill=ok",
      "6 hook=ok", "7 contracts=ok", "8 config=ok", "9 dotfiles=warning", "10 tunnel=skipped",
    ]);
    expect(result.json["dotfiles_status_exit"]).toBe(2);

    const paths = b.env.paths;
    expect(statSync(paths.launcher).mode & 0o777).toBe(0o755);
    expect(read(paths.launcher).split("\n")[0]).toBe("#!/bin/sh");
    const version = await spawn([paths.launcher, "version", "--json"]);
    expect(JSON.parse(version.stdout)).toEqual({ ok: true, version: VERSION });

    const shell = Bun.which("omarchy-shell", { PATH: process.env["PATH"] ?? "" });
    const fields = await spawn(["lua", "-e", `local g = dofile(os.getenv("G")) for _, v in ipairs({ g.paths.tandem, g.paths.omarchy_shell, g.runtime, g.quiet_s, g.tag_suffix, g.synthetic_fires, g.os_rename, g.version, g.binds.stop.chord, g.binds.talk.mode }) do print(tostring(v)) end`], { G: paths.generatedLua });
    expect(fields.stdout.split("\n").slice(0, 10)).toEqual([
      paths.launcher, shell ?? "", join(b.root, "run", "tandem"), "2", "", "false", "true", VERSION, "SUPER + CTRL + Escape", "hold",
    ]);
    expect(JSON.parse(read(paths.generatedJson))).toMatchObject({ version: VERSION, paths: { tandem: paths.launcher }, quiet_s: 2 });
    expect(await b.compositor.moduleVersion()).toBe(VERSION);
    expect(b.compositor.binds.filter((d) => d.startsWith("Tandem:")).length).toBeGreaterThanOrEqual(6);
    expect(b.compositor.reloads).toBe(1);

    expect(lstatSync(paths.pluginLink).isSymbolicLink()).toBe(true);
    expect(readlinkSync(paths.pluginLink)).toBe(join(b.repo, "plugin", "au.tandem"));
    const original = JSON.parse(SHELL_JSON);
    expect(JSON.parse(read(paths.shellJson))).toEqual({
      ...original,
      bar: { layout: { ...original.bar.layout, right: [...original.bar.layout.right, { id: "au.tandem" }] } },
    });
    const pings = read(b.logs.shell).trim().split("\n").map((line) => JSON.parse(line));
    expect(pings.map((call) => [call.cmd, ...call.argv])).toEqual([["omarchy-shell", "tandem", "ping"]]);

    expect(read(paths.hostLua)).toBe(`${HOST_LUA}${MANAGED_LINE}\n`);
    expect(managedLines(paths.hostLua)).toBe(1);
    expect(read(paths.bindingsLua)).toBe(BINDINGS_LUA);
    const manifest = readManifest(paths.manifest);
    expect(manifest?.bindings_lua_sha256).toBe(sha256(BINDINGS_LUA));
    expect(read(manifest?.host_lua.copy ?? "")).toBe(HOST_LUA);
    expect(read(manifest?.shell_json.copy ?? "")).toBe(SHELL_JSON);

    expect(lstatSync(paths.skillDir).isDirectory()).toBe(true);
    expect(read(paths.skillFile)).toBe(read(join(b.repo, "skill", "SKILL.md")));
    expect(statSync(paths.hook).mode & 0o777).toBe(0o755);
    expect(existsSync(paths.contracts)).toBe(true);
    const config = Bun.TOML.parse(read(paths.config)) as { drawer: { seed: string[] }; dotfiles: { status_command: string[] } };
    expect(config.drawer.seed).toEqual(SEED);
    expect(config.dotfiles.status_command).toEqual(STATUS);
  }, TIMEOUT);

  test("the post-update hook notifies only when doctor reports a broken contract", async () => {
    const b = open();
    expect((await install(b)).code).toBe(0);
    expect((await spawn(["sh", b.env.paths.hook])).code).toBe(0);
    expect(existsSync(b.logs.notify)).toBe(false);
    expect((await spawn(["sh", b.env.paths.hook], { FIXTURE_DOCTOR_BROKEN: "plugin,module" })).code).toBe(0);
    const [urgency, level, title, message] = read(b.logs.notify).trim().split("\n");
    expect([urgency, level, title]).toEqual(["-u", "normal", "Tandem"]);
    expect(message).toContain("plugin, module");
  }, TIMEOUT);

  test("a second install keeps one managed line, the first copies and an existing config.toml", async () => {
    const b = open();
    expect((await install(b)).code).toBe(0);
    const config = read(b.env.paths.config);
    const second = await withOptions(b);
    expect(second.code).toBe(0);
    expect(stepStatus(second, "8 config")).toBe("warning");
    expect(second.json["missing_keys"]).toEqual(["drawer.seed", "dotfiles.status_command"]);
    expect(read(b.env.paths.config)).toBe(config);
    expect(managedLines(b.env.paths.hostLua)).toBe(1);
    expect(read(b.env.paths.hostCopy)).toBe(HOST_LUA);
    expect(read(b.env.paths.shellJson).split('"au.tandem"').length).toBe(2);
  }, TIMEOUT);

  test("asks again while the shell is still loading the plugin", async () => {
    const b = open();
    const shell = loadingShell(b, 2);
    const result = await capture(() => installRun(["--json"], shell.env));
    expect(result.code).toBe(0);
    expect(stepStatus(result, "3 plugin")).toBe("ok");
    expect(shell.pauses).toEqual([100, 100]);
  }, TIMEOUT);

  test("keeps a linked host.lua a link and edits its target", async () => {
    const b = open();
    const layer = join(b.root, "layer-host.lua");
    renameSync(b.env.paths.hostLua, layer);
    symlinkSync(layer, b.env.paths.hostLua);
    expect((await install(b)).code).toBe(0);
    expect(lstatSync(b.env.paths.hostLua).isSymbolicLink()).toBe(true);
    expect(managedLines(layer)).toBe(1);
    expect((await uninstall(b)).code).toBe(0);
    expect(read(layer)).toBe(HOST_LUA);
  }, TIMEOUT);
});

describe("tandem install rolls back", () => {
  test.each([
    ["a module that raises", (text: string) => `error("broken")\n${text}`],
    ["a module with a syntax error", (text: string) => `local = \n${text}`],
    ["a module reporting another version", (text: string) => text.replace(`local VERSION = "${VERSION}"`, 'local VERSION = "9.9.9"')],
  ])("%s: exit 1, HOME as it was, compositor reloaded clean", async (_, edit) => {
    const b = open();
    const module = join(b.repo, "hypr", "tandem.lua");
    writeFileSync(module, edit(read(module)));
    const before = snapshot(b.home);
    const result = await withOptions(b);
    expect(result.code).toBe(1);
    expect(stepStatus(result, "4 hyprland")).toBe("failed");
    expect(stepStatus(result, "rollback")).toBe("ok");
    expect(snapshot(b.home)).toEqual(before);
    expect(read(b.env.paths.hostLua)).toBe(HOST_LUA);
    expect(existsSync(b.env.paths.launcher)).toBe(false);
    expect(b.compositor.reloads).toBe(2);
    expect(await b.compositor.configErrors()).toEqual([]);
    expect(await b.compositor.moduleVersion()).toBeNull();
  }, TIMEOUT);

  test("config errors after the reload", async () => {
    const b = open();
    const before = snapshot(b.home);
    b.compositor.injectedErrors = ["hyprland.lua:3: boom"];
    const result = await install(b);
    expect(result.code).toBe(1);
    expect(stepStatus(result, "4 hyprland")).toBe("failed");
    expect(snapshot(b.home)).toEqual(before);
    expect(b.compositor.reloads).toBe(2);
  }, TIMEOUT);

  test("a shell that never loads the plugin, after Omarchy's settle window", async () => {
    const b = open();
    const before = snapshot(b.home);
    const shell = loadingShell(b, Number.POSITIVE_INFINITY);
    const result = await capture(() => installRun(["--json"], shell.env));
    expect(result.code).toBe(1);
    expect(stepStatus(result, "3 plugin")).toBe("failed");
    expect(shell.pauses.length).toBe(49);
    expect(snapshot(b.home)).toEqual(before);
    expect(b.compositor.reloads).toBe(0);
  }, TIMEOUT);

  test("a shell that does not answer the ping, before touching Hyprland", async () => {
    const b = open("[]");
    const before = snapshot(b.home);
    const result = await install(b);
    expect(result.code).toBe(1);
    expect(stepStatus(result, "3 plugin")).toBe("failed");
    expect(snapshot(b.home)).toEqual(before);
    expect(b.compositor.reloads).toBe(0);
  }, TIMEOUT);
});

describe("tandem uninstall", () => {
  test("removes the manifest's paths and edits, keeps config, journal and audit", async () => {
    const b = open();
    const before = snapshot(b.home);
    expect((await withOptions(b)).code).toBe(0);
    const owned = readManifest(b.env.paths.manifest)?.owned ?? [];
    expect(owned.map((entry) => entry.path)).toContain(b.env.paths.launcher);
    mkdirSync(join(b.state, "journal"), { recursive: true });
    writeFileSync(join(b.state, "journal", "2026-12-18.ndjson"), "{}\n");
    writeFileSync(join(b.state, "audit.ndjson"), "{}\n");

    const result = await uninstall(b);
    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({ installed: true, host_lua: "clean", dotfiles: { exit_code: 0 } });
    expect((result.json["dotfiles"] as { output: string }).output).toContain("status: clean");
    for (const entry of owned) expect(existsSync(entry.path)).toBe(false);
    expect(read(b.env.paths.hostLua)).toBe(HOST_LUA);
    expect(read(b.env.paths.shellJson)).toBe(SHELL_JSON);
    expect(snapshot(b.home, [join(b.home, ".local"), join(b.configHome, "tandem")])).toEqual(before);
    const kept = [b.env.paths.config, join(b.state, "journal", "2026-12-18.ndjson"), join(b.state, "audit.ndjson")];
    expect(kept.filter((path) => !existsSync(path))).toEqual([]);
    expect(b.compositor.reloads).toBe(2);

    const again = await uninstall(b);
    expect(again.code).toBe(0);
    expect(again.json["installed"]).toBe(false);
    expect(b.compositor.reloads).toBe(2);
  }, TIMEOUT);

  test("--purge also deletes config, journal and audit", async () => {
    const b = open();
    expect((await withOptions(b)).code).toBe(0);
    writeFileSync(join(b.state, "audit.ndjson"), "{}\n");
    expect((await uninstall(b, "--purge")).code).toBe(0);
    expect(existsSync(b.env.paths.config)).toBe(false);
    expect(existsSync(b.state)).toBe(false);
  }, TIMEOUT);

  test("reports INCONCLUSIVE and keeps another edit of host.lua", async () => {
    const b = open();
    expect((await install(b)).code).toBe(0);
    appendFileSync(b.env.paths.hostLua, "-- owner edit\n");
    const result = await capture(() => uninstallRun([], b.env));
    expect(result.code).toBe(0);
    expect(result.out).toContain(`verify: warning - ${INCONCLUSIVE}`);
    expect(read(b.env.paths.hostLua)).toBe(`${HOST_LUA}-- owner edit\n`);
  }, TIMEOUT);

  test("takes the tunnel down keeping its record, and install brings it back", async () => {
    const b = open();
    expect((await install(b)).code).toBe(0);
    const record = { unit: "tandem-clef-tunnel.service", endpoint: "http://127.0.0.1:11438/v1/systemone", host: "clef@decider", remote_port: 11437, local_port: 11438, identity: "/keys/id_decider" };
    writeFileSync(b.env.paths.tunnelRecord, JSON.stringify(record));
    expect((await uninstall(b)).code).toBe(0);
    expect(existsSync(b.env.paths.tunnelRecord)).toBe(false);
    expect(existsSync(b.env.paths.tunnelSaved)).toBe(true);
    const reinstall = await install(b);
    expect(reinstall.code).toBe(0);
    expect(reinstall.json["tunnel"]).toBe("restored");
    const calls = read(b.logs.tunnel).trim().split("\n").map((line) => JSON.parse(line));
    expect(calls).toEqual([
      ["remove", "--keep-record"],
      ["install", "--host", "clef@decider", "--remote-port", "11437", "--local-port", "11438", "--identity", "/keys/id_decider"],
    ]);
    expect(JSON.parse(read(b.env.paths.tunnelRecord))).toMatchObject({ host: "clef@decider", local_port: 11438 });
  }, TIMEOUT);

  test("a tunnel that does not come back leaves the decider off and the install standing", async () => {
    const b = open();
    mkdirSync(b.state, { recursive: true });
    writeFileSync(b.env.paths.tunnelSaved, JSON.stringify({ host: "clef@decider", remote_port: 11437, local_port: 11438, identity: null }));
    setEnv("FIXTURE_TUNNEL_FAIL", "1");
    const result = await install(b);
    expect(result.code).toBe(0);
    expect(result.json["tunnel"]).toBe("failed");
    expect(stepStatus(result, "10 tunnel")).toBe("warning");
    expect(existsSync(b.env.paths.tunnelRecord)).toBe(false);
  }, TIMEOUT);
});

describe("arguments and source", () => {
  test.each([["not json"], ["[]"], ['[""]'], ['{"a":1}'], ["[1]"]])("--drawer-seed %s exits 2 and writes nothing", async (value) => {
    const b = open();
    const before = snapshot(b.home);
    expect((await install(b, "--drawer-seed", value)).code).toBe(2);
    expect(snapshot(b.home)).toEqual(before);
  });

  test("the CLI refuses flags it does not document and uninstalls nothing cleanly", async () => {
    const b = open();
    const before = snapshot(b.home);
    for (const flag of ["--dry-run", "--test-mode", "--fake"]) {
      expect((await spawn([join(ROOT, "bin", "tandem"), "install", flag])).code).toBe(2);
    }
    expect((await spawn([join(ROOT, "bin", "tandem"), "uninstall", "--json"])).code).toBe(0);
    expect(snapshot(b.home)).toEqual(before);
  }, TIMEOUT);

  test("without a signature, several instance directories pin the one hyprctl -i 0 names", async () => {
    const b = open();
    const calls: string[][] = [];
    const exec = async (argv: readonly string[]): Promise<ExecResult> => {
      calls.push([...argv]);
      return { code: 0, stdout: '[{"instance":"live_2"},{"instance":"other_3"}]', stderr: "" };
    };
    mkdirSync(join(b.root, "run", "hypr", "live_2"), { recursive: true });
    await pinInstance(exec);
    expect(calls).toEqual([]);
    expect(process.env["HYPRLAND_INSTANCE_SIGNATURE"]).toBeUndefined();
    mkdirSync(join(b.root, "run", "hypr", "exited_1"));
    await pinInstance(exec);
    expect(calls).toEqual([["hyprctl", "-i", "0", "instances", "-j"]]);
    expect(process.env["HYPRLAND_INSTANCE_SIGNATURE"]).toBe("live_2");
  });

  test("the installer source names no dotfiles tool", async () => {
    const sources = [...new Bun.Glob("src/install/*.ts").scanSync(ROOT), "src/commands/install.ts", "src/commands/uninstall.ts"];
    for (const file of sources) expect(read(join(ROOT, file))).not.toMatch(/chezmoi|yadm|\bstow\b|homeshick|dotbot|rcup/i);
  });
});

describe("install sandbox", () => {
  test("pins XDG_CACHE_HOME outside HOME even when the caller leaves it unset", async () => {
    const ambient = process.env["XDG_CACHE_HOME"];
    setEnv("XDG_CACHE_HOME", undefined);
    setEnv("BUN_RUNTIME_TRANSPILER_CACHE_PATH", undefined);
    const b = open();
    expect(b.cacheHome).toBe(join(b.root, "cache"));
    expect(process.env["XDG_CACHE_HOME"]).toBe(b.cacheHome);
    const before = snapshot(b.home);
    const version = await spawn(["bun", "run", join(ROOT, "src", "cli.ts"), "--version"]);
    expect(version.code).toBe(0);
    expect(version.stdout).toContain(VERSION);
    expect(snapshot(b.home)).toEqual(before);
    expect([...new Bun.Glob("**/*.pile").scanSync(b.cacheHome)].length).toBeGreaterThan(0);
    const root = b.root;
    dispose(b);
    box = undefined;
    expect(existsSync(root)).toBe(false);
    expect(process.env["XDG_CACHE_HOME"]).toBe(ambient);
  }, TIMEOUT);
});
