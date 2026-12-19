// allow: SIZE_OK — install/remove contract plus the systemEnv child-env regression share this one sandbox fixture.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import { EXIT } from "../src/core/exit.ts";
import { REAL_IO } from "../src/door/decider.ts";
import { LISTEN_BUDGET, run, SAVED_RECORD, UNIT, type RunResult, type TunnelEnv } from "../src/commands/tunnel.ts";
import { manualTimers, type ManualTimers } from "./support/manual-timers.ts";
import { answering, refusedEndpoint, serveSystemOne, stopDoubles } from "./support/systemone-double.ts";

const repoRoot = join(import.meta.dir, "..");
const HOST = "tunnel@example.invalid";
const ENV_KEYS = ["TANDEM_STATE_DIR", "TANDEM_CONFIG", "TANDEM_DECIDER_ENDPOINTS", "TANDEM_DECIDER_ENABLED"] as const;

let root = "";
let saved: Record<string, string | undefined> = {};
let stdout: string[] = [];
const restores: (() => void)[] = [];

interface Harness {
  readonly env: TunnelEnv;
  readonly timers: ManualTimers;
  readonly calls: (readonly string[])[];
}

function harness(fail: (args: readonly string[]) => RunResult | undefined = () => undefined): Harness {
  const timers = manualTimers();
  const calls: (readonly string[])[] = [];
  const env: TunnelEnv = {
    unitDir: join(root, "systemd", "user"),
    home: join(root, "home"),
    systemctl: async (args) => {
      calls.push(args);
      return fail(args) ?? { code: 0, stderr: "" };
    },
    io: { ...REAL_IO, schedule: timers.schedule },
  };
  return { env, timers, calls };
}

const unitFile = (): string => join(root, "systemd", "user", UNIT);
const record = (): string => join(root, "state", "tunnel.json");
const lastJson = (): Record<string, unknown> => JSON.parse(stdout.at(-1) ?? "{}") as Record<string, unknown>;
const execStart = (): string => readFileSync(unitFile(), "utf8").split("\n").find((line) => line.startsWith("ExecStart=")) ?? "";

function forwardArgs(port: number): string {
  return `-o BatchMode=yes -o ConnectTimeout=8 -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes -L 127.0.0.1:${port}:127.0.0.1:18089 ${HOST}`;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tandem-tunnel-"));
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  process.env["TANDEM_STATE_DIR"] = join(root, "state");
  process.env["TANDEM_CONFIG"] = join(root, "config");
  stdout = [];
  const log = spyOn(console, "log").mockImplementation((line: unknown) => void stdout.push(String(line)));
  const error = spyOn(console, "error").mockImplementation(() => {});
  restores.push(() => log.mockRestore(), () => error.mockRestore());
});

afterEach(() => {
  for (const restore of restores.splice(0)) restore();
  stopDoubles();
  for (const key of ENV_KEYS) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe("tunnel install", () => {
  test("renders, starts, probes with one POST, records, and the config loader uses the endpoint", async () => {
    const server = serveSystemOne(answering({ probe: 0.9, none: 0.1 }));
    const { env, calls } = harness();
    const code = await run(["install", "--host", HOST, "--remote-port", "18089", "--local-port", String(server.port), "--json"], env);
    expect(code).toBe(EXIT.OK);
    expect(execStart()).toBe(`ExecStart=/usr/bin/ssh -NT ${forwardArgs(server.port)}`);
    expect(readFileSync(unitFile(), "utf8")).toMatch(/^Restart=always$[\s\S]*^RestartSec=10s$[\s\S]*^WantedBy=default\.target$/m);
    expect(calls).toEqual([["daemon-reload"], ["enable", "--now", UNIT]]);
    expect(server.bodies).toHaveLength(1);
    expect(server.hosts).toEqual(["127.0.0.1:18089"]);
    const endpoint = `${server.endpoint}#host=127.0.0.1:18089`;
    const expected = {
      unit: UNIT,
      endpoint,
      host: HOST,
      remote_port: 18089,
      local_port: server.port,
      identity: null,
    };
    expect(JSON.parse(readFileSync(record(), "utf8"))).toEqual(expected);
    expect(lastJson()).toEqual({ ok: true, ...expected });
    expect(loadConfig().decider.endpoints).toContain(endpoint);
  });

  test("--identity expands ~/ and pins that key alone", async () => {
    const key = join(root, "home", "keys", "id_test");
    mkdirSync(join(root, "home", "keys"), { recursive: true });
    writeFileSync(key, "not a key\n");
    const server = serveSystemOne(answering({ probe: 0.9 }));
    const { env } = harness();
    const argv = ["install", "--host", HOST, "--remote-port", "18089", "--local-port", String(server.port), "--identity", "~/keys/id_test"];
    expect(await run(argv, env)).toBe(EXIT.OK);
    expect(execStart()).toBe(
      `ExecStart=/usr/bin/ssh -NT -i ${key} -o IdentityAgent=none -o IdentitiesOnly=yes ${forwardArgs(server.port)}`,
    );
    expect(JSON.parse(readFileSync(record(), "utf8"))).toMatchObject({ identity: key });
    expect(readFileSync(key, "utf8")).toBe("not a key\n");
  });

  test("a failed POST removes the unit, writes no record and exits 7", async () => {
    mkdirSync(join(root, "state"), { recursive: true });
    writeFileSync(record(), JSON.stringify({ endpoint: "http://127.0.0.1:1/v1/systemone" }));
    const server = serveSystemOne(() => new Response("no", { status: 502 }));
    const { env, calls } = harness();
    const code = await run(["install", "--host", HOST, "--remote-port", "18089", "--local-port", String(server.port), "--json"], env);
    expect(code).toBe(EXIT.UNSUPPORTED);
    expect(lastJson()).toMatchObject({ ok: false, reason: "probe_http_status", code: EXIT.UNSUPPORTED });
    expect(existsSync(unitFile())).toBe(false);
    expect(existsSync(record())).toBe(false);
    expect(calls).toEqual([["daemon-reload"], ["enable", "--now", UNIT], ["disable", "--now", UNIT], ["daemon-reload"]]);
  });

  test("a failed systemctl start removes the unit before any POST", async () => {
    const server = serveSystemOne(answering({ probe: 0.9 }));
    const { env, calls } = harness((args) => (args[0] === "enable" ? { code: 1, stderr: "Failed to start" } : undefined));
    const code = await run(["install", "--host", HOST, "--remote-port", "18089", "--local-port", String(server.port), "--json"], env);
    expect(code).toBe(EXIT.UNSUPPORTED);
    expect(lastJson()).toMatchObject({ reason: "systemctl_failed" });
    expect(server.bodies).toEqual([]);
    expect(existsSync(unitFile())).toBe(false);
    expect(calls.at(-2)).toEqual(["disable", "--now", UNIT]);
    expect(calls.at(-1)).toEqual(["daemon-reload"]);
  });

  test("a forward that never listens gives up after its budget (injected clock)", async () => {
    const { port } = refusedEndpoint();
    const { env, timers } = harness();
    const pending = run(["install", "--host", HOST, "--remote-port", "18089", "--local-port", String(port), "--json"], env);
    await timers.when(() => timers.pending.some((timer) => timer.ms === LISTEN_BUDGET.everyMs));
    timers.fireOnly(LISTEN_BUDGET.budgetMs);
    expect(await pending).toBe(EXIT.UNSUPPORTED);
    expect(lastJson()).toMatchObject({ reason: "not_listening" });
    expect(existsSync(unitFile())).toBe(false);
    expect(existsSync(record())).toBe(false);
  });

  test.each([
    [["install", "--remote-port", "18089"]],
    [["install", "--host", "-oProxyCommand=sh", "--remote-port", "18089"]],
    [["install", "--host", "a b", "--remote-port", "18089"]],
    [["install", "--host", "h%n", "--remote-port", "18089"]],
    [["install", "--host", "h\nExecStartPre=/bin/true", "--remote-port", "18089"]],
    [["install", "--host", HOST]],
    [["install", "--host", HOST, "--remote-port", "0"]],
    [["install", "--host", HOST, "--remote-port", "65536"]],
    [["install", "--host", HOST, "--remote-port", "80x"]],
    [["install", "--host", HOST, "--remote-port", "18089", "--local-port", "-1"]],
    [["install", "--host", HOST, "--remote-port", "18089", "--identity", "~/missing"]],
    [["install", "--host", HOST, "--remote-port", "18089", "--keep-record"]],
    [["install", "--host", HOST, "--remote-port", "18089", "--bogus"]],
    [["remove", "--host", HOST]],
    // The flag's value is missing, so `--json` (appended below) is in its place.
    [["install", "--host"]],
    [["install", "--host", HOST, "--remote-port"]],
    [["install", "--host", HOST, "--remote-port", "18089", "--local-port"]],
    [["install", "--host", HOST, "--remote-port", "18089", "--identity"]],
    [["restart"]],
    [[]],
  ])("usage error %j exits 2 and touches nothing", async (argv) => {
    const { env, calls } = harness();
    expect(await run([...argv, "--json"], env)).toBe(EXIT.USAGE);
    expect(lastJson()).toMatchObject({ ok: false, code: EXIT.USAGE });
    expect(calls).toEqual([]);
    expect(existsSync(join(root, "systemd"))).toBe(false);
  });
});

describe("tunnel remove", () => {
  function installed(): string {
    mkdirSync(join(root, "systemd", "user"), { recursive: true });
    writeFileSync(unitFile(), "[Unit]\n");
    mkdirSync(join(root, "state"), { recursive: true });
    const text = `${JSON.stringify({ unit: UNIT, endpoint: "http://127.0.0.1:11438/v1/systemone" })}\n`;
    writeFileSync(record(), text);
    return text;
  }

  test("stops, disables and deletes the unit and the record", async () => {
    installed();
    const { env, calls } = harness();
    expect(await run(["remove", "--json"], env)).toBe(EXIT.OK);
    expect(calls).toEqual([["disable", "--now", UNIT], ["daemon-reload"]]);
    expect(existsSync(unitFile())).toBe(false);
    expect(readdirSync(join(root, "state"))).toEqual([]);
    expect(lastJson()).toEqual({ ok: true, unit: UNIT, unit_file_removed: true, record: "removed" });
  });

  test("--keep-record moves the record to tunnel.saved.json", async () => {
    const text = installed();
    const { env } = harness();
    expect(await run(["remove", "--keep-record", "--json"], env)).toBe(EXIT.OK);
    expect(existsSync(record())).toBe(false);
    expect(readFileSync(join(root, "state", SAVED_RECORD), "utf8")).toBe(text);
    expect(lastJson()).toMatchObject({ record: "kept" });
  });

  test("an absent unit is already removed", async () => {
    const { env } = harness((args) => (args[0] === "disable" ? { code: 1, stderr: "not loaded" } : undefined));
    expect(await run(["remove", "--json"], env)).toBe(EXIT.OK);
    expect(lastJson()).toEqual({ ok: true, unit: UNIT, unit_file_removed: false, record: "absent" });
  });
});

describe("systemEnv systemctl child env", () => {
  test("honors an in-process PATH mutation without reaching the real systemctl", async () => {
    const fakeBin = join(root, "fake-bin");
    mkdirSync(fakeBin, { recursive: true });
    const logFile = join(root, "systemctl.log");
    // #!/bin/sh is exec'd by absolute path and printf is a builtin, so the
    // fake runs even when the child's initial PATH is only the bun dir.
    writeFileSync(join(fakeBin, "systemctl"), "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$LOG_FILE\"\n", { mode: 0o755 });
    const script = [
      `const { systemEnv } = await import(${JSON.stringify(join(repoRoot, "src", "commands", "tunnel.ts"))});`,
      'process.env["PATH"] = (process.env["FAKE_BIN"] ?? "") + ":" + (process.env["PATH"] ?? "");',
      'const result = await systemEnv().systemctl(["daemon-reload"]);',
      "if (result.code !== 0) process.exit(result.code);",
    ].join("\n");
    const child = Bun.spawn([process.execPath, "-e", script], {
      env: { ...process.env, PATH: dirname(process.execPath), FAKE_BIN: fakeBin, LOG_FILE: logFile },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(readFileSync(logFile, "utf8")).toBe("--user\ndaemon-reload\n");
  });
});

describe("unit template and sources", () => {
  const template = readFileSync(join(repoRoot, "units", `${UNIT}.in`), "utf8");

  test("the ssh destination is the @HOST@ placeholder and ssh is /usr/bin/ssh", () => {
    const exec = template.split("\n").find((line) => line.startsWith("ExecStart=")) ?? "";
    const words = exec.slice("ExecStart=".length).split(" ");
    expect(words[0]).toBe("/usr/bin/ssh");
    expect(words.at(-1)).toBe("@HOST@");
    expect([...template.matchAll(/@[A-Z_]+@/g)].map((m) => m[0]).sort()).toEqual(
      ["@HOST@", "@IDENTITY_OPTS@", "@LOCAL_PORT@", "@REMOTE_PORT@"],
    );
    expect(statSync("/usr/bin/ssh").isFile()).toBe(true);
  });

  test("no remote host name or address is written into src/ or units/", async () => {
    const hostName = /["'`][^"'`\n]*\b(?:[a-z0-9-]+\.)+(?:local|lan|internal|ts\.net)\b/i;
    const address = /\b(?!127\.0\.0\.1\b)(?:\d{1,3}\.){3}\d{1,3}\b/;
    const glob = new Bun.Glob("{src,units}/**/*");
    const offenders: string[] = [];
    for await (const file of glob.scan({ cwd: repoRoot, onlyFiles: true })) {
      const text = readFileSync(join(repoRoot, file), "utf8");
      if (hostName.test(text) || address.test(text)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });
});
