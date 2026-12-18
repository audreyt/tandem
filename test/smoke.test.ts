import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT } from "../src/core/exit.ts";
import {
  configDir,
  configFile,
  ensureDir,
  ensureStateDir,
  runtimeDir,
  stateDir,
} from "../src/core/paths.ts";

const repoRoot = join(import.meta.dir, "..");
const binPath = join(repoRoot, "bin", "tandem");
const commandsDir = join(repoRoot, "src", "commands");

interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runCli(args: readonly string[]): CliResult {
  const result = Bun.spawnSync([binPath, ...args], { cwd: repoRoot });
  const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
  return {
    exitCode: result.exitCode,
    stdout: decode(result.stdout),
    stderr: decode(result.stderr),
  };
}

const savedEnv = new Map<string, string | undefined>();

function setEnv(name: string, value: string | undefined): void {
  if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

afterEach(() => {
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  savedEnv.clear();
});

describe("version", () => {
  test("--version prints the package version", () => {
    const result = runCli(["--version"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("0.1.0");
  });

  test("version command prints the package version", () => {
    const result = runCli(["version"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("0.1.0");
  });

  test("version --json prints one JSON object", () => {
    const result = runCli(["version", "--json"]);
    expect(result.exitCode).toBe(0);
    const parsed: unknown = JSON.parse(result.stdout.trim());
    expect(parsed).toEqual({ ok: true, version: "0.1.0" });
  });

  test("--version --json prints one JSON object", () => {
    const result = runCli(["--version", "--json"]);
    expect(result.exitCode).toBe(0);
    const parsed: unknown = JSON.parse(result.stdout.trim());
    expect(parsed).toEqual({ ok: true, version: "0.1.0" });
  });
});

describe("help and discovery", () => {
  test("help lists the version command", () => {
    const result = runCli(["help"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("version");
  });

  test("help --json lists commands sorted by name", () => {
    const result = runCli(["help", "--json"]);
    expect(result.exitCode).toBe(0);
    const parsed: { ok: boolean; commands: { name: string; summary: string }[] } =
      JSON.parse(result.stdout.trim());
    expect(parsed.ok).toBe(true);
    expect(parsed.commands.map((command) => command.name)).toContain("version");
    const names = parsed.commands.map((command) => command.name);
    expect(names).toEqual([...names].sort());
  });

  test("no arguments prints help", () => {
    const result = runCli([]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("version");
  });

  test("files starting with _ under src/commands are helpers, not commands", () => {
    const probe = join(commandsDir, "_probe_helper.ts");
    writeFileSync(probe, 'throw new Error("helper must not be imported as a command");\n');
    try {
      const help = runCli(["help", "--json"]);
      expect(help.exitCode).toBe(0);
      const parsed: { commands: { name: string }[] } = JSON.parse(help.stdout.trim());
      expect(parsed.commands.map((command) => command.name)).not.toContain("_probe_helper");
      const probeRun = runCli(["_probe_helper"]);
      expect(probeRun.exitCode).toBe(2);
      expect(probeRun.stdout).toBe("");
    } finally {
      rmSync(probe, { force: true });
    }
  });
});

describe("unknown commands", () => {
  test("unknown command exits 2 with clean stdout/stderr separation", () => {
    const result = runCli(["nope"]);
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).toBe("unknown command: nope");
  });

  test("unknown flag exits 2 with empty stdout", () => {
    const result = runCli(["--bogus"]);
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).toBe("unknown command: --bogus");
  });
});

describe("exit code table", () => {
  test("EXIT matches convention C3", () => {
    expect(EXIT).toEqual({
      OK: 0,
      FAILURE: 1,
      USAGE: 2,
      TIMEOUT: 3,
      REFUSED: 4,
      STALE_TARGET: 5,
      STOPPED: 6,
      UNSUPPORTED: 7,
      BUSY: 8,
      UNKNOWN_EFFECT: 9,
      BLOCKED: 10,
      INCONCLUSIVE: 11,
      GUARD_FAIL: 12,
    });
  });
});

describe("paths", () => {
  test("env overrides resolve and created directories are mode 0o700", () => {
    const base = mkdtempSync(join(tmpdir(), "tandem-test-"));
    try {
      const state = join(base, "state");
      setEnv("TANDEM_STATE_DIR", state);
      expect(stateDir()).toBe(state);
      expect(ensureStateDir()).toBe(state);
      expect(statSync(state).mode & 0o777).toBe(0o700);

      const runtime = join(base, "runtime");
      setEnv("TANDEM_RUNTIME_DIR", runtime);
      expect(runtimeDir()).toBe(runtime);

      const loose = join(base, "loose");
      mkdirSync(loose, { recursive: true });
      chmodSync(loose, 0o755);
      expect(ensureDir(loose)).toBe(loose);
      expect(statSync(loose).mode & 0o777).toBe(0o700);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("XDG fallbacks are used when TANDEM_* overrides are absent", () => {
    const base = mkdtempSync(join(tmpdir(), "tandem-test-"));
    try {
      setEnv("TANDEM_STATE_DIR", undefined);
      setEnv("XDG_STATE_HOME", join(base, "xdg-state"));
      expect(stateDir()).toBe(join(base, "xdg-state", "tandem"));

      setEnv("TANDEM_RUNTIME_DIR", undefined);
      setEnv("XDG_RUNTIME_DIR", join(base, "xdg-runtime"));
      expect(runtimeDir()).toBe(join(base, "xdg-runtime", "tandem"));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("TANDEM_CONFIG may point at a file or a directory", () => {
    const base = mkdtempSync(join(tmpdir(), "tandem-test-"));
    try {
      const file = join(base, "conf", "my.toml");
      setEnv("TANDEM_CONFIG", file);
      expect(configFile()).toBe(file);
      expect(configDir()).toBe(join(base, "conf"));

      const dir = join(base, "confdir");
      setEnv("TANDEM_CONFIG", dir);
      expect(configDir()).toBe(dir);
      expect(configFile()).toBe(join(dir, "config.toml"));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
