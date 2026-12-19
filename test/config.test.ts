// allow: SIZE_OK — this todo scopes tests to this one file; table-driven
// schema, precedence, audit, and CLI coverage is indivisible here.
import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  CONFIG_SCHEMA,
  ConfigError,
  DECISION_FILES,
  ENV_OVERRIDES,
  decisionFilePath,
  defaultConfig,
  envOverrideFor,
  isDeniedClass,
  loadConfig,
  loadDecisionFile,
  phrasesPath,
  seatConfigPath,
  type DecisionFileName,
  type TandemConfig,
} from "../src/core/config.ts";
import { EXIT } from "../src/core/exit.ts";

const repoRoot = join(import.meta.dir, "..");
const binPath = join(repoRoot, "bin", "tandem");
const badTomlPath = join(repoRoot, "test", "fixtures", "config", "bad.toml");

const savedEnv = new Map<string, string | undefined>();
const tempDirs: string[] = [];

function setEnv(name: string, value: string | undefined): void {
  if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function clearEnv(name: string): void {
  setEnv(name, undefined);
}

afterEach(() => {
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  savedEnv.clear();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getConfigKey(config: TandemConfig, section: string, key: string): unknown {
  const sectionValue: unknown = config[section as keyof TandemConfig];
  if (!isRecord(sectionValue)) throw new Error(`section ${section} is not a table`);
  return sectionValue[key];
}

function catchConfigError(fn: () => unknown): ConfigError {
  try {
    fn();
  } catch (e) {
    if (e instanceof ConfigError) return e;
    throw e;
  }
  throw new Error("expected ConfigError, but no error was thrown");
}

interface Isolated {
  readonly dir: string;
  readonly tomlPath: string;
  readonly state: string;
}

function isolate(): Isolated {
  const dir = mkdtempSync(join(tmpdir(), "tandem-config-test-"));
  tempDirs.push(dir);
  for (const name of new Set(Object.values(ENV_OVERRIDES))) clearEnv(name);
  clearEnv("TANDEM_CONFIG");
  clearEnv("TANDEM_STATE_DIR");
  const tomlPath = join(dir, "config.toml");
  const state = join(dir, "state");
  mkdirSync(state, { recursive: true });
  setEnv("TANDEM_CONFIG", tomlPath);
  setEnv("TANDEM_STATE_DIR", state);
  for (const [name, spec] of Object.entries(DECISION_FILES)) {
    setEnv(spec.env, join(dir, "defaults", spec.file));
    void name;
  }
  return { dir, tomlPath, state };
}

function writeDecision(name: DecisionFileName, value: unknown): void {
  const path = decisionFilePath(name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

function writeToml(path: string, text: string): void {
  writeFileSync(path, text);
}

function writeTunnel(isolated: Isolated, value: unknown): void {
  writeFileSync(join(isolated.state, "tunnel.json"), JSON.stringify(value));
}

describe("built-in defaults", () => {
  test("defaultConfig carries the conservative built-ins", () => {
    expect(defaultConfig.stt.backend).toBe("");
    expect(defaultConfig.stt.args).toEqual([]);
    expect(defaultConfig.handoff.session_label).toBe("Drawer");
    expect(defaultConfig.handoff.block_label).toBe("tandem");
    expect(defaultConfig.handoff.command).toEqual(["omarchy-agent", "--inline"]);
    expect(defaultConfig.handoff.first_message).toBe("prompt-flag");
    expect(defaultConfig.handoff.cwd).toBe("~/Work");
    expect(defaultConfig.drawer.workspace).toBe("special:scratchpad");
    expect(defaultConfig.drawer.seed).toEqual([]);
    expect(defaultConfig.context.rex_tail_lines).toBe(20);
    expect(defaultConfig.context.file).toBe("");
    expect(defaultConfig.decider.enabled).toBe(true);
    expect(defaultConfig.decider.endpoints).toEqual([]);
    expect(defaultConfig.decider.model).toBe("Cloudflare/clef-2");
    expect(defaultConfig.decider.accept_p).toBe(0.7);
    expect(defaultConfig.decider.margin).toBe(0.25);
    expect(defaultConfig.decider.timeout_ms).toBe(800);
    expect(defaultConfig.instant.allow_routes).toEqual([]);
    expect(defaultConfig.instant.confirm_routes).toEqual([]);
    expect(defaultConfig.instant.window_verbs).toEqual([]);
    expect(defaultConfig.instant.confirm_window_verbs).toEqual([]);
    expect(defaultConfig.key.quiet_s).toBe(2);
    expect(defaultConfig.privacy.expose_titles).toBe(false);
    expect(defaultConfig.privacy.deny_classes).toEqual([
      "^1[pP]assword",
      "^com\\.onepassword",
      "^[bB]itwarden",
      "nngceckbapebfimnlniiiahkandclblb",
      "pinentry",
      "polkit",
      "hyprlock",
    ]);
    expect(defaultConfig.privacy.capture_retention_days).toBe(7);
    expect(defaultConfig.approval.timeout_ms).toBe(60000);
    expect(defaultConfig.listen.max_seconds).toBe(60);
    expect(defaultConfig.replies.speak).toBe(true);
    expect(defaultConfig.dotfiles.status_command).toEqual([]);
    expect(defaultConfig.seat.backend).toBe("");
  });

  test("isolated load with no files returns the built-ins", () => {
    isolate();
    expect(loadConfig()).toEqual(defaultConfig);
  });
});

describe("five-layer precedence", () => {
  test("defaults JSON < config.toml < tunnel.json < env overrides", () => {
    const isolated = isolate();

    // Layer 1 only.
    expect(loadConfig().decider.timeout_ms).toBe(800);

    // Layer 2: decision files.
    writeDecision("decider", {
      timeout_ms: 900,
      model: "Layer2/model",
      accept_p: 0.5,
      measured_on: { note: "measurement only" },
    });
    writeDecision("stt", { backend: "layer2-stt", args: ["--engine", "layer2"], record_ok: true });
    writeDecision("seat", {
      backend: "wayland",
      width: 800,
      pointer_seat: "tandem",
      measured_on: { note: "measurement only" },
    });
    let config = loadConfig();
    expect(config.decider.timeout_ms).toBe(900);
    expect(config.decider.model).toBe("Layer2/model");
    expect(config.decider.accept_p).toBe(0.5);
    expect(config.stt.backend).toBe("layer2-stt");
    expect(config.stt.args).toEqual(["--engine", "layer2"]);
    expect(config.seat.backend).toBe("wayland");
    expect(config.seat["width"]).toBe(800);
    expect(config.seat["pointer_seat"]).toBe("tandem");
    expect("measured_on" in config.seat).toBe(false);

    // Layer 3: config.toml overrides layer 2 where set, leaves the rest.
    const toml = '[decider]\ntimeout_ms = 1000\nendpoints = ["http://127.0.0.1:11437"]\n[handoff]\nsession_label = "TomlDrawer"\n';
    writeToml(isolated.tomlPath, toml);
    config = loadConfig();
    expect(config.decider.timeout_ms).toBe(1000);
    expect(config.decider.model).toBe("Layer2/model");
    expect(config.handoff.session_label).toBe("TomlDrawer");
    // Tandem never rewrites config.toml.
    expect(readFileSync(isolated.tomlPath, "utf8")).toBe(toml);

    // Layer 4: tunnel.json adds exactly one endpoint.
    writeTunnel(isolated, { endpoint: "http://127.0.0.1:9999/v1/systemone" });
    config = loadConfig();
    expect(config.decider.endpoints).toEqual([
      "http://127.0.0.1:11437",
      "http://127.0.0.1:9999/v1/systemone",
    ]);

    // Layer 5: env overrides win over every earlier layer.
    setEnv("TANDEM_DECIDER_TIMEOUT_MS", "123");
    config = loadConfig();
    expect(config.decider.timeout_ms).toBe(123);
    expect(config.handoff.session_label).toBe("TomlDrawer");
    expect(config.stt.backend).toBe("layer2-stt");
  });

  test("tunnel.json accepts url, deduplicates, and rejects an empty endpoint", () => {
    const isolated = isolate();
    writeToml(isolated.tomlPath, '[decider]\nendpoints = ["http://127.0.0.1:1"]\n');
    writeTunnel(isolated, { url: "http://127.0.0.1:1" });
    expect(loadConfig().decider.endpoints).toEqual(["http://127.0.0.1:1"]);

    writeTunnel(isolated, { url: "http://127.0.0.1:2" });
    expect(loadConfig().decider.endpoints).toEqual([
      "http://127.0.0.1:1",
      "http://127.0.0.1:2",
    ]);

    writeTunnel(isolated, { endpoint: "  " });
    const error = catchConfigError(() => loadConfig());
    expect(error.code).toBe(EXIT.USAGE);
    expect(error.message).toContain("tunnel.json");

    writeFileSync(join(isolated.state, "tunnel.json"), "{not json");
    expect(catchConfigError(() => loadConfig()).message).toContain("tunnel.json");
  });
});

describe("config.toml validation", () => {
  test("unknown key is rejected naming the exact key", () => {
    const isolated = isolate();
    writeToml(isolated.tomlPath, "[decider]\nbogus_key = 1\n");
    const error = catchConfigError(() => loadConfig());
    expect(error.code).toBe(EXIT.USAGE);
    expect(error.key).toBe("decider.bogus_key");
    expect(error.message).toBe("unknown config key: decider.bogus_key");
  });

  test("unknown section is rejected naming section and key", () => {
    const isolated = isolate();
    writeToml(isolated.tomlPath, "[bogus]\nthing = 1\n");
    const error = catchConfigError(() => loadConfig());
    expect(error.code).toBe(EXIT.USAGE);
    expect(error.message).toBe("unknown config key: bogus.thing");
  });

  test("invalid field types and values are rejected naming the key", () => {
    const isolated = isolate();
    const cases: readonly (readonly [string, string])[] = [
      ['[decider]\ntimeout_ms = "soon"\n', "decider.timeout_ms"],
      ['[handoff]\nfirst_message = "pigeon"\n', "handoff.first_message"],
      ["[privacy]\nexpose_titles = 1\n", "privacy.expose_titles"],
      ['[context]\nrex_tail_lines = "many"\n', "context.rex_tail_lines"],
      ["[decider]\naccept_p = 2\n", "decider.accept_p"],
      ['[privacy]\ndeny_classes = ["["]\n', "privacy.deny_classes"],
      ["[handoff]\ncommand = \"omarchy-agent\"\n", "handoff.command"],
    ];
    for (const [toml, dotted] of cases) {
      writeToml(isolated.tomlPath, toml);
      const error = catchConfigError(() => loadConfig());
      expect(error.code).toBe(EXIT.USAGE);
      expect(error.key).toBe(dotted);
      expect(error.message).toContain(dotted);
    }
  });

  test("malformed TOML fixture is rejected naming line 3, twice in one process", () => {
    isolate();
    setEnv("TANDEM_CONFIG", badTomlPath);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const error = catchConfigError(() => loadConfig());
      expect(error.code).toBe(EXIT.USAGE);
      expect(error.line).toBe(3);
      expect(error.message).toContain("line 3");
    }
  });
});

const ENV_SAMPLES: Readonly<Record<string, readonly [string, unknown]>> = {
  "stt.backend": ["env-stt", "env-stt"],
  "stt.args": ['["--engine","env"]', ["--engine", "env"]],
  "handoff.session_label": ["EnvSession", "EnvSession"],
  "handoff.block_label": ["env-block", "env-block"],
  "handoff.command": ['["sh","-c","true"]', ["sh", "-c", "true"]],
  "handoff.first_message": ["stdin", "stdin"],
  "handoff.cwd": ["/tmp/env-cwd", "/tmp/env-cwd"],
  "drawer.workspace": ["special:env-drawer", "special:env-drawer"],
  "drawer.seed": ["seed-a,seed-b", ["seed-a", "seed-b"]],
  "context.rex_tail_lines": ["7", 7],
  "context.file": ["/tmp/env-context.md", "/tmp/env-context.md"],
  "decider.enabled": ["false", false],
  "decider.endpoints": [
    "http://127.0.0.1:1, http://127.0.0.1:2",
    ["http://127.0.0.1:1", "http://127.0.0.1:2"],
  ],
  "decider.model": ["Env/model", "Env/model"],
  "decider.accept_p": ["0.42", 0.42],
  "decider.margin": ["0.11", 0.11],
  "decider.timeout_ms": ["123", 123],
  "instant.allow_routes": ['["route.a","route.b"]', ["route.a", "route.b"]],
  "instant.confirm_routes": ["route.c,route.d", ["route.c", "route.d"]],
  "instant.window_verbs": ["close,move", ["close", "move"]],
  "instant.confirm_window_verbs": ['["close"]', ["close"]],
  "key.quiet_s": ["3.5", 3.5],
  "privacy.expose_titles": ["true", true],
  "privacy.deny_classes": ['["^env-deny"]', ["^env-deny"]],
  "privacy.capture_retention_days": ["3", 3],
  "approval.timeout_ms": ["2000", 2000],
  "listen.max_seconds": ["9", 9],
  "replies.speak": ["false", false],
  "dotfiles.status_command": ["sh,-c,true", ["sh", "-c", "true"]],
  "seat.backend": ["env-seat", "env-seat"],
};

describe("environment overrides", () => {
  test("ENV_OVERRIDES documents every schema key and every path override", () => {
    for (const entry of CONFIG_SCHEMA) {
      const dotted = `${entry.section}.${entry.key}`;
      expect(ENV_OVERRIDES[dotted]).toBe(envOverrideFor(entry.section, entry.key));
      expect(ENV_OVERRIDES[dotted]).toBe(
        `TANDEM_${entry.section.toUpperCase()}_${entry.key.toUpperCase()}`,
      );
    }
    expect(ENV_OVERRIDES["path.phrases"]).toBe("TANDEM_PHRASES");
    expect(ENV_OVERRIDES["path.seat_config"]).toBe("TANDEM_SEAT_CONFIG");
    for (const [name, spec] of Object.entries(DECISION_FILES)) {
      expect(ENV_OVERRIDES[`decision.${name}`]).toBe(spec.env);
      expect(spec.env).toBe(`TANDEM_${name.replaceAll("-", "_").toUpperCase()}_JSON`);
    }
    expect(Object.keys(ENV_SAMPLES).sort()).toEqual(
      CONFIG_SCHEMA.map((entry) => `${entry.section}.${entry.key}`).sort(),
    );
  });

  test("every documented override parses and applies", () => {
    isolate();
    for (const entry of CONFIG_SCHEMA) {
      for (const other of CONFIG_SCHEMA) {
        clearEnv(envOverrideFor(other.section, other.key));
      }
      const dotted = `${entry.section}.${entry.key}`;
      const sample = ENV_SAMPLES[dotted];
      if (sample === undefined) throw new Error(`missing env sample for ${dotted}`);
      const [raw, expected] = sample;
      setEnv(envOverrideFor(entry.section, entry.key), raw);
      expect(getConfigKey(loadConfig(), entry.section, entry.key)).toEqual(expected);
    }
  });

  test("invalid override values are rejected naming env var and key", () => {
    isolate();
    const cases: readonly (readonly [string, string, string])[] = [
      ["TANDEM_DECIDER_TIMEOUT_MS", "soon", "decider.timeout_ms"],
      ["TANDEM_DECIDER_ACCEPT_P", "2", "decider.accept_p"],
      ["TANDEM_PRIVACY_EXPOSE_TITLES", "yes", "privacy.expose_titles"],
      ["TANDEM_HANDOFF_FIRST_MESSAGE", "pigeon", "handoff.first_message"],
      ["TANDEM_HANDOFF_COMMAND", '["sh",', "handoff.command"],
    ];
    for (const [envName, raw, dotted] of cases) {
      for (const entry of CONFIG_SCHEMA) clearEnv(envOverrideFor(entry.section, entry.key));
      setEnv(envName, raw);
      const error = catchConfigError(() => loadConfig());
      expect(error.code).toBe(EXIT.USAGE);
      expect(error.message).toContain(envName);
      expect(error.message).toContain(dotted);
    }
  });
});

describe("path resolvers", () => {
  test("TANDEM_PHRASES and TANDEM_SEAT_CONFIG overrides win", () => {
    const isolated = isolate();
    expect(phrasesPath()).toBe(join(isolated.dir, "phrases.toml"));
    expect(seatConfigPath().endsWith(join("seat", "sway.config"))).toBe(true);
    setEnv("TANDEM_PHRASES", "/tmp/custom-phrases.toml");
    setEnv("TANDEM_SEAT_CONFIG", "/tmp/custom-sway.config");
    expect(phrasesPath()).toBe("/tmp/custom-phrases.toml");
    expect(seatConfigPath()).toBe("/tmp/custom-sway.config");
  });

  test("every TANDEM_<NAME>_JSON override resolves and loads", () => {
    isolate();
    for (const [name, spec] of Object.entries(DECISION_FILES)) {
      const custom = `/tmp/custom-${spec.file}`;
      setEnv(spec.env, custom);
      expect(decisionFilePath(name as DecisionFileName)).toBe(custom);
      expect(loadDecisionFile(name as DecisionFileName)).toBeUndefined();
    }
    const customStt = join(tempDirs[0] ?? "", "custom-stt.json");
    setEnv("TANDEM_STT_JSON", customStt);
    writeFileSync(customStt, JSON.stringify({ backend: "custom-stt" }));
    expect(loadDecisionFile("stt")).toEqual({ backend: "custom-stt" });
    expect(loadConfig().stt.backend).toBe("custom-stt");

    // Unset overrides fall back to the repository defaults location.
    clearEnv("TANDEM_STT_JSON");
    expect(decisionFilePath("stt").endsWith(join("config", "defaults", "stt.json"))).toBe(
      true,
    );
  });
});

describe("isDeniedClass", () => {
  test("matches deny patterns and rejects others", () => {
    const deny = defaultConfig.privacy.deny_classes;
    expect(isDeniedClass("1Password", deny)).toBe(true);
    expect(isDeniedClass("1password", deny)).toBe(true);
    expect(isDeniedClass("com.onepassword.OnePassword", deny)).toBe(true);
    expect(isDeniedClass("Bitwarden", deny)).toBe(true);
    expect(isDeniedClass("bitwarden", deny)).toBe(true);
    expect(
      isDeniedClass("chrome-nngceckbapebfimnlniiiahkandclblb-Default", deny),
    ).toBe(true);
    expect(isDeniedClass("org.gnome.Terminal", deny)).toBe(false);
    expect(isDeniedClass("anything", [])).toBe(false);
  });

  test("invalid pattern raises ConfigError naming privacy.deny_classes", () => {
    const error = catchConfigError(() => isDeniedClass("x", ["["]));
    expect(error.code).toBe(EXIT.USAGE);
    expect(error.key).toBe("privacy.deny_classes");
  });
});

describe("shipped Omarchy no_screen_share audit", () => {
  test("every shipped pattern has a sample class denied by defaultConfig", () => {
    const omarchyPath = process.env["OMARCHY_PATH"] ?? "/usr/share/omarchy";
    const appsDir = join(omarchyPath, "default", "hypr", "apps");
    const files = readdirSync(appsDir)
      .filter((file) => file.endsWith(".lua"))
      .sort();
    const samples = [
      "1Password",
      "1password",
      "com.onepassword.OnePassword",
      "Bitwarden",
      "bitwarden",
      "chrome-nngceckbapebfimnlniiiahkandclblb-Default",
    ] as const;
    for (const sample of samples) {
      if (!isDeniedClass(sample, defaultConfig.privacy.deny_classes)) {
        throw new Error(`sample class not denied by defaultConfig: ${sample}`);
      }
    }
    const patternRegex = /o\.window\(\s*"((?:\\.|[^"\\])*)"\s*,\s*\{[^}]*no_screen_share\s*=\s*true/g;
    const shipped: { readonly file: string; readonly pattern: string }[] = [];
    for (const file of files) {
      const text = readFileSync(join(appsDir, file), "utf8");
      for (const match of text.matchAll(patternRegex)) {
        const rawPattern = match[1] ?? "";
        // Undo Lua string escaping so the text is the regex Omarchy ships.
        const pattern = rawPattern.replaceAll("\\\\", "\\").replaceAll('\\"', '"');
        shipped.push({ file, pattern });
      }
    }
    if (shipped.length === 0) {
      throw new Error(`no no_screen_share window rules found under ${appsDir}`);
    }
    for (const { file, pattern } of shipped) {
      const regex = new RegExp(pattern);
      const covered = samples.some((sample) => regex.test(sample));
      if (!covered) {
        throw new Error(
          `shipped no_screen_share pattern has no sample class: ${pattern} (${file})`,
        );
      }
    }
  });
});

interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runCli(args: readonly string[], extraEnv: Readonly<Record<string, string>>): CliResult {
  const env: Record<string, string> = {};
  for (const key of ["PATH", "HOME"] as const) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  Object.assign(env, extraEnv);
  const result = Bun.spawnSync([binPath, ...args], { cwd: repoRoot, env });
  const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
  return {
    exitCode: result.exitCode,
    stdout: decode(result.stdout),
    stderr: decode(result.stderr),
  };
}

function cliBaseEnv(dir: string): Record<string, string> {
  const env: Record<string, string> = {
    TANDEM_CONFIG: join(dir, "config.toml"),
    TANDEM_STATE_DIR: join(dir, "state"),
  };
  for (const spec of Object.values(DECISION_FILES)) {
    env[spec.env] = join(dir, "missing-defaults", spec.file);
  }
  return env;
}

function makeCliDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tandem-config-cli-"));
  tempDirs.push(dir);
  return dir;
}

describe("tandem config CLI", () => {
  test("show --json prints the resolved config object", () => {
    const dir = makeCliDir();
    const result = runCli(["config", "show", "--json"], cliBaseEnv(dir));
    expect(result.exitCode).toBe(EXIT.OK);
    expect(result.stderr).toBe("");
    const parsed: unknown = JSON.parse(result.stdout.trim());
    if (!isRecord(parsed)) throw new Error("show --json did not print an object");
    expect(parsed["ok"]).toBeUndefined();
    const handoff: unknown = parsed["handoff"];
    const privacy: unknown = parsed["privacy"];
    const decider: unknown = parsed["decider"];
    if (!isRecord(handoff) || !isRecord(privacy) || !isRecord(decider)) {
      throw new Error("show --json missed expected sections");
    }
    expect(handoff["session_label"]).toBe("Drawer");
    expect(privacy["expose_titles"]).toBe(false);
    expect(decider["enabled"]).toBe(true);
  });

  test("show prints a readable summary naming keys", () => {
    const dir = makeCliDir();
    const result = runCli(["config", "show"], cliBaseEnv(dir));
    expect(result.exitCode).toBe(EXIT.OK);
    expect(result.stdout).toContain("handoff.session_label=Drawer");
    expect(result.stdout).toContain("privacy.expose_titles=false");
    expect(result.stdout).toContain("decider.enabled=true");
  });

  test("path prints the config file, exists reflects the file", () => {
    const dir = makeCliDir();
    const base = cliBaseEnv(dir);
    const plain = runCli(["config", "path"], base);
    expect(plain.exitCode).toBe(EXIT.OK);
    expect(plain.stdout.trim()).toBe(join(dir, "config.toml"));

    const json = runCli(["config", "path", "--json"], base);
    expect(json.exitCode).toBe(EXIT.OK);
    expect(JSON.parse(json.stdout.trim())).toEqual({
      config_file: join(dir, "config.toml"),
      config_dir: dir,
      exists: false,
    });

    writeFileSync(join(dir, "config.toml"), "[decider]\nenabled = true\n");
    const after = runCli(["config", "path", "--json"], base);
    expect(JSON.parse(after.stdout.trim())).toEqual({
      config_file: join(dir, "config.toml"),
      config_dir: dir,
      exists: true,
    });
  });

  test("TANDEM_DECIDER_TIMEOUT_MS=123 applies through the CLI", () => {
    const dir = makeCliDir();
    const result = runCli(["config", "show", "--json"], {
      ...cliBaseEnv(dir),
      TANDEM_DECIDER_TIMEOUT_MS: "123",
    });
    expect(result.exitCode).toBe(EXIT.OK);
    const parsed: unknown = JSON.parse(result.stdout.trim());
    if (!isRecord(parsed) || !isRecord(parsed["decider"])) {
      throw new Error("show --json missed decider");
    }
    expect(parsed["decider"]["timeout_ms"]).toBe(123);
  });

  test("malformed TOML exits 2 naming the line, stdout empty", () => {
    const dir = makeCliDir();
    const result = runCli(["config", "show"], {
      ...cliBaseEnv(dir),
      TANDEM_CONFIG: badTomlPath,
    });
    expect(result.exitCode).toBe(EXIT.USAGE);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("line 3");
  });

  test("invalid subcommand and flag exit 2 with empty stdout", () => {
    const dir = makeCliDir();
    const base = cliBaseEnv(dir);
    const sub = runCli(["config", "bogus"], base);
    expect(sub.exitCode).toBe(EXIT.USAGE);
    expect(sub.stdout).toBe("");
    expect(sub.stderr).toContain("bogus");
    const flag = runCli(["config", "show", "--bogus"], base);
    expect(flag.exitCode).toBe(EXIT.USAGE);
    expect(flag.stdout).toBe("");
    expect(flag.stderr).toContain("--bogus");
    const none = runCli(["config"], base);
    expect(none.exitCode).toBe(EXIT.USAGE);
    expect(none.stdout).toBe("");
  });
});
