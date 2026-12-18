// allow: SIZE_OK — the single test file for the one shim.ts double; its
// cases are that double's whole contract, so splitting scatters it.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const shimsDir = join(import.meta.dir, "shims");
const binDir = join(shimsDir, "bin");
const presetsDir = join(shimsDir, "presets");

const COMMANDS = [
  "rex",
  "sway",
  "swaymsg",
  "grim",
  "wtype",
  "pw-record",
  "superwhisper",
  "voxtype",
  "omarchy",
  "omarchy-voice",
  "omarchy-shell",
  "ssh",
  "systemctl",
] as const;

interface LogLine {
  readonly cmd: string;
  readonly argv: readonly string[];
  readonly env: Record<string, string | null>;
  readonly matched: boolean;
}

interface Rule {
  readonly match: readonly string[] | string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exit?: number;
  readonly until_signal?: boolean;
}

// The real `omarchy-voice doctor --json` report shape (engine.py
// collect_doctor_report): downstream caption/doctor code reads these keys.
interface DoctorReport {
  readonly runtime_dir: string;
  readonly voice_model: {
    readonly recipe: string;
    readonly endpoint: string;
    readonly unit: string;
    readonly remote: boolean;
    readonly host: string | null;
  } | null;
  readonly audio: {
    readonly pw_record: boolean;
    readonly pw_play: boolean;
    readonly pactl: boolean;
    readonly webrtc_aec: boolean;
  };
  readonly brain: {
    readonly local_model_active: string | null;
    readonly default_agent: string | null;
  };
  readonly speech_ready: boolean;
  readonly brain_ready: boolean;
  readonly ready: boolean;
}

const scratchDirs: string[] = [];

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "tandem-shims-"));
  scratchDirs.push(dir);
  return dir;
}

function writeScript(rules: readonly Rule[]): string {
  const path = join(scratch(), "script.json");
  writeFileSync(path, JSON.stringify(rules));
  return path;
}

// The child's environment: the double's directory first on PATH, and none of
// the caller's own TANDEM_SHIM_* settings leaking in.
function shimEnv(pathDir: string, extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !name.startsWith("TANDEM_SHIM_")) env[name] = value;
  }
  return { ...env, PATH: `${pathDir}:${env["PATH"] ?? ""}`, ...extra };
}

interface Result {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function run(pathDir: string, argv: readonly string[], extra: Record<string, string> = {}): Result {
  const result = Bun.spawnSync([...argv], { env: shimEnv(pathDir, extra) });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function readLog(path: string): LogLine[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as LogLine);
}

describe("command doubles", () => {
  test("a call is logged with its argv and the environment variables named in TANDEM_SHIM_ENV", () => {
    const log = join(scratch(), "calls.jsonl");
    const result = run(binDir, ["rex", "ls", "--json"], {
      TANDEM_SHIM_LOG: log,
      TANDEM_SHIM_SCRIPT: writeScript([{ match: ["rex"] }]),
      TANDEM_SHIM_ENV: "REX_HOME,WAYLAND_DISPLAY:TANDEM_SHIM_ABSENT",
      REX_HOME: "scratch-home",
      WAYLAND_DISPLAY: "wayland-seat",
    });

    expect(result.exitCode).toBe(0);
    expect(readLog(log)).toEqual([
      {
        cmd: "rex",
        argv: ["ls", "--json"],
        env: { REX_HOME: "scratch-home", WAYLAND_DISPLAY: "wayland-seat", TANDEM_SHIM_ABSENT: null },
        matched: true,
      },
    ]);
  });

  test("the first matching rule supplies stdout, stderr and the exit status", () => {
    const script = writeScript([
      { match: ["swaymsg", "-t", "get_tree"], stdout: "tree\n" },
      { match: ["swaymsg", "*", "focus"], stderr: "refused\n", exit: 4 },
      { match: "^swaymsg .*--raw$", stdout: "raw\n", exit: 9 },
      { match: ["swaymsg"], stdout: "fallback\n" },
    ]);
    const call = (...args: string[]): Result => run(binDir, ["swaymsg", ...args], { TANDEM_SHIM_SCRIPT: script });

    expect(call("-t", "get_tree", "--pretty")).toEqual({ exitCode: 0, stdout: "tree\n", stderr: "" });
    expect(call("[con_id=7]", "focus")).toEqual({ exitCode: 4, stdout: "", stderr: "refused\n" });
    expect(call("-t", "get_outputs", "--raw")).toEqual({ exitCode: 9, stdout: "raw\n", stderr: "" });
    expect(call("exit")).toEqual({ exitCode: 0, stdout: "fallback\n", stderr: "" });
  });

  test("a call no rule matches exits 127 and is still logged", () => {
    const log = join(scratch(), "calls.jsonl");
    const result = run(binDir, ["grim", "-o", "eDP-1"], {
      TANDEM_SHIM_LOG: log,
      TANDEM_SHIM_SCRIPT: writeScript([{ match: ["grim", "-g"] }]),
    });

    expect(result.exitCode).toBe(127);
    expect(result.stdout).toBe("");
    expect(readLog(log)).toEqual([{ cmd: "grim", argv: ["-o", "eDP-1"], env: {}, matched: false }]);
  });

  test("a call with no script at all exits 127", () => {
    expect(run(binDir, ["ssh", "host", "uptime"]).exitCode).toBe(127);
  });

  test.each([
    ["not JSON", "{"],
    ["not an array", '{"match":["rex"]}'],
    ["a rule without match", '[{"stdout":"x"}]'],
    ["a non-numeric exit", '[{"match":["rex"],"exit":"1"}]'],
  ])("a script that is %s exits 126 without answering", (_label, text) => {
    const script = join(scratch(), "script.json");
    writeFileSync(script, text);

    const result = run(binDir, ["rex", "ls"], { TANDEM_SHIM_SCRIPT: script });

    expect(result.exitCode).toBe(126);
    expect(result.stdout).toBe("");
  });

  test.each(["SIGTERM", "SIGINT"] as const)(
    "an until_signal rule stays alive until %s, then exits with its status",
    async (signal) => {
      const script = writeScript([{ match: ["pw-record"], stdout: "recording\n", exit: 7, until_signal: true }]);
      const child = Bun.spawn(["pw-record", "--rate", "16000", "out.wav"], {
        env: shimEnv(binDir, { TANDEM_SHIM_SCRIPT: script }),
        stdout: "pipe",
        stderr: "ignore",
      });

      // The output is the double's readiness line: it is written only after
      // the signal handlers are installed.
      const reader = child.stdout.getReader();
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toBe("recording\n");
      expect(child.exitCode).toBeNull();

      child.kill(signal);
      expect(await child.exited).toBe(7);
      expect((await reader.read()).done).toBe(true);
    },
  );

  test.each(COMMANDS)("bin/%s is an executable double that reports its own name", (name) => {
    expect(statSync(join(binDir, name)).mode & 0o777).toBe(0o755);
    const log = join(scratch(), "calls.jsonl");

    const result = run(binDir, [name, "probe"], {
      TANDEM_SHIM_LOG: log,
      TANDEM_SHIM_SCRIPT: writeScript([{ match: [name, "probe"], stdout: `${name}\n`, exit: 3 }]),
    });

    expect(result).toEqual({ exitCode: 3, stdout: `${name}\n`, stderr: "" });
    expect(readLog(log)).toEqual([{ cmd: name, argv: ["probe"], env: {}, matched: true }]);
  });
});

describe("presets", () => {
  test("no-rex: every rex call fails as an unavailable command", () => {
    const result = run(join(presetsDir, "no-rex"), ["rex", "ls", "--json"]);

    expect(result.exitCode).toBe(127);
    expect(result.stdout).toBe("");
  });

  test.each(["superwhisper", "voxtype"])("no-stt: %s fails as an unavailable command", (name) => {
    const result = run(join(presetsDir, "no-stt"), [name, "status"]);

    expect(result.exitCode).toBe(127);
    expect(result.stdout).toBe("");
  });

  test("no-stt: pw-record resolves to the preset double, not the real recorder", () => {
    const presetDir = join(presetsDir, "no-stt");

    expect(statSync(join(presetDir, "pw-record")).mode & 0o777).toBe(0o755);
    const resolved = Bun.spawnSync(["sh", "-c", "command -v pw-record"], { env: shimEnv(presetDir, {}) });

    expect(resolved.exitCode).toBe(0);
    expect(resolved.stdout.toString().trim()).toBe(join(presetDir, "pw-record"));
  });

  test.each(["SIGTERM", "SIGINT"] as const)(
    "no-stt: pw-record blocks until %s, then exits 0 without opening a microphone",
    async (signal) => {
      const log = join(scratch(), "calls.jsonl");
      const child = Bun.spawn(["pw-record", "--format", "s16", "out.wav"], {
        env: shimEnv(join(presetsDir, "no-stt"), { TANDEM_SHIM_LOG: log }),
        stdout: "pipe",
        stderr: "ignore",
      });

      // The readiness line is written only after the signal handlers are
      // installed, so signalling after it can never race them.
      const reader = child.stdout.getReader();
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toBe("recording\n");
      expect(child.exitCode).toBeNull();

      child.kill(signal);
      expect(await child.exited).toBe(0);
      expect((await reader.read()).done).toBe(true);
      expect(readLog(log)).toEqual([
        { cmd: "pw-record", argv: ["--format", "s16", "out.wav"], env: {}, matched: true },
      ]);
    },
  );

  test.each([
    ["voice-ready", ["omarchy-voice", "doctor", "--json"], 0, true, true],
    ["voice-ready", ["omarchy", "voice", "doctor", "--json"], 0, true, true],
    ["voice-not-ready", ["omarchy-voice", "doctor", "--json"], 1, false, false],
    ["voice-not-ready", ["omarchy", "voice", "doctor", "--json"], 1, false, false],
  ] as const)("%s: %j reports the real doctor schema and readiness", (preset, argv, exitCode, ready, speechReady) => {
    const result = run(join(presetsDir, preset), argv);
    const report = JSON.parse(result.stdout) as DoctorReport;

    expect(result.exitCode).toBe(exitCode);
    expect(Object.keys(report).sort()).toEqual([
      "audio",
      "brain",
      "brain_ready",
      "ready",
      "runtime_dir",
      "speech_ready",
      "voice_model",
    ]);
    expect(report.ready).toBe(ready);
    expect(report.speech_ready).toBe(speechReady);
    expect(report.brain_ready).toBe(true);
    expect(typeof report.runtime_dir).toBe("string");
    expect(Object.keys(report.audio).sort()).toEqual(["pactl", "pw_play", "pw_record", "webrtc_aec"]);
    expect(Object.values(report.audio).every((value) => typeof value === "boolean")).toBe(true);
    expect(Object.keys(report.brain).sort()).toEqual(["default_agent", "local_model_active"]);
    if (ready) {
      expect(report.voice_model).not.toBeNull();
      expect(Object.keys(report.voice_model ?? {}).sort()).toEqual(["endpoint", "host", "recipe", "remote", "unit"]);
    } else {
      expect(report.voice_model).toBeNull();
    }
  });

  test.each([
    ["voice-ready", 0],
    ["voice-not-ready", 1],
  ] as const)("%s: say exits %d", (preset, exitCode) => {
    expect(run(join(presetsDir, preset), ["omarchy-voice", "say", "hello"]).exitCode).toBe(exitCode);
  });

  test("a preset wrapper follows TANDEM_SHIM_SCRIPT when the test sets one", () => {
    const script = writeScript([{ match: ["rex", "ls"], stdout: "overridden\n" }]);

    const result = run(join(presetsDir, "no-rex"), ["rex", "ls"], { TANDEM_SHIM_SCRIPT: script });

    expect(result).toEqual({ exitCode: 0, stdout: "overridden\n", stderr: "" });
  });
});
