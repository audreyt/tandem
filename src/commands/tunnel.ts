import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Command } from "../cli.ts";
import { ConfigError, loadConfig, tunnelPath, type TandemConfig } from "../core/config.ts";
import { EXIT, type ExitCode } from "../core/exit.ts";
import { ensureStateDir } from "../core/paths.ts";
import { probe, REAL_IO, waitForListener, type DeciderIO } from "../door/decider.ts";

export const name = "tunnel" as const;
export const summary = "Install or remove the SSH tunnel to the typed decider" as const;

const USAGE = [
  "usage: tandem tunnel install --host H --remote-port P [--local-port N] [--identity FILE] [--json]",
  "       tandem tunnel remove [--keep-record] [--json]",
].join("\n");

export const UNIT = "tandem-clef-tunnel.service";
export const SAVED_RECORD = "tunnel.saved.json";
const TEMPLATE = join(import.meta.dir, "..", "..", "units", `${UNIT}.in`);
const DEFAULT_LOCAL_PORT = 11438;
// The unit's ssh gives up connecting after ConnectTimeout=8; two seconds
// more cover authentication and the local listener opening.
export const LISTEN_BUDGET = { budgetMs: 10_000, everyMs: 250 } as const;
// The install probe is one request and only asks whether the server answers
// at all, so it waits far longer than a routing call's decider.timeout_ms:
// one choice request through the tunnel took 46-48 s when measured.
export const PROBE_TIMEOUT_MS = 60_000;
// An ssh destination ([user@]host), never an option, and nothing systemd
// would expand (%, $) or split on (whitespace, quotes).
const HOST = /^[A-Za-z0-9_][A-Za-z0-9_.@:-]*$/;
const SAFE_PATH = /^[A-Za-z0-9_./@+-]+$/;

export interface RunResult {
  readonly code: number;
  readonly stderr: string;
}

export interface TunnelEnv {
  readonly unitDir: string;
  readonly home: string;
  /** Runs `systemctl --user <args>`. */
  readonly systemctl: (args: readonly string[]) => Promise<RunResult>;
  readonly io: DeciderIO;
}

export interface InstallSpec {
  readonly host: string;
  readonly remotePort: number;
  readonly localPort: number;
  readonly identity: string | null;
}

/** <state>/tunnel.json; the config loader adds `endpoint` to decider.endpoints. */
export interface TunnelRecord {
  readonly unit: string;
  readonly endpoint: string;
  readonly host: string;
  readonly remote_port: number;
  readonly local_port: number;
  readonly identity: string | null;
}

class UsageError extends Error {}

export function systemEnv(): TunnelEnv {
  const configHome = process.env["XDG_CONFIG_HOME"] || join(homedir(), ".config");
  return {
    unitDir: join(configHome, "systemd", "user"),
    home: homedir(),
    systemctl: async (args) => {
      const child = Bun.spawn(["systemctl", "--user", ...args], { stdout: "ignore", stderr: "pipe", env: { ...process.env } });
      const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      return { code, stderr };
    },
    io: REAL_IO,
  };
}

export function renderUnit(template: string, spec: InstallSpec): string {
  const identity = spec.identity === null ? "" : ` -i ${spec.identity} -o IdentityAgent=none -o IdentitiesOnly=yes`;
  return template
    .replace(" @IDENTITY_OPTS@", identity)
    .replaceAll("@LOCAL_PORT@", String(spec.localPort))
    .replaceAll("@REMOTE_PORT@", String(spec.remotePort))
    .replaceAll("@HOST@", spec.host);
}

function writeAtomic(path: string, text: string, mode: number): void {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, text, { mode });
  renameSync(temp, path);
}

function parsePort(raw: string | undefined, flag: string, fallback?: number): number {
  if (raw === undefined && fallback !== undefined) return fallback;
  if (raw === undefined) throw new UsageError(`missing ${flag}`);
  const value = Number(raw);
  if (!/^\d{1,5}$/.test(raw) || value < 1 || value > 65535) throw new UsageError(`${flag} must be a port from 1 to 65535`);
  return value;
}

function parseIdentity(raw: string | undefined, home: string): string | null {
  if (raw === undefined) return null;
  const path = resolve(raw.startsWith("~/") ? join(home, raw.slice(2)) : raw);
  if (!SAFE_PATH.test(path)) throw new UsageError("--identity path may hold only letters, digits and _./@+-");
  if (!existsSync(path) || !statSync(path).isFile()) throw new UsageError(`--identity file not found: ${path}`);
  return path;
}

type Parsed =
  | { readonly action: "install"; readonly spec: InstallSpec; readonly json: boolean }
  | { readonly action: "remove"; readonly keepRecord: boolean; readonly json: boolean };

function parse(argv: readonly string[], home: string): Parsed {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: {
        host: { type: "string" },
        "remote-port": { type: "string" },
        "local-port": { type: "string" },
        identity: { type: "string" },
        "keep-record": { type: "boolean" },
        json: { type: "boolean" },
      },
    });
  } catch (e) {
    if (e instanceof TypeError) throw new UsageError(e.message);
    throw e;
  }
  const { values, positionals } = parsed;
  const json = values.json === true;
  if (positionals.length !== 1) throw new UsageError("expected one subcommand: install or remove");
  if (positionals[0] === "remove") {
    if ([values.host, values["remote-port"], values["local-port"], values.identity].some((v) => v !== undefined)) {
      throw new UsageError("remove takes only --keep-record and --json");
    }
    return { action: "remove", keepRecord: values["keep-record"] === true, json };
  }
  if (positionals[0] !== "install") throw new UsageError(`unknown tunnel subcommand: ${positionals[0]}`);
  if (values["keep-record"] !== undefined) throw new UsageError("--keep-record belongs to remove");
  const host = values.host;
  if (host === undefined || !HOST.test(host)) throw new UsageError("--host must be an ssh destination such as user@host");
  const spec: InstallSpec = {
    host,
    remotePort: parsePort(values["remote-port"], "--remote-port"),
    localPort: parsePort(values["local-port"], "--local-port", DEFAULT_LOCAL_PORT),
    identity: parseIdentity(values.identity, home),
  };
  return { action: "install", spec, json };
}

function report(json: boolean, code: ExitCode, result: Readonly<Record<string, unknown>>, text: string): ExitCode {
  if (code === EXIT.OK) {
    if (!json) console.log(text);
  } else {
    console.error(text);
  }
  if (json) console.log(JSON.stringify({ ok: code === EXIT.OK, ...result, ...(code === EXIT.OK ? {} : { code }) }));
  return code;
}

/** Stops and disables the unit (an absent unit is already down), deletes its file and reloads. */
async function takeDown(env: TunnelEnv): Promise<{ readonly unitFileRemoved: boolean; readonly reloaded: boolean }> {
  await env.systemctl(["disable", "--now", UNIT]);
  const unitFile = join(env.unitDir, UNIT);
  const unitFileRemoved = existsSync(unitFile);
  rmSync(unitFile, { force: true });
  const reload = await env.systemctl(["daemon-reload"]);
  return { unitFileRemoved, reloaded: reload.code === 0 };
}

type BringUpFailure = { readonly reason: string; readonly detail: string };

async function bringUp(endpoint: string, decider: TandemConfig["decider"], env: TunnelEnv): Promise<BringUpFailure | null> {
  for (const step of [["daemon-reload"], ["enable", "--now", UNIT]]) {
    const result = await env.systemctl(step);
    if (result.code !== 0) {
      return { reason: "systemctl_failed", detail: `systemctl --user ${step.join(" ")} failed: ${result.stderr.trim()}` };
    }
  }
  if (!(await waitForListener(endpoint, LISTEN_BUDGET, env.io))) {
    return { reason: "not_listening", detail: `nothing listens on ${endpoint}` };
  }
  const answer = await probe(endpoint, { settings: { ...decider, timeout_ms: PROBE_TIMEOUT_MS }, io: env.io });
  if (answer.available) return null;
  return { reason: `probe_${answer.reason}`, detail: `no System One answer through the tunnel: ${answer.reason}` };
}

async function install(spec: InstallSpec, env: TunnelEnv, json: boolean): Promise<ExitCode> {
  const decider = loadConfig().decider;
  // The server checks Host against its own loopback port (see decider hostOf).
  const endpoint = `http://127.0.0.1:${spec.localPort}/v1/systemone#host=127.0.0.1:${spec.remotePort}`;
  mkdirSync(env.unitDir, { recursive: true });
  writeAtomic(join(env.unitDir, UNIT), renderUnit(readFileSync(TEMPLATE, "utf8"), spec), 0o644);
  const failure = await bringUp(endpoint, decider, env);
  if (failure !== null) {
    await takeDown(env);
    rmSync(tunnelPath(), { force: true });
    return report(json, EXIT.UNSUPPORTED, { reason: failure.reason, error: failure.detail }, `${failure.detail}; the unit was removed`);
  }
  const record: TunnelRecord = {
    unit: UNIT,
    endpoint,
    host: spec.host,
    remote_port: spec.remotePort,
    local_port: spec.localPort,
    identity: spec.identity,
  };
  ensureStateDir();
  writeAtomic(tunnelPath(), `${JSON.stringify(record)}\n`, 0o600);
  return report(json, EXIT.OK, { ...record }, `${UNIT} is running; decider endpoint ${endpoint}`);
}

async function remove(keepRecord: boolean, env: TunnelEnv, json: boolean): Promise<ExitCode> {
  const down = await takeDown(env);
  const recordFile = tunnelPath();
  let record: "removed" | "kept" | "absent" = "absent";
  if (existsSync(recordFile)) {
    if (keepRecord) renameSync(recordFile, join(dirname(recordFile), SAVED_RECORD));
    else rmSync(recordFile);
    record = keepRecord ? "kept" : "removed";
  }
  const result = { unit: UNIT, unit_file_removed: down.unitFileRemoved, record };
  if (!down.reloaded) return report(json, EXIT.FAILURE, { ...result, error: "systemctl --user daemon-reload failed" }, "systemctl --user daemon-reload failed");
  return report(json, EXIT.OK, result, `${UNIT} removed; record ${record}`);
}

export async function run(argv: readonly string[], env: TunnelEnv = systemEnv()): Promise<number> {
  const json = argv.includes("--json");
  let parsed: Parsed;
  try {
    parsed = parse(argv, env.home);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    return report(json, EXIT.USAGE, { error: e.message }, `${e.message}\n${USAGE}`);
  }
  try {
    return parsed.action === "install" ? await install(parsed.spec, env, json) : await remove(parsed.keepRecord, env, json);
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    return report(json, EXIT.USAGE, { error: e.message }, e.message);
  }
}

export const command: Command = { name, summary, run };
