// allow: SIZE_OK — the plan names this one file for all eighteen doctor checks, --contracts and _probe
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWith } from "../src/commands/doctor.ts";
import { contractsPath } from "../src/core/contracts.ts";
import { loadConfig } from "../src/core/config.ts";
import { runDoctor } from "../src/core/doctor.ts";
import { realDoctorEnv, resolveTandemBin } from "../src/core/doctor-env.ts";
import { deciderCheck, endpointHost, modelsUrl } from "../src/core/doctor-state.ts";
import type { Check, DoctorEnv, RunResult } from "../src/core/doctor-env.ts";
import { NO_KEY_YET } from "../src/core/doctor-hypr.ts";
import { appendJournal } from "../src/core/journal.ts";
import { FakeHypr } from "./support/fake-hypr.ts";

const repoRoot = join(import.meta.dir, "..");
const binPath = join(repoRoot, "bin", "tandem");
const NAMES = [
  "hypr", "rex", "bsk", "stt", "seat", "ax", "decider", "plugin", "module",
  "deny_coverage", "key_tracker", "spawn", "binds", "skill", "dotfiles", "journal", "measured", "omarchy",
];
const MEASURED = { hyprland: "0.57.2", omarchy: "4.6.0.r8994.gbffab22-1" };
const BITS: Record<string, number> = { SHIFT: 1, CTRL: 4, ALT: 8, SUPER: 64 };

let base = "";
const saved = new Map<string, string | undefined>();

function setEnv(name: string, value: string | undefined): void {
  if (!saved.has(name)) saved.set(name, process.env[name]);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "tandem-doctor-"));
  setEnv("TANDEM_STATE_DIR", join(base, "state"));
  setEnv("TANDEM_RUNTIME_DIR", join(base, "runtime"));
  setEnv("TANDEM_CONFIG", join(base, "config"));
  for (const key of ["ENABLED", "ENDPOINTS"]) setEnv(`TANDEM_DECIDER_${key}`, undefined);
  // No decision file: the measured config/defaults/decider.json is not what is tested.
  setEnv("TANDEM_DECIDER_JSON", join(base, "decider.json"));
  // Nor config/defaults/stt.json: it may be measured on another machine than
  // the one whose versions these doubles report.
  setEnv("TANDEM_STT_JSON", join(base, "stt.json"));
  // Nor config/defaults/handoff.json, measured by the hand-off spike for the
  // same reason.
  setEnv("TANDEM_HANDOFF_JSON", join(base, "handoff.json"));
  setEnv("TANDEM_DOTFILES_STATUS_COMMAND", undefined);
});

afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  saved.clear();
  rmSync(base, { recursive: true, force: true });
});

function liveBinds(): unknown[] {
  const table = JSON.parse(readFileSync(join(repoRoot, "config", "defaults", "binds.json"), "utf8"));
  return Object.values(table).flatMap((entry) => {
    const chord = (entry as { chord?: string }).chord;
    if (chord === undefined) return [];
    const parts = chord.split("+").map((part) => part.trim());
    const key = parts.pop();
    return [{ modmask: parts.reduce((sum, part) => sum + (BITS[part] ?? 0), 0), key }];
  });
}

const GOOD_RUNS: Record<string, string> = {
  "rex whoami --json": JSON.stringify({ rex_version: "1.0.1", api_revision: 31 }),
  "bsk status --json": JSON.stringify({ daemon_version: "0.9.0", protocol_version: 3, browsers: [{}, {}] }),
  "sway --version": "sway version 1.12",
  "omarchy-shell tandem ping": "pong",
  "omarchy-version": MEASURED.omarchy,
};

interface Doubles {
  runs: Record<string, RunResult>;
  hypr: Record<string, unknown>;
  reads: { version: unknown; lastKey: unknown };
}

function good(): Doubles {
  return {
    runs: Object.fromEntries(Object.entries(GOOD_RUNS).map(([argv, stdout]) => [argv, { found: true, code: 0, stdout, stderr: "" }])),
    hypr: { version: { version: MEASURED.hyprland }, binds: liveBinds() },
    reads: { version: "0.1.0", lastKey: 42 },
  };
}

function fakeEnv(doubles: Doubles, overrides: Partial<DoctorEnv> = {}): DoctorEnv {
  return {
    run: async (argv) => doubles.runs[argv.join(" ")] ?? { found: false },
    fetch: (url) => fetch(url),
    now: () => 0,
    home: join(base, "home"),
    omarchyPath: join(base, "omarchy"),
    tandemBin: "/opt/tandem/bin/tandem",
    helpersDir: join(base, "helpers"),
    hyprQuery: async (query) => {
      if (!(query in doubles.hypr)) throw new Error(`no compositor answer for ${query}`);
      return doubles.hypr[query];
    },
    hyprDispatch: async (expression) => {
      const token = /_probe ([A-Za-z0-9-]+)/.exec(expression)?.[1];
      if (token !== undefined) writeFileSync(join(process.env["TANDEM_RUNTIME_DIR"] ?? "", `probe-${token}`), "");
      return { ok: true };
    },
    compositorRead: async (body) => (body.includes("tandem_version") ? doubles.reads.version : doubles.reads.lastKey) as never,
    schedule: () => () => undefined,
    ...overrides,
  };
}

function byName(checks: readonly Check[], name: string): Check {
  const found = checks.find((item) => item.name === name);
  if (found === undefined) throw new Error(`no check ${name}`);
  return found;
}

function expectWellFormed(checks: readonly Check[]): void {
  expect(checks.map((item) => item.name)).toEqual(NAMES);
  for (const item of checks) {
    expect(["ok", "degraded", "down", "disabled", "not_installed"]).toContain(item.status);
    if (["degraded", "down", "not_installed"].includes(item.status)) expect(item.fix.length).toBeGreaterThan(0);
  }
}

describe("checks", () => {
  test("every check has the shape and a healthy desktop is ok where it can be", async () => {
    const checks = await runDoctor(fakeEnv(good()));
    expectWellFormed(checks);
    for (const name of ["hypr", "rex", "bsk", "plugin", "module", "key_tracker", "spawn", "binds", "measured", "omarchy"]) {
      expect(byName(checks, name).status).toBe("ok");
    }
    expect(byName(checks, "dotfiles").status).toBe("not_installed");
    expect(byName(checks, "skill").status).toBe("not_installed");
  });

  test("missing and failing programs map to not_installed and down", async () => {
    const doubles = good();
    delete doubles.runs["rex whoami --json"];
    doubles.runs["bsk status --json"] = { found: true, code: 1, stdout: "", stderr: "daemon not running" };
    doubles.runs["omarchy-shell tandem ping"] = { found: true, code: 3, stdout: "", stderr: "no target tandem" };
    doubles.reads.version = null;
    delete doubles.hypr["version"];
    const checks = await runDoctor(fakeEnv(doubles));
    expectWellFormed(checks);
    expect(byName(checks, "rex").status).toBe("not_installed");
    expect(byName(checks, "bsk").status).toBe("down");
    expect(byName(checks, "plugin").status).toBe("down");
    expect(byName(checks, "module").status).toBe("down");
    expect(byName(checks, "hypr").status).toBe("down");
  });

  test("key_tracker is degraded with the exact message while no key was seen", async () => {
    const doubles = good();
    doubles.reads.lastKey = 0;
    const tracker = byName(await runDoctor(fakeEnv(doubles)), "key_tracker");
    expect(tracker.status).toBe("degraded");
    expect(tracker.detail).toBe(NO_KEY_YET);
    expect(tracker.fix).toContain(NO_KEY_YET);
  });

  test("spawn waits for the probe file through a watch and removes it", async () => {
    let written = "";
    const env = fakeEnv(good(), {
      hyprDispatch: async (expression) => {
        const token = /_probe ([A-Za-z0-9-]+)/.exec(expression)?.[1] ?? "";
        written = join(process.env["TANDEM_RUNTIME_DIR"] ?? "", `probe-${token}`);
        queueMicrotask(() => writeFileSync(written, ""));
        return { ok: true };
      },
    });
    expect(byName(await runDoctor(env), "spawn").status).toBe("ok");
    expect(written).not.toBe("");
    expect(existsSync(written)).toBe(false);
  });

  test("spawn is down with a fix when the bound passes first", async () => {
    const env = fakeEnv(good(), { hyprDispatch: async () => ({ ok: true }), schedule: (fire) => (fire(), () => undefined) });
    const spawn = byName(await runDoctor(env), "spawn");
    expect(spawn.status).toBe("down");
    expect(spawn.fix.length).toBeGreaterThan(0);
    expect(readdirSync(join(base, "runtime")).filter((name) => name.startsWith("probe-"))).toEqual([]);
  });

  test("binds is down naming a chord missing from j/binds", async () => {
    const doubles = good();
    doubles.hypr["binds"] = liveBinds().slice(1);
    const binds = byName(await runDoctor(fakeEnv(doubles)), "binds");
    expect(binds.status).toBe("down");
    expect(binds.detail).toContain("talk");
  });

  test("measured asks to re-run the spikes when Hyprland moved", async () => {
    const doubles = good();
    doubles.hypr["version"] = { version: "0.58.0" };
    const measured = byName(await runDoctor(fakeEnv(doubles)), "measured");
    expect(measured.status).toBe("degraded");
    expect(measured.fix).toBe("re-run the spikes");
  });

  test("deny_coverage names a no_screen_share pattern Tandem does not deny", async () => {
    const apps = join(base, "omarchy", "default", "hypr", "apps");
    mkdirSync(apps, { recursive: true });
    writeFileSync(join(apps, "1password.lua"), 'o.window("^(1[pP]assword|com\\\\.onepassword\\\\.OnePassword)$", { no_screen_share = true, tag = "+floating-window" })\n');
    writeFileSync(join(apps, "bitwarden.lua"), 'o.window(".*nngceckbapebfimnlniiiahkandclblb.*", {\n  no_screen_share = true,\n  float = true,\n})\n');
    expect(byName(await runDoctor(fakeEnv(good())), "deny_coverage").status).toBe("ok");
    writeFileSync(join(apps, "vault.lua"), 'o.window("^([vV]ault)$", { no_screen_share = true })\no.window("^other$", { float = true })\n');
    const coverage = byName(await runDoctor(fakeEnv(good())), "deny_coverage");
    expect(coverage.status).toBe("degraded");
    expect(coverage.detail).toContain("^([vV]ault)$");
    expect(coverage.detail).not.toContain("other");
  });

  test("dotfiles maps unconfigured, exit 0 and exit 2", async () => {
    const doubles = good();
    expect(byName(await runDoctor(fakeEnv(doubles)), "dotfiles").status).toBe("not_installed");
    setEnv("TANDEM_DOTFILES_STATUS_COMMAND", '["dots-status","--quiet"]');
    doubles.runs["dots-status --quiet"] = { found: true, code: 0, stdout: "", stderr: "" };
    expect(byName(await runDoctor(fakeEnv(doubles)), "dotfiles").status).toBe("ok");
    doubles.runs["dots-status --quiet"] = { found: true, code: 2, stdout: "", stderr: "" };
    const dotfiles = byName(await runDoctor(fakeEnv(doubles)), "dotfiles");
    expect(dotfiles.status).toBe("degraded");
    expect(dotfiles.fix.length).toBeGreaterThan(0);
  });

  test("decider: disabled, reachable fake server ok, unreachable endpoint down", async () => {
    const server = Bun.serve({ port: 0, fetch: (req) => new Response(new URL(req.url).pathname === "/v1/models" ? "{}" : "no", { status: new URL(req.url).pathname === "/v1/models" ? 200 : 404 }) });
    try {
      setEnv("TANDEM_DECIDER_ENABLED", "false");
      expect(byName(await runDoctor(fakeEnv(good())), "decider").status).toBe("disabled");
      setEnv("TANDEM_DECIDER_ENABLED", undefined);
      setEnv("TANDEM_DECIDER_ENDPOINTS", `http://127.0.0.1:${server.port}/v1/systemone`);
      expect(byName(await runDoctor(fakeEnv(good())), "decider").status).toBe("ok");
      setEnv("TANDEM_DECIDER_ENDPOINTS", "http://127.0.0.1:9/v1/systemone");
      const decider = byName(await runDoctor(fakeEnv(good())), "decider");
      expect(decider.status).toBe("down");
      expect(decider.fix.length).toBeGreaterThan(0);
    } finally {
      await server.stop(true);
    }
  });

  test("decider: #host fragment yields /v1/models and is forwarded as Host", async () => {
    expect(modelsUrl("http://127.0.0.1:11438/v1/systemone#host=127.0.0.1:18089")).toBe("http://127.0.0.1:11438/v1/models");
    expect(endpointHost("http://127.0.0.1:11438/v1/systemone#host=127.0.0.1:18089")).toBe("127.0.0.1:18089");
    expect(modelsUrl("http://127.0.0.1:11438/v1/systemone")).toBe("http://127.0.0.1:11438/v1/models");
    expect(endpointHost("http://127.0.0.1:11438/v1/systemone")).toBeNull();
    const seen: { url: string; init?: RequestInit }[] = [];
    const env = fakeEnv(good(), {
      fetch: async (url, init) => {
        seen.push(init === undefined ? { url } : { url, init });
        return new Response("{}");
      },
    });
    const baseConfig = loadConfig();
    const withHost = await deciderCheck(env, {
      ...baseConfig,
      decider: { ...baseConfig.decider, enabled: true, endpoints: ["http://127.0.0.1:11438/v1/systemone#host=127.0.0.1:18089"] },
    });
    expect(withHost.status).toBe("ok");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("http://127.0.0.1:11438/v1/models");
    expect((seen[0]?.init?.headers as Record<string, string> | undefined)?.host).toBe("127.0.0.1:18089");
    seen.length = 0;
    const plain = await deciderCheck(env, {
      ...baseConfig,
      decider: { ...baseConfig.decider, enabled: true, endpoints: ["http://127.0.0.1:11438/v1/systemone"] },
    });
    expect(plain.status).toBe("ok");
    expect(seen[0]?.url).toBe("http://127.0.0.1:11438/v1/models");
    expect(seen[0]?.init).toBeUndefined();
  });

  test("journal is degraded while an action's effect is unknown", async () => {
    appendJournal({ kind: "action.dispatching", ctl_epoch: 0, action_id: "a1" });
    expect(byName(await runDoctor(fakeEnv(good())), "journal").status).toBe("degraded");
  });

  test("skill lists harness directories that contain tandem", async () => {
    mkdirSync(join(base, "home", ".agents", "skills", "tandem"), { recursive: true });
    expect(byName(await runDoctor(fakeEnv(good())), "skill").status).toBe("ok");
  });

  test("the real runner resolves programs through this process's PATH", async () => {
    setEnv("PATH", `${join(import.meta.dir, "shims", "presets", "no-rex")}:${process.env["PATH"] ?? ""}`);
    expect(await realDoctorEnv().run(["rex", "whoami", "--json"])).toEqual({ found: false });
  });

  test("no dotfiles tool is named in source", () => {
    const glob = new Bun.Glob("src/**/*.ts");
    for (const file of glob.scanSync({ cwd: repoRoot })) {
      expect(readFileSync(join(repoRoot, file), "utf8")).not.toMatch(/chezmoi|\bstow\b|yadm/);
    }
  });
});

describe("resolveTandemBin", () => {
  function fallbackBin(): string {
    return join(base, "fallback", "tandem");
  }

  function writeGenerated(state: string, text: string): void {
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "generated.json"), text);
  }

  test("returns the fallback when generated.json is absent", () => {
    expect(resolveTandemBin(join(base, "absent-state"), fallbackBin())).toBe(fallbackBin());
  });

  test("returns an absolute paths.tandem even when it is missing on disk", () => {
    const state = join(base, "state");
    const installed = join(base, "installed", "tandem");
    writeGenerated(state, JSON.stringify({ paths: { tandem: installed } }));
    expect(existsSync(installed)).toBe(false);
    expect(resolveTandemBin(state, fallbackBin())).toBe(installed);
  });

  test("returns the fallback when generated.json is malformed or names no absolute launcher", () => {
    const state = join(base, "state");
    writeGenerated(state, "{not json");
    expect(resolveTandemBin(state, fallbackBin())).toBe(fallbackBin());
    writeGenerated(state, JSON.stringify({ paths: { tandem: "relative/tandem" } }));
    expect(resolveTandemBin(state, fallbackBin())).toBe(fallbackBin());
    writeGenerated(state, JSON.stringify({ paths: {} }));
    expect(resolveTandemBin(state, fallbackBin())).toBe(fallbackBin());
    writeGenerated(state, JSON.stringify({}));
    expect(resolveTandemBin(state, fallbackBin())).toBe(fallbackBin());
  });

  test("realDoctorEnv picks up paths.tandem from TANDEM_STATE_DIR", () => {
    const state = join(base, "real-state");
    const installed = join(base, "installed", "tandem");
    writeGenerated(state, JSON.stringify({ paths: { tandem: installed } }));
    const previous = process.env["TANDEM_STATE_DIR"];
    process.env["TANDEM_STATE_DIR"] = state;
    try {
      expect(realDoctorEnv().tandemBin).toBe(installed);
    } finally {
      if (previous === undefined) delete process.env["TANDEM_STATE_DIR"];
      else process.env["TANDEM_STATE_DIR"] = previous;
    }
  });
});

async function runCommand(argv: string[], env: DoctorEnv): Promise<{ code: number; out: Record<string, unknown> }> {
  const log = spyOn(console, "log").mockImplementation(() => undefined);
  try {
    const code = await runWith(argv, env);
    return { code, out: JSON.parse(String(log.mock.calls[0]?.[0])) };
  } finally {
    log.mockRestore();
  }
}

describe("--contracts", () => {
  test("first run writes the baseline, a changed version rewrites it, a failing module breaks", async () => {
    const doubles = good();
    const first = await runCommand(["--json", "--contracts"], fakeEnv(doubles));
    expect(first.code).toBe(0);
    expect((first.out["contracts"] as { status: string }).status).toBe("ok");
    expect(JSON.parse(readFileSync(contractsPath(), "utf8")).versions.hypr).toBe(MEASURED.hyprland);

    doubles.hypr["version"] = { version: "0.58.0" };
    const changed = await runCommand(["--json", "--contracts"], fakeEnv(doubles));
    expect(changed.code).toBe(0);
    expect((changed.out["contracts"] as { status: string }).status).toBe("changed");
    const rewritten = readFileSync(contractsPath(), "utf8");
    expect(JSON.parse(rewritten).versions.hypr).toBe("0.58.0");

    doubles.reads.version = null;
    const broken = await runCommand(["--json", "--contracts"], fakeEnv(doubles));
    expect(broken.code).toBe(1);
    expect(broken.out["contracts"]).toMatchObject({ status: "broken", failing: ["module"] });
    expect(readFileSync(contractsPath(), "utf8")).toBe(rewritten);
  });

  test("without --contracts the exit is 0 even when core checks fail", async () => {
    const doubles = good();
    doubles.reads.version = null;
    const result = await runCommand(["--json"], fakeEnv(doubles));
    expect(result.code).toBe(0);
    expect((result.out["checks"] as unknown[]).length).toBe(18);
  });

  test("an unreadable baseline is replaced, not fatal", async () => {
    mkdirSync(join(contractsPath(), ".."), { recursive: true });
    writeFileSync(contractsPath(), "{not json");
    const result = await runCommand(["--json", "--contracts"], fakeEnv(good()));
    expect(result.code).toBe(0);
    expect((result.out["contracts"] as { status: string }).status).toBe("ok");
    expect(JSON.parse(readFileSync(contractsPath(), "utf8")).versions.hypr).toBe(MEASURED.hyprland);
  });
});

describe("bin/tandem doctor and _probe", () => {
  test("against doubles and the fake compositor: rex not_installed, decider down, spawn ok, exit 0", async () => {
    const fake = await FakeHypr.start();
    try {
      fake.setReply("version", JSON.stringify({ version: MEASURED.hyprland }));
      fake.onDispatch((dispatch) => {
        for (const action of dispatch.actions) {
          const token = action.name === "exec_cmd" ? /_probe ([A-Za-z0-9-]+)/.exec(String(action.args[0]))?.[1] : undefined;
          if (token !== undefined) writeFileSync(join(process.env["TANDEM_RUNTIME_DIR"] ?? "", `probe-${token}`), "");
        }
      });
      const shims = join(import.meta.dir, "shims");
      const doubles = join(base, "doubles");
      mkdirSync(doubles);
      for (const name of ["bsk", "omarchy-version"]) {
        writeFileSync(join(doubles, name), `#!/bin/sh\nexport TANDEM_SHIM_NAME=${name}\nexec bun "${join(shims, "shim.ts")}" "$@"\n`, { mode: 0o755 });
      }
      const script = join(base, "script.json");
      writeFileSync(script, JSON.stringify([
        { match: ["rex"], exit: 127 },
        { match: ["bsk", "status", "--json"], stdout: JSON.stringify({ daemon_version: "0.9.0", protocol_version: 3, browsers: [] }) },
        { match: ["omarchy-version"], stdout: `${MEASURED.omarchy}\n` },
      ]));
      const child = Bun.spawn([binPath, "doctor", "--json"], {
        cwd: repoRoot,
        stdout: "pipe",
        env: {
          ...process.env,
          PATH: `${join(shims, "presets", "no-rex")}:${doubles}:${join(shims, "bin")}:${process.env["PATH"] ?? ""}`,
          TANDEM_DECIDER_ENDPOINTS: "http://127.0.0.1:9/v1/systemone",
          TANDEM_SHIM_SCRIPT: script,
        },
      });
      const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      expect(code).toBe(0);
      const checks: Check[] = JSON.parse(text).checks;
      expectWellFormed(checks);
      expect(byName(checks, "rex").status).toBe("not_installed");
      expect(byName(checks, "decider").status).toBe("down");
      expect(byName(checks, "hypr").status).toBe("ok");
      expect(byName(checks, "spawn").status).toBe("ok");
      expect(byName(checks, "module").status).toBe("down");
      expect(byName(checks, "bsk").status).toBe("ok");
      expect(byName(checks, "measured").status).toBe("ok");
    } finally {
      await fake.stop();
    }
  });

  test("_probe writes the probe file, refuses a bad token and is not listed", async () => {
    const env = { ...process.env };
    const ok = Bun.spawn([binPath, "_probe", "tok.1-a"], { cwd: repoRoot, env });
    expect(await ok.exited).toBe(0);
    expect(existsSync(join(base, "runtime", "probe-tok.1-a"))).toBe(true);
    const bad = Bun.spawn([binPath, "_probe", "../x"], { cwd: repoRoot, env, stderr: "pipe" });
    expect(await bad.exited).toBe(2);
    for (const argv of [["--json"], ["-x", "--json"], ["tok", "extra", "--json"]]) {
      const usage = Bun.spawn([binPath, "_probe", ...argv], { cwd: repoRoot, env, stdout: "pipe", stderr: "pipe" });
      const [out, code] = await Promise.all([new Response(usage.stdout).text(), usage.exited]);
      expect(code).toBe(2);
      expect(JSON.parse(out)).toMatchObject({ ok: false, code: 2 });
    }
    expect(readdirSync(join(base, "runtime")).filter((file) => file.includes("json"))).toEqual([]);
    const help = Bun.spawn([binPath, "help", "--json"], { cwd: repoRoot, env, stdout: "pipe" });
    const names = JSON.parse(await new Response(help.stdout).text()).commands.map((item: { name: string }) => item.name);
    expect(names).toContain("doctor");
    expect(names).not.toContain("_probe");
  });
});
