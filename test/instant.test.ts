// allow: SIZE_OK — the plan names this one file for the catalogue, the phrases, the matcher tables and the say flow
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import type { FSWatcher } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ConfigError, defaultConfig } from "../src/core/config.ts";
import { EXIT } from "../src/core/exit.ts";
import { readJournal } from "../src/core/journal.ts";
import { HANDED_TAG } from "../src/core/ownership.ts";
import { snapshotFrom } from "../src/core/policy.ts";
import type { Origin, Ownership } from "../src/core/policy.ts";
import { readState } from "../src/core/state.ts";
import { CatalogError, indexCatalog, installedThemes, loadCatalog, parseCatalog } from "../src/door/catalog.ts";
import { CANDIDATE_LIMIT, INSTANT_DEFAULTS, decide, instantLists, rank } from "../src/door/instant.ts";
import type { Decision, DoorContext, HandoffReason } from "../src/door/instant.ts";
import { loadPhrases, matchPhrase } from "../src/door/phrases.ts";
import { run as runSay } from "../src/commands/say.ts";
import { actionRows } from "../src/commands/replay.ts";
import type { Phrase } from "../src/door/phrases.ts";
import { FakeHypr, fixtureClients } from "./support/fake-hypr.ts";
import { putDecision } from "./tools/approval-demo.ts";

const repoRoot = join(import.meta.dir, "..");
const binPath = join(repoRoot, "bin", "tandem");
const shimsDir = join(import.meta.dir, "shims", "bin");
const catalogText = readFileSync(join(import.meta.dir, "fixtures", "omarchy-commands.json"), "utf8");
const phrasesFixture = join(import.meta.dir, "fixtures", "door", "phrases.toml");

// Bun starts a child with the environment this process began with, whatever
// `process.env` holds by then, so a PATH set here in passing would leave the
// real `omarchy` in reach and a test would change the owner's volume. Every
// child below is therefore handed its whole environment, with this PATH: the
// doubles first, then bun and the system tools.
const CHILD_PATH = `${shimsDir}:${dirname(process.execPath)}:/usr/bin:/bin`;
if (Bun.which("omarchy", { PATH: CHILD_PATH }) !== join(shimsDir, "omarchy")) {
  throw new Error("the omarchy double is not the first omarchy on the test PATH; refusing to run");
}

const entries = parseCatalog(JSON.parse(catalogText));
const catalog = indexCatalog(entries);
const POLICY = snapshotFrom({ ...defaultConfig, instant: INSTANT_DEFAULTS }, undefined, []);
const THEMES = ["catppuccin", "catppuccin-latte", "tokyo-night"];
const NONE = { kind: "none" } as const;

function windowTarget(ownership: Ownership, classes: readonly string[] = ["org.tandem.fixture"]): DoorContext["target"] {
  return { kind: "window", stable_id: "18000026", classes, ownership };
}

function ctx(change: Partial<DoorContext> = {}): DoorContext {
  return { catalog, phrases: [], themes: THEMES, policy: POLICY, origin: "typed", target: NONE, ...change };
}

function instant(decision: Decision): Extract<Decision, { readonly kind: "instant" }> {
  if (decision.kind !== "instant") throw new Error(`expected an instant decision, got ${JSON.stringify(decision)}`);
  return decision;
}

// [utterance, arguments after `omarchy`, confirm]
const OS_CASES: readonly (readonly [string, string, boolean])[] = [
  ["把音量調小一點", "audio output volume lower", false],
  ["音量調大", "audio output volume raise", false],
  ["大聲一點", "audio output volume raise", false],
  ["小聲點", "audio output volume lower", false],
  ["音量調高 10", "audio output volume +10", false],
  ["音量調低十五", "audio output volume -15", false],
  ["靜音", "audio output volume mute-toggle", false],
  ["麥克風靜音", "audio input mute", false],
  ["調亮", "brightness display +5%", false],
  ["螢幕調暗一點", "brightness display 5%-", false],
  ["亮度 50", "brightness display 50%", false],
  ["亮度調到 80%", "brightness display 80%", false],
  ["鍵盤背光調亮", "brightness keyboard up", false],
  ["鍵盤背光關掉", "brightness keyboard off", false],
  ["夜燈", "toggle nightlight", false],
  ["勿擾模式", "toggle notification silencing", false],
  ["主題換成 tokyo night", "theme set tokyo-night", false],
  ["現在幾點", "notification time", false],
  ["電量", "notification battery", false],
  ["提醒我 10 分鐘後開會", "reminder 10 開會", false],
  ["提醒我半小時後喝水", "reminder 30 喝水", false],
  ["十分鐘後提醒我", "reminder 10", false],
  ["鎖定", "system lock", false],
  ["鎖螢幕", "system lock", false],
  ["關機", "system shutdown", true],
  ["重新開機", "system reboot", true],
  ["登出", "system logout", true],
  ["睡眠", "system suspend", true],
  ["turn the volume down", "audio output volume lower", false],
  ["Volume up 10", "audio output volume +10", false],
  ["louder", "audio output volume raise", false],
  ["mute", "audio output volume mute-toggle", false],
  ["mute the mic", "audio input mute", false],
  ["set brightness to 80%", "brightness display 80%", false],
  ["dim the screen", "brightness display 5%-", false],
  ["keyboard backlight up", "brightness keyboard up", false],
  ["night light", "toggle nightlight", false],
  ["do not disturb", "toggle notification silencing", false],
  ["switch theme to Catppuccin Latte", "theme set catppuccin-latte", false],
  ["what time is it", "notification time", false],
  ["battery level", "notification battery", false],
  ["remind me in 10 minutes to stretch", "reminder 10 stretch", false],
  ["lock the screen", "system lock", false],
  ["shut down", "system shutdown", true],
  ["restart the computer", "system reboot", true],
  ["log out", "system logout", true],
  ["sleep", "system suspend", true],
];

// [utterance, verb and argument, confirm when heard from the microphone]
const VERB_CASES: readonly (readonly [string, readonly string[], boolean])[] = [
  ["workspace 4", ["workspace", "4"], false],
  ["切到工作區三", ["workspace", "3"], false],
  ["go to workspace 2", ["workspace", "2"], false],
  ["全螢幕", ["fullscreen", "on"], false],
  ["取消全螢幕", ["fullscreen", "off"], false],
  ["toggle fullscreen", ["fullscreen", "toggle"], false],
  ["浮動", ["float", "on"], false],
  ["取消浮動", ["float", "off"], false],
  ["平鋪", ["float", "off"], false],
  ["tile this window", ["float", "off"], false],
  ["關閉視窗", ["close"], true],
  ["close this window", ["close"], true],
];

const HANDOFF_CASES: readonly (readonly [string, HandoffReason])[] = [
  ["音量 30", "not_exact"],
  ["音量調到 30", "not_exact"],
  ["set volume to 30", "not_exact"],
  ["亮度 150", "not_exact"],
  ["開夜燈", "not_exact"],
  ["主題 不存在", "not_exact"],
  ["提醒我", "not_exact"],
  ["工作區 11", "not_exact"],
  ["關閉", "not_exact"],
  ["關閉所有視窗", "not_exact"],
  ["close all windows", "not_exact"],
  ["截圖", "no_match"],
  ["take a screenshot", "not_exact"],
  ["休眠", "no_match"],
  ["hibernate", "not_exact"],
  ["reboot to firmware", "not_exact"],
  ["重啟到 BIOS", "not_exact"],
  ["unlock", "no_match"],
  ["幫我重構這個函式", "no_match"],
  ["播放音樂", "no_match"],
  ["把音量調小一點; rm -rf ~", "not_exact"],
  ["關機; rm -rf ~", "not_exact"],
  ["提醒我 5 分鐘後開會; rm -rf ~", "not_exact"],
  ["volume down $(reboot)", "not_exact"],
  ["louder | reboot", "not_exact"],
  ["音".repeat(201), "too_long"],
];

describe("catalogue", () => {
  test("the defaults are the routes and verbs the plan names", () => {
    expect(INSTANT_DEFAULTS).toEqual({
      allow_routes: [
        "omarchy audio output volume",
        "omarchy audio input mute",
        "omarchy brightness display",
        "omarchy brightness keyboard",
        "omarchy toggle nightlight",
        "omarchy toggle notification silencing",
        "omarchy theme set",
        "omarchy notification time",
        "omarchy notification battery",
        "omarchy reminder",
        "omarchy system lock",
        "omarchy system",
      ],
      confirm_routes: ["omarchy system"],
      window_verbs: ["workspace", "fullscreen", "float", "close"],
      confirm_window_verbs: ["close"],
    });
  });

  test("every default allow route is in the captured catalogue and needs no root", () => {
    for (const route of INSTANT_DEFAULTS.allow_routes) {
      const entry = catalog.entries.find((candidate) => candidate.route === route);
      expect({ route, found: entry !== undefined, requires_sudo: entry?.requires_sudo }).toEqual({ route, found: true, requires_sudo: false });
    }
  });

  test("an empty configured list takes its default; a configured one is kept", () => {
    expect(instantLists(defaultConfig.instant)).toEqual(INSTANT_DEFAULTS);
    const lists = instantLists({ ...defaultConfig.instant, allow_routes: ["omarchy system lock"] });
    expect(lists.allow_routes).toEqual(["omarchy system lock"]);
    expect(lists.confirm_window_verbs).toEqual(["close"]);
  });

  test("hidden entries are dropped and an entry without its sudo flag is refused", () => {
    const shown = { route: "omarchy shown", requires_sudo: false, hidden: false };
    const hidden = { route: "omarchy hidden", requires_sudo: false, hidden: true };
    expect(parseCatalog({ ok: true, commands: [shown, hidden] }).map((entry) => entry.route)).toEqual(["omarchy shown"]);
    expect(() => parseCatalog({ ok: true, commands: [{ route: "omarchy unknown" }] })).toThrow(CatalogError);
    expect(() => parseCatalog({ ok: true })).toThrow(CatalogError);
  });

  test("an argv resolves to the longest route, by route, alias or binary", () => {
    expect(catalog.resolve(["omarchy", "system", "shutdown"])).toMatchObject({ entry: { route: "omarchy system" }, args: ["shutdown"] });
    expect(catalog.resolve(["omarchy", "system", "lock"])).toMatchObject({ entry: { route: "omarchy system lock" }, args: [] });
    expect(catalog.resolve(["omarchy", "shutdown"])).toMatchObject({ entry: { route: "omarchy system" }, args: [] });
    expect(catalog.resolve(["/usr/bin/omarchy-system", "hibernate"])).toMatchObject({ entry: { route: "omarchy system" }, args: ["hibernate"] });
    expect(catalog.resolve(["touch", "/tmp/x"])).toBeUndefined();
  });

  test("at most eight candidates are kept, the exact one first", () => {
    const candidates = rank("turn the volume down", { catalog, themes: THEMES });
    expect(candidates.length).toBeLessThanOrEqual(CANDIDATE_LIMIT);
    expect(candidates[0]).toMatchObject({ id: "omarchy audio output volume", match: { run: "command", args: ["lower"] } });
    expect(rank("close all windows", { catalog, themes: THEMES }).length).toBe(CANDIDATE_LIMIT);
  });

  test("installed themes are the folders under the Omarchy path", () => {
    const base = mkdtempSync(join(tmpdir(), "tandem-themes-"));
    const saved = process.env["OMARCHY_PATH"];
    try {
      mkdirSync(join(base, "themes", "door-test-theme"), { recursive: true });
      process.env["OMARCHY_PATH"] = base;
      expect(installedThemes()).toContain("door-test-theme");
    } finally {
      if (saved === undefined) delete process.env["OMARCHY_PATH"];
      else process.env["OMARCHY_PATH"] = saved;
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("decide: commands", () => {
  test.each(OS_CASES)("%s -> omarchy %s", (text, args, confirm) => {
    const decision = instant(decide(text, ctx()));
    expect(decision).toMatchObject({ run: "command", via: "exact", confirm });
    expect(decision.argv.join(" ")).toBe(`omarchy ${args}`);
  });

  test("關機 is the route omarchy system with shutdown, and waits for approval", () => {
    expect(decide("關機", ctx())).toEqual({
      kind: "instant",
      run: "command",
      argv: ["omarchy", "system", "shutdown"],
      confirm: true,
      via: "exact",
      route: "omarchy system",
    });
  });

  test.each(HANDOFF_CASES)("%s hands off (%s)", (text, reason) => {
    for (const origin of ["typed", "microphone"] as const) {
      expect(decide(text, ctx({ origin, target: windowTarget("owned") }))).toEqual({ kind: "handoff", reason });
    }
  });

  test("a route that needs root is never instant", () => {
    const rooted = indexCatalog(entries.map((entry) => (entry.route === "omarchy audio output volume" ? { ...entry, requires_sudo: true } : entry)));
    expect(decide("把音量調小一點", ctx({ catalog: rooted }))).toEqual({ kind: "handoff", reason: "requires_sudo" });

    const sudo = entries.find((entry) => entry.requires_sudo);
    if (sudo === undefined) throw new Error("the captured catalogue lists commands that need root");
    const phrases: Phrase[] = [{ say: ["開後門"], run: sudo.route.split(" ") }];
    const allowed = { ...POLICY, allow_routes: [...POLICY.allow_routes, sudo.route] };
    expect(decide("開後門", ctx({ phrases, policy: allowed }))).toEqual({ kind: "handoff", reason: "requires_sudo" });
  });

  test("a route outside the allow list, or missing from the catalogue, is never run", () => {
    const narrowed = { ...POLICY, allow_routes: ["omarchy system lock"] };
    expect(decide("把音量調小一點", ctx({ policy: narrowed }))).toEqual({ kind: "handoff", reason: "route_not_allowed" });
    expect(decide("鎖定", ctx({ policy: narrowed }))).toMatchObject({ kind: "instant", confirm: false });
    const without = indexCatalog(entries.filter((entry) => entry.route !== "omarchy system lock"));
    expect(decide("鎖定", ctx({ catalog: without }))).toEqual({ kind: "handoff", reason: "route_missing" });
  });

  test("no input yields a forbidden command", () => {
    const forbidden = /^omarchy (?:hyprland window close all|capture screenshot|screenshot|system (?:firmware|hibernate)|hibernate)\b/;
    const texts = [...OS_CASES, ...VERB_CASES, ...HANDOFF_CASES].map(([text]) => text);
    const phrases: Phrase[] = [
      { say: ["全部關掉"], run: ["omarchy", "hyprland", "window", "close", "all"] },
      { say: ["拍螢幕"], run: ["omarchy", "capture", "screenshot"] },
      { say: ["拍一張"], run: ["omarchy", "screenshot"] },
      { say: ["進韌體"], run: ["omarchy", "system", "firmware"] },
      { say: ["冬眠"], run: ["omarchy", "system", "hibernate"] },
      { say: ["冬眠二"], run: ["omarchy", "hibernate"] },
      { say: ["冬眠三"], run: ["omarchy-system", "hibernate"] },
    ];
    for (const text of [...texts, ...phrases.flatMap((phrase) => phrase.say)]) {
      for (const origin of ["typed", "file", "microphone"] as const) {
        const decision = decide(text, ctx({ phrases, origin, target: windowTarget("owned") }));
        if (decision.kind === "instant") expect(decision.argv.join(" ")).not.toMatch(forbidden);
        if (decision.kind === "instant" && decision.run === "command" && decision.route === "omarchy system") {
          expect(["suspend", "logout", "reboot", "shutdown"]).toContain(decision.argv[2] ?? "");
          expect(decision.confirm).toBe(true);
        }
      }
    }
    expect(decide("拍螢幕", ctx({ phrases }))).toEqual({ kind: "handoff", reason: "route_not_allowed" });
    expect(decide("進韌體", ctx({ phrases }))).toEqual({ kind: "handoff", reason: "arguments_not_allowed" });
    expect(decide("冬眠三", ctx({ phrases }))).toEqual({ kind: "handoff", reason: "arguments_not_allowed" });
  });
});

describe("decide: window verbs", () => {
  test.each(VERB_CASES)("%s -> %j", (text, argv, confirmFromMicrophone) => {
    const spoken = instant(decide(text, ctx({ origin: "microphone", target: windowTarget("none") })));
    expect(spoken).toMatchObject({ run: "window_verb", verb: argv[0], argv, via: "exact", confirm: confirmFromMicrophone });
    for (const origin of ["typed", "file"] as const) {
      expect(instant(decide(text, ctx({ origin, target: windowTarget("none") }))).confirm).toBe(true);
    }
  });

  test("typed text runs unasked only on a window that is owned or handed over", () => {
    const confirm = (origin: Origin, ownership: Ownership): boolean =>
      instant(decide("取消浮動", ctx({ origin, target: windowTarget(ownership) }))).confirm;
    expect(confirm("typed", "none")).toBe(true);
    expect(confirm("file", "none")).toBe(true);
    expect(confirm("microphone", "none")).toBe(false);
    expect(confirm("typed", "owned")).toBe(false);
    expect(confirm("typed", "handed_over")).toBe(false);
  });

  test("close waits for approval whoever asks and whatever the window", () => {
    for (const origin of ["typed", "microphone"] as const) {
      for (const ownership of ["none", "owned", "handed_over"] as const) {
        expect(instant(decide("關閉視窗", ctx({ origin, target: windowTarget(ownership) }))).confirm).toBe(true);
      }
    }
  });

  test("a verb on a window carries the pinned window; workspace carries none", () => {
    expect(decide("全螢幕", ctx({ target: windowTarget("owned") }))).toMatchObject({ target: "18000026" });
    expect(decide("全螢幕", ctx())).toEqual({ kind: "handoff", reason: "no_target" });
    const workspace = instant(decide("workspace 4", ctx({ origin: "microphone", target: windowTarget("owned") })));
    expect("target" in workspace).toBe(false);
    expect(instant(decide("workspace 4", ctx())).confirm).toBe(true);
  });

  test("a verb outside the configured verbs hands off; a denied window class is refused", () => {
    const fewer = { ...POLICY, window_verbs: ["workspace"] };
    expect(decide("全螢幕", ctx({ policy: fewer, target: windowTarget("owned") }))).toEqual({ kind: "handoff", reason: "verb_not_allowed" });
    const secret = windowTarget("owned", ["1Password"]);
    expect(decide("全螢幕", ctx({ origin: "microphone", target: secret }))).toEqual({ kind: "refused", reason: "deny_class" });
  });
});

describe("phrases", () => {
  const phrases: Phrase[] = [
    { say: ["測試口令", "Test Phrase"], run: ["touch", "/tmp/never-run"] },
    { say: ["晚安"], run: ["omarchy", "system", "shutdown"] },
    { say: ["離開一下"], run: ["omarchy", "system", "lock"] },
    { say: ["音量"], run: ["true"] },
  ];

  test.each(["測試口令", " 測試 口令！", "「測試口令」。", "test phrase", "ＴＥＳＴ　ＰＨＲＡＳＥ?"])("%s matches whole, after normalising", (text) => {
    expect(matchPhrase(phrases, text)?.run).toEqual(["touch", "/tmp/never-run"]);
    expect(decide(text, ctx({ phrases }))).toEqual({ kind: "instant", run: "command", argv: ["touch", "/tmp/never-run"], confirm: false, via: "phrase" });
  });

  test("a phrase is never matched in part", () => {
    for (const text of ["測試口令一下", "測試", "測試口令; rm -rf ~", ""]) expect(matchPhrase(phrases, text)).toBeUndefined();
    expect(decide("測試口令; rm -rf ~", ctx({ phrases }))).toMatchObject({ kind: "handoff" });
  });

  test("a phrase comes before the verb tables and still passes the route rules", () => {
    expect(decide("音量", ctx({ phrases }))).toMatchObject({ via: "phrase", argv: ["true"] });
    expect(decide("晚安", ctx({ phrases }))).toMatchObject({ via: "phrase", route: "omarchy system", confirm: true });
    expect(decide("離開一下", ctx({ phrases }))).toMatchObject({ via: "phrase", route: "omarchy system lock", confirm: false });
  });

  test("the phrases file: the fixture loads, a missing file is empty, a wrong one is an error", () => {
    expect(loadPhrases(phrasesFixture)).toEqual([{ say: ["測試口令"], run: ["touch", "/tmp/tandem-door-phrase.touched"] }]);
    const base = mkdtempSync(join(tmpdir(), "tandem-phrases-"));
    try {
      expect(loadPhrases(join(base, "absent.toml"))).toEqual([]);
      const wrong = [
        '[[phrase]]\nsay = ["a"]\n',
        '[[phrase]]\nsay = []\nrun = ["true"]\n',
        '[[phrase]]\nsay = ["!!"]\nrun = ["true"]\n',
        '[[phrase]]\nsay = ["a"]\nrun = ["true"]\nshell = "x"\n',
        '[[phrase]]\nsay = ["Hi"]\nrun = ["true"]\n[[phrase]]\nsay = ["hi!"]\nrun = ["false"]\n',
        'other = 1\n',
        '[[phrase]\n',
      ];
      for (const [index, text] of wrong.entries()) {
        const file = join(base, `wrong-${index}.toml`);
        writeFileSync(file, text);
        expect(() => loadPhrases(file)).toThrow(ConfigError);
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

// `tandem say` as a child process, against the fake compositor and the
// `omarchy` double, which serves the captured catalogue and logs every call.
describe("say", () => {
  const [clientA, clientB] = fixtureClients();
  // Window 18000026 belongs to this process, so its fingerprint is real.
  const mine = { ...clientA, pid: process.pid };
  const handed = { ...mine, tags: [HANDED_TAG] };
  let base = "";
  let fake: FakeHypr;
  let watcher: FSWatcher | undefined;
  let savedStateDir: string | undefined;

  beforeEach(async () => {
    base = mkdtempSync(join(tmpdir(), "tandem-say-"));
    mkdirSync(join(base, "omarchy"));
    writeFileSync(join(base, "omarchy", "version"), "test-omarchy-1\n");
    writeFileSync(join(base, "script.json"), JSON.stringify([{ match: ["omarchy", "commands", "--json"], stdout: catalogText }, { match: ["omarchy"] }]));
    writeFileSync(join(base, "phrases.toml"), `[[phrase]]\nsay = ["測試口令"]\nrun = ["touch", ${JSON.stringify(join(base, "touched"))}]\n`);
    // For readJournal() in this process; the child is told the same directory.
    savedStateDir = process.env["TANDEM_STATE_DIR"];
    process.env["TANDEM_STATE_DIR"] = join(base, "state");
    fake = await FakeHypr.start({ clients: [handed, clientB] });
  });

  afterEach(async () => {
    watcher?.close();
    watcher = undefined;
    await fake.stop();
    if (savedStateDir === undefined) delete process.env["TANDEM_STATE_DIR"];
    else process.env["TANDEM_STATE_DIR"] = savedStateDir;
    rmSync(base, { recursive: true, force: true });
  });

  interface Ran {
    readonly code: number;
    readonly report: Readonly<Record<string, unknown>>;
  }

  /** Runs `tandem say <args> --json` with nothing of the real desktop in its
   * environment: the doubles, the fake compositor and scratch directories. */
  async function tandem(args: readonly string[], extra: Readonly<Record<string, string>> = {}): Promise<Ran> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !key.startsWith("TANDEM_")) env[key] = value;
    }
    Object.assign(
      env,
      {
        PATH: CHILD_PATH,
        XDG_RUNTIME_DIR: fake.runtimeDir,
        HYPRLAND_INSTANCE_SIGNATURE: fake.instance,
        TANDEM_RUNTIME_DIR: join(fake.runtimeDir, "tandem"),
        TANDEM_STATE_DIR: join(base, "state"),
        TANDEM_CONFIG: join(base, "config"),
        TANDEM_PHRASES: join(base, "phrases.toml"),
        OMARCHY_PATH: join(base, "omarchy"),
        TANDEM_SHIM_SCRIPT: join(base, "script.json"),
        TANDEM_SHIM_LOG: join(base, "calls.jsonl"),
      },
      extra,
    );
    const proc = Bun.spawn([binPath, "say", ...args, "--json"], { cwd: repoRoot, env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return { code, report: JSON.parse(stdout) };
  }

  function calls(): string[] {
    const log = join(base, "calls.jsonl");
    if (!existsSync(log)) return [];
    return readFileSync(log, "utf8").split("\n").filter((line) => line !== "").map((line) => (JSON.parse(line) as { argv: string[] }).argv.join(" "));
  }

  // Every compositor call ends in the harmless `exec_cmd("true")`; it is left out.
  function actions(): unknown[] {
    return fake.dispatches.flatMap((sent) => sent.actions).filter((action) => action.name !== "exec_cmd");
  }

  function journalKinds(): string[] {
    return readJournal().map((entry) => [entry.kind, entry.outcome].filter(Boolean).join(" "));
  }

  /** Plays the owner's approve chord: answers the first pending approval
   * shown in the state file. The watch is in place before `say` starts. */
  function approveWhenAsked(): void {
    const runtime = join(fake.runtimeDir, "tandem");
    mkdirSync(runtime, { recursive: true });
    const watching = watch(runtime);
    watcher = watching;
    watching.on("change", () => {
      const pending = readState().pending_approval;
      if (pending === null) return;
      watching.close();
      putDecision(JSON.stringify({ id: pending.id, decision: "approve", payload_sha256: pending.payload_sha256, epoch: pending.epoch }));
    });
  }

  function stopLatch(): void {
    const runtime = join(fake.runtimeDir, "tandem");
    mkdirSync(runtime, { recursive: true });
    writeFileSync(join(runtime, "ctl"), "1 1\n");
  }

  test("an instant command starts the exact argv, and the catalogue is asked for once", async () => {
    const first = await tandem(["--text", "把音量調小一點"]);
    expect(first).toMatchObject({ code: EXIT.OK, report: { ok: true, kind: "instant", argv: ["omarchy", "audio", "output", "volume", "lower"], outcome: "applied", exit_code: 0 } });
    expect(calls()).toEqual(["commands --json", "audio output volume lower"]);
    expect(journalKinds()).toEqual(["action.dispatching", "action.applied applied"]);

    expect((await tandem(["--text", "大聲一點"])).code).toBe(EXIT.OK);
    expect(calls()).toEqual(["commands --json", "audio output volume lower", "audio output volume raise"]);
    expect(fake.requests).toEqual([]);
  });

  test("an applied command journals all three timing deltas", async () => {
    expect((await tandem(["--text", "把音量調小一點"])).code).toBe(EXIT.OK);
    const [row] = actionRows(readJournal());
    expect(row).toMatchObject({
      outcome: "applied",
      heard_to_understood_ms: expect.any(Number),
      understood_to_dispatched_ms: expect.any(Number),
      dispatched_to_effect_ms: expect.any(Number),
    });
  });

  test("a dry run prints the decision and starts nothing; so does a hand-off", async () => {
    const lower = await tandem(["--text", "把音量調小一點", "--dry-run"]);
    expect(lower).toMatchObject({ code: EXIT.OK, report: { ok: true, dry_run: true, kind: "instant", argv: ["omarchy", "audio", "output", "volume", "lower"], confirm: false, via: "exact" } });
    expect((await tandem(["--text", "關機", "--dry-run"])).report).toMatchObject({ kind: "instant", confirm: true, argv: ["omarchy", "system", "shutdown"] });
    // A hand-off's card comes from the fixture file, so the desktop is not read.
    const card = { TANDEM_CONTEXT_FILE: join(import.meta.dir, "fixtures", "context", "card.json") };
    expect((await tandem(["--text", "截圖", "--dry-run"], card)).report).toMatchObject({ kind: "handoff" });
    expect((await tandem(["--text", "幫我重構這個函式", "--dry-run"], card)).report).toMatchObject({ kind: "handoff" });
    expect(await tandem(["--text", "把音量調小一點; rm -rf ~", "--dry-run"], card)).toMatchObject({ code: EXIT.OK, report: { kind: "handoff" } });
    expect(calls()).toEqual(["commands --json"]);
    expect(journalKinds()).toEqual([]);
    expect(fake.requests).toEqual([]);
  });

  test("a phrase starts its own argv", async () => {
    expect(await tandem(["--text", "測試口令"])).toMatchObject({ code: EXIT.OK, report: { via: "phrase", outcome: "applied" } });
    expect(existsSync(join(base, "touched"))).toBe(true);
  });

  test("a command that fails is reported, not hidden", async () => {
    writeFileSync(join(base, "script.json"), JSON.stringify([{ match: ["omarchy", "commands", "--json"], stdout: catalogText }, { match: ["omarchy"], exit: 3 }]));
    expect(await tandem(["--text", "鎖定"])).toMatchObject({ code: EXIT.FAILURE, report: { ok: false, outcome: "failed", exit_code: 3 } });
    expect(calls()).toEqual(["commands --json", "system lock"]);
    expect(journalKinds()).toEqual(["action.dispatching", "action.not_applied failed"]);
    // A command that failed showed no effect, so it has no effect stamp.
    expect(actionRows(readJournal())[0]?.dispatched_to_effect_ms).toBeNull();
  });

  test("a confirmed command that is not approved starts nothing", async () => {
    const result = await tandem(["--text", "關機"], { TANDEM_APPROVAL_TIMEOUT_MS: "0" });
    expect(result).toMatchObject({ code: EXIT.REFUSED, report: { ok: false, confirm: true, outcome: "timeout" } });
    expect(calls()).toEqual(["commands --json"]);
    expect(readJournal().map((entry) => entry.kind)).toEqual(["approval.requested", "approval.resolved"]);
  });

  test("a verb on a handed-over window is dispatched to that window", async () => {
    const result = await tandem(["--text", "取消浮動", "--target", "18000026"]);
    expect(result).toMatchObject({ code: EXIT.OK, report: { run: "window_verb", confirm: false, target: "18000026", outcome: "applied" } });
    expect(actions()).toEqual([{ name: "window.float", args: [{ action: "off", window: "address:0xaaabb0bf1340" }] }]);
    expect(journalKinds()).toEqual(["action.dispatching", "action.applied applied"]);
  });

  test("without --target the active window is the one pinned", async () => {
    fake.setReply("activewindow", JSON.stringify(handed));
    expect(await tandem(["--text", "全螢幕"])).toMatchObject({ code: EXIT.OK, report: { target: "18000026" } });
    expect(actions()).toEqual([{ name: "window.fullscreen", args: [{ mode: "fullscreen", action: "set", window: "address:0xaaabb0bf1340" }] }]);
  });

  test("typed text aimed at a window that is not handed over waits, and acts once approved", async () => {
    fake.setClients([mine, clientB]);
    expect(await tandem(["--text", "取消浮動", "--target", "18000026", "--dry-run"])).toMatchObject({ code: EXIT.OK, report: { confirm: true } });
    expect(fake.dispatches).toEqual([]);

    approveWhenAsked();
    const result = await tandem(["--text", "取消浮動", "--target", "18000026"]);
    expect(result).toMatchObject({ code: EXIT.OK, report: { confirm: true, outcome: "applied" } });
    expect(actions()).toEqual([{ name: "window.float", args: [{ action: "off", window: "address:0xaaabb0bf1340" }] }]);
  });

  test("a verb that is not approved is not dispatched", async () => {
    fake.setClients([mine, clientB]);
    const result = await tandem(["--text", "關閉視窗", "--target", "18000026"], { TANDEM_APPROVAL_TIMEOUT_MS: "0" });
    expect(result).toMatchObject({ code: EXIT.REFUSED, report: { outcome: "timeout" } });
    expect(fake.dispatches).toEqual([]);
  });

  test("a target that is already gone is stale: exit 5 and nothing dispatched", async () => {
    for (const flags of [["--dry-run"], []]) {
      expect(await tandem(["--text", "取消浮動", "--target", "999", ...flags])).toEqual({
        code: EXIT.STALE_TARGET,
        report: { ok: false, error: "stale_target", code: EXIT.STALE_TARGET },
      });
    }
    expect(fake.dispatches).toEqual([]);
    expect(journalKinds()).toEqual([]);
  });

  test("a pinned window that goes away before the dispatch is stale: exit 5 and no action", async () => {
    const running = tandem(["--text", "取消浮動", "--target", "18000026"]);
    await fake.when(() => fake.requests.includes("j/clients"));
    fake.setClients([clientB]);
    expect(await running).toMatchObject({ code: EXIT.STALE_TARGET, report: { ok: false, outcome: "stale" } });
    expect(fake.dispatches.length).toBe(1);
    expect(actions()).toEqual([]);
    expect(journalKinds()).toEqual(["action.dispatching", "action.not_applied stale"]);
  });

  test("workspace N asks no window and goes through Omarchy's own workspace function", async () => {
    approveWhenAsked();
    const result = await tandem(["--text", "workspace 4"]);
    expect(fake.requests.filter((request) => !request.startsWith("/dispatch"))).toEqual([]);
    expect(fake.dispatches.length).toBe(1);
    expect(fake.dispatches[0]?.expression).toContain("hl.dispatch(o.workspaces.focus(4))");
    // The fake compositor has no `o`, so the call raises there: that is reported as a failure.
    expect(result).toMatchObject({ code: EXIT.FAILURE, report: { run: "window_verb", confirm: true, outcome: "failed" } });
    expect(journalKinds().slice(-2)).toEqual(["action.dispatching", "action.not_applied failed"]);
  });

  test("while stopped it only shows the caption 已停止 and exits 6", async () => {
    stopLatch();
    for (const args of [["--text", "把音量調小一點"], ["--text", "取消浮動", "--target", "18000026"], ["--text", "測試口令", "--dry-run"]]) {
      expect(await tandem(args)).toEqual({ code: EXIT.STOPPED, report: { ok: false, error: "stopped", code: EXIT.STOPPED } });
    }
    expect(readState().caption).toMatchObject({ text: "已停止", done: true });
    expect(calls()).toEqual([]);
    expect(fake.requests).toEqual([]);
    expect(existsSync(join(base, "touched"))).toBe(false);
    expect(journalKinds()).toEqual([]);
  });

  test("a caller cannot claim the microphone, and --text is required", async () => {
    // `tandem` appends --json, so ["--text"] is `say --text --json`: the flag is no utterance.
    for (const args of [["--text", "全螢幕", "--origin", "microphone"], ["--dry-run"], ["--text", "x", "--shell"], ["--text", " "], ["--text"], ["--text", "浮動", "--target"]]) {
      expect(await tandem(args)).toMatchObject({ code: EXIT.USAGE, report: { ok: false, code: EXIT.USAGE } });
    }
    expect(calls()).toEqual([]);
    expect(fake.requests).toEqual([]);
  });
});

// In-process: `process.env` is changed here, in the test process itself. Bun
// starts a child without an explicit `env` from the environment this process
// began with, so these PATH changes reach a child only when the spawn site
// hands over `{ ...process.env }`. The probe names exist nowhere on the
// host, and the fake `omarchy` answers are checked by path before the code
// under test runs, so no real binary or user state is ever reached.
describe("spawn env", () => {
  const SCRATCH_KEYS = ["PATH", "TANDEM_STATE_DIR", "TANDEM_RUNTIME_DIR", "TANDEM_CONFIG", "TANDEM_PHRASES", "OMARCHY_PATH"] as const;

  async function withEnv(env: Readonly<Record<string, string>>, body: () => Promise<void>): Promise<void> {
    const saved = SCRATCH_KEYS.map((key) => [key, process.env[key]] as const);
    for (const [key, value] of Object.entries(env)) process.env[key] = value;
    try {
      await body();
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  function executable(dir: string, name: string, body: string): string {
    const file = join(dir, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return file;
  }

  test("loadCatalog reaches its helper through an in-process mutated PATH", async () => {
    const base = mkdtempSync(join(tmpdir(), "tandem-env-catalog-"));
    try {
      const bin = join(base, "bin");
      mkdirSync(bin, { recursive: true });
      const marker = join(base, "helper-ran");
      const reply = JSON.stringify({ commands: [{ route: "omarchy env probe", requires_sudo: false }] });
      executable(bin, "tandem-env-probe-helper", `: > ${marker}\nprintf '%s' '${reply}'`);
      const fake = executable(bin, "omarchy", "tandem-env-probe-helper");
      await withEnv(
        {
          PATH: `${bin}:${process.env["PATH"] ?? ""}`,
          TANDEM_STATE_DIR: join(base, "state"),
          TANDEM_RUNTIME_DIR: join(base, "runtime"),
          TANDEM_CONFIG: join(base, "config"),
          OMARCHY_PATH: join(base, "omarchy-path"),
        },
        async () => {
          expect(Bun.which("omarchy", { PATH: process.env["PATH"] ?? "" })).toBe(fake);
          const probe = await loadCatalog();
          expect(probe.entries.map((entry) => entry.route)).toEqual(["omarchy env probe"]);
          expect(existsSync(marker)).toBe(true);
        },
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("say runs a phrase program found through an in-process mutated PATH", async () => {
    const base = mkdtempSync(join(tmpdir(), "tandem-env-say-"));
    try {
      const bin = join(base, "bin");
      mkdirSync(bin, { recursive: true });
      const marker = join(base, "phrase-ran");
      executable(bin, "tandem-env-probe-phrase", `: > ${marker}`);
      const reply = JSON.stringify({ commands: [{ route: "omarchy env probe", requires_sudo: false }] });
      const fake = executable(bin, "omarchy", `printf '%s' '${reply}'`);
      const phrases = join(base, "phrases.toml");
      writeFileSync(phrases, `[[phrase]]\nsay = ["env probe phrase"]\nrun = ["tandem-env-probe-phrase"]\n`);
      await withEnv(
        {
          PATH: `${bin}:${process.env["PATH"] ?? ""}`,
          TANDEM_STATE_DIR: join(base, "state"),
          TANDEM_RUNTIME_DIR: join(base, "runtime"),
          TANDEM_CONFIG: join(base, "config"),
          TANDEM_PHRASES: phrases,
          OMARCHY_PATH: join(base, "omarchy-path"),
        },
        async () => {
          const path = process.env["PATH"] ?? "";
          expect(Bun.which("omarchy", { PATH: path })).toBe(fake);
          expect(Bun.which("tandem-env-probe-phrase", { PATH: path })).toBe(join(bin, "tandem-env-probe-phrase"));
          expect(await runSay(["--text", "env probe phrase", "--json"])).toBe(EXIT.OK);
          expect(existsSync(marker)).toBe(true);
        },
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
