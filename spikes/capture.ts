// allow: SIZE_OK — plan todo 5 names this single spike file as the only deliverable code file
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EXIT, type ExitCode } from "../src/core/exit.ts";

type Verdict = "PASS" | "DEGRADED" | "BLOCKED";
type CmdResult = { readonly stdout: string; readonly stderr: string; readonly status: number };
type Fixture = {
  readonly id: string;
  readonly pid: number;
  readonly address: string;
  readonly stableId: string;
  readonly log: string;
};
type Shot =
  | { readonly kind: "frame"; readonly hash: string; readonly bytes: Uint8Array }
  | { readonly kind: "error"; readonly reason: string }
  | { readonly kind: "crash"; readonly signal: string };
type Trial = {
  readonly delayMs: number | null;
  readonly captures: number;
  readonly signalColour: boolean;
  readonly problem: string | null;
};
type Run = { readonly trials: readonly Trial[]; readonly fresh: boolean };
type Placement = "special" | "workspace" | "stacked";
type Measured = { readonly placement: Placement; readonly plain: Run; ruled: Run | null };
type Rule = { readonly name: string; readonly title: string; readonly effect: string; readonly tag: string };
type Added = { readonly reply: CmdResult; readonly configClean: boolean };
type Seen = {
  readonly outcome: "content" | "blank" | "error" | "unrecognised";
  readonly detail: string;
  readonly ruleTag: boolean;
};
type Spot = { readonly workspace: string; readonly box: string; readonly tags: readonly string[] };
type Live = {
  readonly prefix: readonly string[];
  readonly display: string;
  readonly workspace: string;
  readonly settleMs: number;
  readonly freeze: boolean;
  readonly open: Map<string, Fixture>;
  readonly fixtureFrames: Set<string>;
  readonly captureMs: number[];
};

const TRIALS = 30;
// The plan's bound: a change that no capture shows within two seconds is stale.
const FRESH_BOUND_MS = 2000;
// omarchy-agent-look-app gives one grim call five seconds.
const CAPTURE_BOUND_MS = 5000;
// launch.sh waits up to 15 s for a window and kill.sh up to 20 s for a group.
const SCRIPT_BOUND_MS = 30000;
// Six runs of thirty trials, each an open, a settle, the two second bound and a close.
const GUARD_BOUND_MS = 1800000;
const SETTLE_CAPTURES = 10;
const SPECIAL = "special:tandem-spike";
const RULES_GLOBAL = "_tandem_spike_capture_rules";
// The background the gtk4 fixture takes on SIGUSR1 (#7a1f1f).
const SIGNAL_RGB = [0x7a, 0x1f, 0x1f] as const;
// A refused frame is one colour apart from a small mark; a fixture's own frame is far below this.
const BLANK_SHARE = 0.99;
const ORDER: readonly Placement[] = ["special", "workspace", "stacked"];
const PLACEMENTS: Readonly<Record<Placement, { readonly key: string; readonly label: string }>> = {
  special: { key: "s", label: `hidden \`${SPECIAL}\`` },
  workspace: { key: "w", label: "ordinary workspace that is not shown" },
  stacked: { key: "k", label: "the same, under a second fixture" },
};
// Hyprland matches a rule pattern against the whole title.
const RULES = {
  renderUnfocused: {
    name: "tandem-spike-render-unfocused",
    title: "^tandem-fixture-ru-.*$",
    effect: "render_unfocused",
    tag: "tandem-spike-ru",
  },
  noScreenShare: {
    name: "tandem-spike-no-screen-share",
    title: "^tandem-fixture-nss$",
    effect: "no_screen_share",
    tag: "tandem-spike-nss",
  },
} as const satisfies Readonly<Record<string, Rule>>;
const STAGED = ["capture.json", "capture.md"] as const;

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = resolve(dirname(scriptPath), "..");
const isFault = Object.keys(process.env).some((key) => key.startsWith("TANDEM_SPIKE_"));

class SpikeError extends Error {
  readonly exitCode: ExitCode;
  constructor(message: string, exitCode: ExitCode) {
    super(message);
    this.exitCode = exitCode;
  }
}

function recordGet(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  const got: unknown = Reflect.get(value, key);
  return got;
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function parseJson(text: string, what: string): unknown {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch (e) {
    if (e instanceof SyntaxError) throw new SpikeError(`${what} is not valid JSON: ${e.message}`, EXIT.FAILURE);
    throw e;
  }
}

async function run(argv: readonly string[]): Promise<CmdResult> {
  const proc = Bun.spawn([...argv], {
    cwd: repoRoot,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: SCRIPT_BOUND_MS,
  });
  const [stdout, stderr, status] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, status };
}

// The one place a string becomes Lua source.
function luaString(text: string): string {
  let out = '"';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === "\\" || ch === '"') out += `\\${ch}`;
    else if (code < 32 || code === 127) out += `\\${String(code).padStart(3, "0")}`;
    else out += ch;
  }
  return `${out}"`;
}

// The call form config/defaults/hypr.json records: work, then a dispatcher.
function wrap(work: string): string {
  return `(function() ${work} return hl.dsp.exec_cmd("true") end)()`;
}

function reply(result: CmdResult): string {
  return `exit ${result.status}, stdout ${JSON.stringify(result.stdout.trim())}, stderr ${JSON.stringify(result.stderr.trim())}`;
}

function accepted(result: CmdResult): boolean {
  return result.status === 0 && result.stdout.trim() === "ok";
}

function hyprctl(prefix: readonly string[], args: readonly string[]): Promise<CmdResult> {
  return run(["hyprctl", ...prefix, ...args]);
}

async function hyprList(prefix: readonly string[], what: string): Promise<readonly unknown[]> {
  const res = await hyprctl(prefix, ["-j", what]);
  if (res.status !== 0) throw new SpikeError(`hyprctl ${what} failed: ${reply(res)}`, EXIT.FAILURE);
  const parsed = parseJson(res.stdout, `hyprctl -j ${what}`);
  if (!Array.isArray(parsed)) throw new SpikeError(`hyprctl -j ${what} is not an array`, EXIT.FAILURE);
  const list: readonly unknown[] = parsed;
  return list;
}

// The live instance, resolved the way test/fixtures/lib.sh does, and the
// Wayland socket it names: grim needs it and an agent's shell has none.
async function resolveHypr(): Promise<{ readonly prefix: readonly string[]; readonly display: string }> {
  const res = await run(["hyprctl", "-i", "0", "instances", "-j"]);
  if (res.status !== 0) throw new SpikeError(`no Hyprland instance answers: ${reply(res)}`, EXIT.FAILURE);
  const parsed = parseJson(res.stdout, "hyprctl instances");
  const live: readonly unknown[] = Array.isArray(parsed) ? parsed : [];
  const inherited = process.env["HYPRLAND_INSTANCE_SIGNATURE"];
  const own = live.find((entry) => inherited !== undefined && inherited !== "" && recordGet(entry, "instance") === inherited);
  const display = textOf(recordGet(own ?? live[0], "wl_socket"));
  if (display === "") throw new SpikeError("no live Hyprland instance names its Wayland socket", EXIT.FAILURE);
  return { prefix: own === undefined ? ["-i", "0"] : [], display };
}

// While a window's open animation changes its size from frame to frame the
// compositor fails the capture, and grim 1.5.0 ends on SIGSEGV instead of
// reporting it. A fixture is therefore left alone for the longest animation
// this compositor is configured to run (speed is in tenths of a second).
async function longestAnimationMs(prefix: readonly string[]): Promise<number> {
  const first = (await hyprList(prefix, "animations"))[0];
  const entries: readonly unknown[] = Array.isArray(first) ? first : [];
  let longest = 0;
  for (const entry of entries) {
    const speed = recordGet(entry, "speed");
    if (recordGet(entry, "enabled") === true && typeof speed === "number") longest = Math.max(longest, speed);
  }
  return Math.ceil(longest * 100);
}

// An id no workspace has, well away from the ones number keys reach.
async function unusedWorkspace(prefix: readonly string[]): Promise<string> {
  const used = new Set((await hyprList(prefix, "workspaces")).map((workspace) => recordGet(workspace, "id")));
  for (let id = 91; id <= 99; id += 1) {
    if (!used.has(id)) return String(id);
  }
  throw new SpikeError("workspaces 91 to 99 are all in use", EXIT.FAILURE);
}

// One window, never an output or a region, read from a pipe: no image file exists at any time.
async function capture(live: Live, stableId: string): Promise<Shot> {
  const started = performance.now();
  const proc = Bun.spawn(["grim", "-T", stableId, "-t", "ppm", "-"], {
    env: { ...process.env, WAYLAND_DISPLAY: live.display },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: CAPTURE_BOUND_MS,
  });
  const [buffer, stderr, status] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  // The timeout ends grim with SIGTERM; any other signal is grim's own crash.
  if (proc.signalCode !== null && proc.signalCode !== "SIGTERM") return { kind: "crash", signal: String(proc.signalCode) };
  const bytes = new Uint8Array(buffer);
  if (status !== 0 || bytes.length === 0) return { kind: "error", reason: `grim exit ${status}: ${stderr.trim()}` };
  live.captureMs.push(performance.now() - started);
  return { kind: "frame", bytes, hash: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") };
}

// Every crashed grim raises a crash notice on the desktop, so a run never
// goes on after one.
function uncrashed(shot: Shot): Exclude<Shot, { kind: "crash" }> {
  if (shot.kind === "crash") {
    throw new SpikeError(`grim ended on ${shot.signal}; the run stops here so that no further crash is caused`, EXIT.FAILURE);
  }
  return shot;
}

// The pixel bytes of a binary PPM as grim writes it: "P6", width, height and
// 255, each followed by one whitespace byte.
function ppmPixels(bytes: Uint8Array): Uint8Array | null {
  const fields: string[] = [];
  let at = 0;
  while (fields.length < 4) {
    let field = "";
    for (; at < bytes.length; at += 1) {
      const code = bytes[at] ?? 0;
      if (code === 32 || (code >= 9 && code <= 13)) break;
      field += String.fromCharCode(code);
    }
    if (field === "") return null;
    fields.push(field);
    at += 1;
  }
  const [magic, width, height, depth] = fields;
  if (magic !== "P6" || depth !== "255") return null;
  const pixels = bytes.subarray(at);
  return pixels.length > 0 && pixels.length === Number(width) * Number(height) * 3 ? pixels : null;
}

type Colours = { readonly dominant: string; readonly dominantShare: number; readonly signalShare: number };

function colours(bytes: Uint8Array): Colours | null {
  const pixels = ppmPixels(bytes);
  if (pixels === null) return null;
  const counts = new Map<number, number>();
  let signal = 0;
  for (let at = 0; at < pixels.length; at += 3) {
    const [r, g, b] = [pixels[at] ?? 0, pixels[at + 1] ?? 0, pixels[at + 2] ?? 0];
    const colour = (r << 16) | (g << 8) | b;
    counts.set(colour, (counts.get(colour) ?? 0) + 1);
    if (Math.abs(r - SIGNAL_RGB[0]) <= 2 && Math.abs(g - SIGNAL_RGB[1]) <= 2 && Math.abs(b - SIGNAL_RGB[2]) <= 2) signal += 1;
  }
  let dominant = 0;
  let most = 0;
  for (const [colour, count] of counts) {
    if (count > most) [dominant, most] = [colour, count];
  }
  const total = pixels.length / 3;
  return { dominant: `#${dominant.toString(16).padStart(6, "0")}`, dominantShare: most / total, signalShare: signal / total };
}

function firstNonEmptyLine(text: string): string | null {
  for (const line of text.split("\n")) {
    if (line.trim() !== "") return line.trim();
  }
  return null;
}

async function launch(live: Live, id: string): Promise<Fixture> {
  const res = await run([join(repoRoot, "test", "fixtures", "launch.sh"), "gtk4", "--id", id]);
  if (res.status !== 0) {
    throw new SpikeError(
      `launch.sh ${id} exited ${res.status}: ${res.stderr.trim()}`,
      res.status === EXIT.TIMEOUT ? EXIT.TIMEOUT : EXIT.FAILURE,
    );
  }
  const record = parseJson(firstNonEmptyLine(res.stdout) ?? "", `launch.sh ${id} output`);
  const pid = recordGet(record, "pid");
  const stableId = recordGet(record, "stableId");
  const address = textOf(recordGet(record, "address"));
  if (typeof pid !== "number" || address === "" || (typeof stableId !== "string" && typeof stableId !== "number")) {
    throw new SpikeError(`launch.sh ${id} reported no window`, EXIT.FAILURE);
  }
  const fixture = { id, pid, address, stableId: String(stableId), log: textOf(recordGet(record, "log")) };
  live.open.set(id, fixture);
  return fixture;
}

async function close(live: Live, fixture: Fixture): Promise<void> {
  const res = await run([join(repoRoot, "test", "fixtures", "kill.sh"), "--id", fixture.id]);
  if (res.status !== 0) throw new SpikeError(`kill.sh ${fixture.id} exited ${res.status}: ${res.stderr.trim()}`, EXIT.FAILURE);
  rmSync(fixture.log, { force: true });
  live.open.delete(fixture.id);
}

async function spot(live: Live, fixture: Fixture): Promise<Spot> {
  const raw = (await hyprList(live.prefix, "clients")).find((client) => recordGet(client, "address") === fixture.address);
  if (raw === undefined) throw new SpikeError(`fixture window ${fixture.id} is gone`, EXIT.STALE_TARGET);
  const tags = recordGet(raw, "tags");
  return {
    workspace: textOf(recordGet(recordGet(raw, "workspace"), "name")),
    box: JSON.stringify([recordGet(raw, "at"), recordGet(raw, "size")]),
    tags: Array.isArray(tags) ? tags.filter((tag): tag is string => typeof tag === "string") : [],
  };
}

async function onScreen(live: Live, workspace: string): Promise<boolean> {
  return (await hyprList(live.prefix, "monitors")).some((monitor) =>
    ["activeWorkspace", "specialWorkspace"].some((slot) => textOf(recordGet(recordGet(monitor, slot), "name")) === workspace),
  );
}

async function moveToWorkspace(live: Live, fixture: Fixture): Promise<void> {
  const res = await hyprctl(live.prefix, [
    "dispatch",
    `hl.dsp.window.move({ workspace = ${luaString(live.workspace)}, follow = false, window = ${luaString(`address:${fixture.address}`)} })`,
  ]);
  if (!accepted(res)) throw new SpikeError(`moving ${fixture.id} failed: ${reply(res)}`, EXIT.FAILURE);
}

function invalid(problem: string): Trial {
  return { delayMs: null, captures: 0, signalColour: false, problem };
}

// The first capture of a hidden window can prompt one repaint that was
// waiting for a frame, so the baseline is the frame two captures agree on.
async function baseline(live: Live, target: Fixture): Promise<string | Trial> {
  let previous: string | null = null;
  for (let n = 0; n < SETTLE_CAPTURES; n += 1) {
    const shot = uncrashed(await capture(live, target.stableId));
    switch (shot.kind) {
      case "error":
        return invalid(`the baseline capture failed: ${shot.reason}`);
      case "frame":
        live.fixtureFrames.add(shot.hash);
        if (shot.hash === previous) return shot.hash;
        previous = shot.hash;
    }
  }
  return invalid(`the baseline did not settle in ${SETTLE_CAPTURES} captures`);
}

// The delay runs from the signal to the end of the first capture that differs.
async function awaitChange(live: Live, target: Fixture, base: string): Promise<Trial> {
  const sentAt = performance.now();
  if (!live.freeze) process.kill(target.pid, "SIGUSR1");
  for (let captures = 1; ; captures += 1) {
    const shot = uncrashed(await capture(live, target.stableId));
    const elapsed = performance.now() - sentAt;
    switch (shot.kind) {
      case "error":
        return invalid(`a capture failed: ${shot.reason}`);
      case "frame":
        if (shot.hash !== base) {
          const signalColour = (colours(shot.bytes)?.signalShare ?? 0) > 0.5;
          return { delayMs: Math.round(elapsed), captures, signalColour, problem: null };
        }
    }
    if (elapsed >= FRESH_BOUND_MS) {
      const told = live.freeze || readFileSync(target.log, "utf8").includes('"SIGUSR1"');
      return { delayMs: null, captures, signalColour: false, problem: told ? null : "the fixture never logged the signal" };
    }
  }
}

// One fixture per trial: its colour changes once. The second fixture of the
// stacked placement opens after the target, at the same place and size, and
// a newer floating window lies above an older one.
async function trial(live: Live, placement: Placement, id: string, rule: Rule | null): Promise<Trial> {
  const target = await launch(live, id);
  const cover = placement === "stacked" ? await launch(live, `${id}-cover`) : null;
  try {
    if (placement !== "special") {
      await moveToWorkspace(live, target);
      if (cover !== null) await moveToWorkspace(live, cover);
    }
    const at = await spot(live, target);
    if (at.workspace !== (placement === "special" ? SPECIAL : live.workspace)) return invalid(`the fixture is on ${at.workspace}`);
    if (await onScreen(live, at.workspace)) return invalid("the fixture's workspace is on screen");
    if (rule !== null && !at.tags.some((tag) => tag.startsWith(rule.tag))) return invalid("the fixture does not carry the rule");
    if (cover !== null) {
      const over = await spot(live, cover);
      if (over.workspace !== at.workspace || over.box !== at.box) return invalid("the second fixture does not cover the target");
    }
    await Bun.sleep(live.settleMs);
    const base = await baseline(live, target);
    return typeof base === "string" ? await awaitChange(live, target, base) : base;
  } finally {
    if (cover !== null) await close(live, cover);
    await close(live, target);
  }
}

async function measure(live: Live, placement: Placement, prefix: string, rule: Rule | null): Promise<Run> {
  const trials: Trial[] = [];
  for (let n = 1; n <= TRIALS; n += 1) {
    trials.push(await trial(live, placement, `${prefix}-${PLACEMENTS[placement].key}-${String(n).padStart(2, "0")}`, rule));
  }
  return { trials, fresh: trials.every((one) => one.delayMs !== null) };
}

async function configClean(live: Live): Promise<boolean> {
  return (await hyprList(live.prefix, "configerrors")).every((entry) => entry === "");
}

// The handle stays in a global so that a later dispatch can disable the rule.
async function addRule(live: Live, rule: Rule): Promise<Added> {
  const spec = `{ name = ${luaString(rule.name)}, match = { title = ${luaString(rule.title)} }, ${rule.effect} = true, tag = ${luaString(`+${rule.tag}`)} }`;
  const result = await hyprctl(live.prefix, [
    "dispatch",
    wrap(`_G.${RULES_GLOBAL} = _G.${RULES_GLOBAL} or {} table.insert(_G.${RULES_GLOBAL}, hl.window_rule(${spec}))`),
  ]);
  return { reply: result, configClean: await configClean(live) };
}

function disableRules(live: Live): Promise<CmdResult> {
  return hyprctl(live.prefix, [
    "dispatch",
    wrap(
      `local rules = _G.${RULES_GLOBAL} or {} _G.${RULES_GLOBAL} = nil local failed = 0 ` +
        `for _, rule in ipairs(rules) do if not pcall(function() rule:set_enabled(false) end) then failed = failed + 1 end end ` +
        `if failed > 0 then error("tandem-spike: " .. failed .. " rule(s) still enabled") end`,
    ),
  ]);
}

// One capture of a fresh hidden fixture, and whether it carries the rule's tag.
async function captureOnce(live: Live, id: string, rule: Rule): Promise<Seen> {
  const fixture = await launch(live, id);
  try {
    const ruleTag = (await spot(live, fixture)).tags.some((tag) => tag.startsWith(rule.tag));
    await Bun.sleep(live.settleMs);
    const shot = await capture(live, fixture.stableId);
    switch (shot.kind) {
      case "crash":
        return { outcome: "error", detail: `grim ended on ${shot.signal}`, ruleTag };
      case "error":
        return { outcome: "error", detail: shot.reason, ruleTag };
      case "frame": {
        if (live.fixtureFrames.has(shot.hash)) return { outcome: "content", detail: "the frame an unruled fixture gives", ruleTag };
        const seen = colours(shot.bytes);
        if (seen === null) return { outcome: "unrecognised", detail: "not a PPM frame", ruleTag };
        const detail = `${(seen.dominantShare * 100).toFixed(1)}% of the frame is ${seen.dominant}`;
        return { outcome: seen.dominantShare >= BLANK_SHARE ? "blank" : "unrecognised", detail, ruleTag };
      }
    }
  } finally {
    await close(live, fixture);
  }
}

// Disables every rule and ends every fixture, each step even when the other failed.
async function sweep(live: Live): Promise<CmdResult> {
  try {
    return await disableRules(live);
  } finally {
    const killed = await run([join(repoRoot, "test", "fixtures", "kill.sh"), "--all"]);
    for (const fixture of live.open.values()) rmSync(fixture.log, { force: true });
    live.open.clear();
    if (killed.status !== 0) throw new SpikeError(`kill.sh --all exited ${killed.status}: ${killed.stderr.trim()}`, EXIT.FAILURE);
  }
}

async function versionOrNull(argv: readonly string[], extract: (text: string) => string | null): Promise<string | null> {
  let res: CmdResult;
  try {
    res = await run(argv);
  } catch (e) {
    // A program that is not installed has no version to record.
    if (e instanceof Error && recordGet(e, "code") === "ENOENT") return null;
    throw e;
  }
  return res.status === 0 ? extract(res.stdout) : null;
}

function quantile(sorted: readonly number[], q: number): number {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))] ?? 0;
}

function ascending(values: readonly number[]): readonly number[] {
  return [...values].sort((a, b) => a - b);
}

function row(placement: Placement, rule: string, result: Run): string {
  const shown = ascending(result.trials.flatMap((one) => (one.delayMs === null ? [] : [one.delayMs])));
  const bounded = ascending(result.trials.map((one) => one.delayMs ?? FRESH_BOUND_MS));
  const ms = (value: number): string => (shown.length === 0 ? "-" : `${value} ms`);
  return [
    "",
    PLACEMENTS[placement].label,
    rule,
    `${shown.length}/${result.trials.length}`,
    ms(quantile(shown, 0)),
    ms(quantile(shown, 0.5)),
    `${quantile(bounded, 0.95)} ms`,
    ms(quantile(shown, 1)),
    `${result.trials.filter((one) => one.signalColour).length}`,
    `${quantile(ascending(result.trials.map((one) => one.captures)), 0.5)}`,
    "",
  ].join(" | ").trim();
}

function problems(placement: Placement, rule: string, result: Run): readonly string[] {
  const counts = new Map<string, number>();
  for (const one of result.trials) {
    if (one.problem !== null) counts.set(one.problem, (counts.get(one.problem) ?? 0) + 1);
  }
  return [...counts].map(([problem, count]) => `- ${PLACEMENTS[placement].label}, ${rule}: ${count} trial(s) invalid, ${problem}.`);
}

function assertPublishable(name: string, text: string): void {
  // Short names are parts of ordinary words, so each counts only as a whole word.
  const names = [hostname(), userInfo().username].filter((word) => word !== "");
  const named = names.some((word) => new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text));
  if (named || text.includes(homedir()) || /\/home\/|\/Users\//.test(text)) {
    throw new SpikeError(`${name} would carry a home path, a user name or a host name; nothing was written`, EXIT.FAILURE);
  }
}

async function liveMain(stage: string): Promise<number> {
  const hypr = await resolveHypr();
  const live: Live = {
    ...hypr,
    workspace: await unusedWorkspace(hypr.prefix),
    settleMs: await longestAnimationMs(hypr.prefix),
    freeze: process.env["TANDEM_SPIKE_FREEZE"] === "1",
    open: new Map(),
    fixtureFrames: new Set(),
    captureMs: [],
  };
  const blocked: string[] = [];
  const degraded: string[] = [];
  try {
    // An interrupted earlier run may have left a rule or a fixture behind.
    await sweep(live);

    const measured: Measured[] = [];
    for (const placement of ORDER) measured.push({ placement, plain: await measure(live, placement, "cap", null), ruled: null });
    const stale = measured.filter((one) => !one.plain.fresh);
    const ruAdded = stale.length > 0 ? await addRule(live, RULES.renderUnfocused) : null;
    if (ruAdded !== null && accepted(ruAdded.reply)) {
      for (const one of stale) one.ruled = await measure(live, one.placement, "ru", RULES.renderUnfocused);
    }

    const nssAdded = await addRule(live, RULES.noScreenShare);
    const nssRuled = accepted(nssAdded.reply) ? await captureOnce(live, "nss", RULES.noScreenShare) : null;
    const disabled = await disableRules(live);
    const nssControl = await captureOnce(live, "nss", RULES.noScreenShare);
    const ruControl = ruAdded === null ? null : await captureOnce(live, "ru-probe", RULES.renderUnfocused);

    const windowsLeft = (await hyprList(live.prefix, "clients")).filter(
      (client) => textOf(recordGet(client, "title")).startsWith("tandem-fixture-") || textOf(recordGet(client, "class")).startsWith("org.tandem."),
    ).length;
    // pgrep prints the count and exits 1 when it is zero.
    const processesLeft = Number((await run(["pgrep", "-fc", "gtk4_fixture[.]py"])).stdout.trim());
    const workspaceGone = !(await hyprList(live.prefix, "workspaces")).some((workspace) => recordGet(workspace, "name") === live.workspace);
    const clean = await configClean(live);

    const decisive = measured.map((one) => (one.plain.fresh || one.ruled === null ? one.plain : one.ruled));
    const hiddenFresh = decisive.every((result) => result.fresh);
    const needsRule = hiddenFresh && stale.length > 0;
    const p95 = quantile(ascending(decisive.flatMap((result) => result.trials.map((one) => one.delayMs ?? FRESH_BOUND_MS))), 0.95);
    const nssMeasured =
      nssRuled !== null && nssRuled.ruleTag && nssRuled.outcome !== "unrecognised" && nssControl.outcome === "content" && !nssControl.ruleTag;
    const nssBlocks = nssMeasured && nssRuled !== null && (nssRuled.outcome === "blank" || nssRuled.outcome === "error");
    const rulesOff = accepted(disabled) && !nssControl.ruleTag && (ruControl === null || !ruControl.ruleTag);

    if (live.captureMs.length === 0) blocked.push("no capture of a fixture window succeeded");
    if (!hiddenFresh) degraded.push(`a window that is not on screen did not show a change within ${FRESH_BOUND_MS} ms in every trial`);
    if (!nssMeasured) degraded.push("the no_screen_share measurement could not be made");
    if (!rulesOff) degraded.push("a temporary rule still applies after the run");
    if (!clean || !nssAdded.configClean || ruAdded?.configClean === false) degraded.push("the compositor reported config errors");
    if (windowsLeft !== 0 || processesLeft !== 0) degraded.push(`${windowsLeft} fixture window(s) and ${processesLeft} fixture process(es) were left`);
    if (!workspaceGone) degraded.push(`workspace ${live.workspace} still exists`);
    const verdict: Verdict = blocked.length > 0 ? "BLOCKED" : degraded.length > 0 ? "DEGRADED" : "PASS";

    const group = (pattern: RegExp) => (text: string) => pattern.exec(text)?.[1] ?? null;
    const [hyprland, omarchy, sway, rex, grim] = await Promise.all([
      versionOrNull(["hyprctl", ...live.prefix, "version"], group(/Hyprland\s+(\S+)/)),
      versionOrNull(["omarchy", "version"], firstNonEmptyLine),
      versionOrNull(["sway", "--version"], group(/sway\s+version\s+(\S+)/i)),
      versionOrNull(["rex", "whoami", "--json"], (text) => {
        const version = recordGet(parseJson(text, "rex whoami"), "rex_version");
        return typeof version === "string" && version !== "" ? version : null;
      }),
      versionOrNull(["pacman", "-Q", "grim"], group(/grim\s+(\S+)/)),
    ]);
    const decision = {
      hidden_fresh: hiddenFresh,
      freshness_ms_p95: p95,
      needs_render_unfocused: needsRule,
      no_screen_share_blocks_toplevel_capture: nssBlocks,
      settle_ms_after_open: live.settleMs,
      measured_on: { hyprland, omarchy, sway, rex, date: new Date().toISOString().slice(0, 10) },
    };
    const show = (value: string | null): string => value ?? "unknown";
    const seen = (one: Seen | null): string => (one === null ? "not captured" : `${one.outcome} (${one.detail}); rule tag on the fixture: ${one.ruleTag ? "yes" : "no"}`);
    const took = ascending(live.captureMs);

    const md = [
      "# Capture spike: per-window capture freshness and screen-share rules",
      "",
      `Measured on: hyprland=${show(hyprland)}, omarchy=${show(omarchy)}, sway=${show(sway)}, rex=${show(rex)}, grim=${show(grim)}, date=${decision.measured_on.date}`,
      "",
      isFault
        ? "- Fault injection detected (a TANDEM_SPIKE_* variable is set): outputs written only under spikes/tmp/fault/."
        : "- Live run: decision written to config/defaults/capture.json.",
      ...(live.freeze ? ["- TANDEM_SPIKE_FREEZE=1: SIGUSR1 is never sent, so no fixture ever changes."] : []),
      "- gtk4 fixtures opened unfocused by `test/fixtures/launch.sh`. Nothing was focused, no workspace was switched, and no output or region was captured.",
      "- A capture is `grim -T <stableId> -t ppm -` read from a pipe: the pixels are hashed in memory and no image file is written.",
      `- Each fixture is left alone for ${live.settleMs} ms before its first capture, the longest animation this compositor is configured to run. During a window's open animation the compositor fails the frame and grim ends on SIGSEGV instead of reporting it; that was seen while this spike was written and the run does not provoke it.`,
      `- A trial: the baseline is the frame two consecutive captures agree on (the first capture of a hidden window can prompt one waiting repaint); then SIGUSR1 turns the fixture's background to #7a1f1f and captures follow back to back until the hash differs or ${FRESH_BOUND_MS} ms pass. The delay runs from the signal to the end of the first capture that differs. One fixture per trial, ${TRIALS} trials per row.`,
      `- One capture took a median of ${Math.round(quantile(took, 0.5))} ms (${took.length} captures, slowest ${Math.round(quantile(took, 1))} ms).`,
      "",
      "## Freshness of a window that is not on screen",
      "",
      `- The ordinary workspace is ${live.workspace}: unused before the run, never switched to, and checked before every trial not to be on any monitor.`,
      "- Stacked: a second fixture opened after the target, on the same workspace with the same position and size. Stacking order cannot be read back without showing the workspace; a newer floating window lies above an older one.",
      "",
      "| Where the fixture is | Rule | Fresh trials | Fastest | Median | p95, stale counted at the bound | Slowest | Changed frames showing #7a1f1f | Captures per trial, median |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      ...measured.flatMap((one) => [
        row(one.placement, "none", one.plain),
        ...(one.ruled === null ? [] : [row(one.placement, "`render_unfocused`", one.ruled)]),
      ]),
      "",
      ...measured.flatMap((one) => [
        ...problems(one.placement, "no rule", one.plain),
        ...(one.ruled === null ? [] : problems(one.placement, "`render_unfocused`", one.ruled)),
      ]),
      "## `render_unfocused` rule",
      "",
      ruAdded === null
        ? "- Not added: every placement was fresh without it."
        : `- Added through a dispatched \`hl.window_rule({ name, match = { title = "${RULES.renderUnfocused.title}" }, render_unfocused = true, tag })\` because a placement was stale: ${reply(ruAdded.reply)}; config errors afterwards: ${ruAdded.configClean ? "none" : "present"}. Each retested fixture carried the rule's tag, or its trial is listed as invalid above.`,
      "",
      "## `no_screen_share` rule",
      "",
      `- Added through a dispatched \`hl.window_rule({ name, match = { title = "${RULES.noScreenShare.title}" }, no_screen_share = true, tag })\`: ${reply(nssAdded.reply)}; config errors afterwards: ${nssAdded.configClean ? "none" : "present"}. A rule pattern has to match the whole title.`,
      `- \`grim -T\` on the hidden fixture titled \`tandem-fixture-nss\` with the rule: ${seen(nssRuled)}.`,
      `- The same title after the rule was disabled: ${seen(nssControl)}.`,
      `- \`no_screen_share_blocks_toplevel_capture\`: ${String(nssBlocks)}.`,
      "",
      "## Cleanup",
      "",
      `- Every temporary rule disabled with \`set_enabled(false)\`: ${reply(disabled)}. A fixture opened afterwards with a matching title carries no rule tag: ${rulesOff ? "confirmed" : "not confirmed"}${ruControl === null ? "" : " (both rules)"}.`,
      `- Config errors after the run: ${clean ? "none" : "present"}. Fixture windows left: ${windowsLeft}. Fixture processes left: ${processesLeft}. Workspace ${live.workspace} gone: ${workspaceGone ? "yes" : "no"}.`,
      "",
      "## Decision",
      "",
      `- \`hidden_fresh\`: ${String(hiddenFresh)}. \`needs_render_unfocused\`: ${String(needsRule)}. \`freshness_ms_p95\`: ${p95}.`,
      "- `tandem look` supports a window that is not on screen only when `hidden_fresh` is true, with the rule applied when `needs_render_unfocused`; otherwise `look` on such a window exits 7 with `hidden_capture_unsupported`.",
      "- `hidden_fresh` is true only when every trial of every placement showed the change within the bound, without the rule or with it.",
      `- \`settle_ms_after_open\`: ${live.settleMs}. A window is not captured sooner than this after it opens, because a capture during the open animation ends grim on SIGSEGV; every capture counted above came after that wait.`,
      "- BLOCKED when no capture of a fixture window succeeded at all. DEGRADED when `hidden_fresh` is false, or when a measurement above could not be made or cleaned up.",
      ...blocked.map((reason) => `- Blocked: ${reason}.`),
      ...degraded.map((reason) => `- Degraded: ${reason}.`),
    ];

    const staged: Readonly<Record<(typeof STAGED)[number], string>> = {
      "capture.json": `${JSON.stringify(decision, null, 2)}\n`,
      "capture.md": `${md.join("\n")}\n`,
    };
    for (const name of STAGED) {
      assertPublishable(name, staged[name]);
      writeFileSync(join(stage, name), staged[name]);
    }
    writeFileSync(join(stage, "verdict.txt"), verdict);
    return EXIT.OK;
  } finally {
    await sweep(live);
  }
}

function parseVerdict(text: string): Verdict {
  switch (text.trim()) {
    case "PASS":
      return "PASS";
    case "DEGRADED":
      return "DEGRADED";
    case "BLOCKED":
      return "BLOCKED";
    default:
      throw new SpikeError("the live phase staged no verdict", EXIT.FAILURE);
  }
}

// Runs the live phase once through the guard and promotes what it staged
// only when the guard passed. A fault run stages and writes under
// spikes/tmp/fault/ alone.
async function guardedMain(): Promise<number> {
  const fault = join(repoRoot, "spikes", "tmp", "fault");
  const stage = join(isFault ? fault : join(repoRoot, "spikes", "tmp"), `capture-stage-${process.pid}`);
  mkdirSync(stage, { recursive: true });
  try {
    const guard = Bun.spawn(
      [join(repoRoot, "test", "live", "guard.sh"), "run", "--", process.execPath, "run", scriptPath, "--live", stage],
      { cwd: repoRoot, stdin: "ignore", stdout: "pipe", stderr: "inherit", timeout: GUARD_BOUND_MS },
    );
    const [output, status] = await Promise.all([new Response(guard.stdout).text(), guard.exited]);
    process.stdout.write(output);
    const outcome = output.trimEnd().split("\n").pop() ?? "";
    if (outcome === "GUARD INCONCLUSIVE") {
      console.error("capture spike: inconclusive, the guard did not let the live phase run; nothing was written");
      return EXIT.INCONCLUSIVE;
    }
    if (outcome !== "GUARD PASS") {
      console.error("capture spike: the guard did not pass; nothing was written");
      return status === EXIT.GUARD_FAIL ? EXIT.GUARD_FAIL : EXIT.FAILURE;
    }
    if (status !== EXIT.OK) {
      console.error(`capture spike: the live phase failed with exit ${status}; nothing was written`);
      return status;
    }

    const verdict = parseVerdict(readFileSync(join(stage, "verdict.txt"), "utf8"));
    const targets: Readonly<Record<(typeof STAGED)[number], string>> = {
      "capture.json": isFault ? join(fault, "capture.json") : join(repoRoot, "config", "defaults", "capture.json"),
      "capture.md": isFault ? join(fault, "capture.md") : join(repoRoot, "spikes", "results", "capture.md"),
    };
    copyFileSync(join(stage, "capture.json"), targets["capture.json"]);
    writeFileSync(
      targets["capture.md"],
      `${readFileSync(join(stage, "capture.md"), "utf8")}\n## Guard\n\n- The live phase ran once through \`test/live/guard.sh run -- ...\`: ${outcome}.\n\nVERDICT: ${verdict}\n`,
    );
    console.log(`VERDICT: ${verdict}`);
    return verdict === "BLOCKED" ? EXIT.BLOCKED : EXIT.OK;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

async function main(): Promise<number> {
  const stage = process.argv[2] === "--live" ? process.argv[3] : undefined;
  try {
    return stage === undefined ? await guardedMain() : await liveMain(stage);
  } catch (e) {
    if (e instanceof SpikeError) {
      console.error(`capture spike: ${e.message}`);
      return e.exitCode;
    }
    throw e;
  }
}

process.exit(await main());
