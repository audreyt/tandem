// allow: SIZE_OK — plan todo 38 names this single spike file as the only deliverable code file
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import type { TandemConfig } from "../src/core/config.ts";
import { EXIT } from "../src/core/exit.ts";
import { choose, deciderFrom, type DeciderOption } from "../src/door/decider.ts";
import { parseWindows } from "../src/hypr/windows.ts";
import { FakeHypr, fixtureClients } from "../test/support/fake-hypr.ts";

// Todo 38: the front door, measured. Every row of test/fixtures/utterances.tsv
// goes through `tandem say --dry-run --json` once with the decider off and,
// when a configured endpoint answers, once per accept_p of ACCEPT_P_SWEEP with
// it on. Window verbs need a pinned window, so every run talks to a fake
// compositor holding one window of this process, passed as `--target`: no
// result depends on the owner's windows, and a dry run dispatches nothing.
// A run with a TANDEM_SPIKE_* variable or TANDEM_DECIDER_ENDPOINTS set is a
// fault run and writes under spikes/tmp/fault/ only (C6).

export const ACCEPT_P_SWEEP = [0.7, 0.8, 0.9, 0.95] as const;
export const PRECISION_FLOOR = 0.98;
/** The ceiling of the decider timeout, and the budget of each measured call. */
export const TIMEOUT_CAP_MS = 1500;
const ROW_COUNTS = { rows: 60, instant: 40, handoff: 20, zh: 30, en: 30 } as const;

export class BenchError extends Error {
  override readonly name = "BenchError";
}

export type Lang = "zh" | "en";
export type Expected = { readonly kind: "instant"; readonly route: string } | { readonly kind: "handoff" };

export interface Row {
  readonly line: number;
  readonly text: string;
  readonly lang: Lang;
  readonly expected: Expected;
}

function expectedOf(label: string, line: number): Expected {
  if (label === "handoff") return { kind: "handoff" };
  const route = label.startsWith("instant:") ? label.slice("instant:".length) : "";
  if (route === "") throw new BenchError(`utterances line ${line}: expected is instant:<route> or handoff, not ${JSON.stringify(label)}`);
  return { kind: "instant", route };
}

/** The rows of utterances.tsv, `text<TAB>expected` each; a file of another shape is an error. */
export function parseUtterances(source: string): Row[] {
  const seen = new Set<string>();
  const rows = source.replace(/\n$/, "").split("\n").map((raw, index): Row => {
    const line = index + 1;
    const fields = raw.split("\t");
    const [text = "", label = ""] = fields;
    if (fields.length !== 2 || text.trim() === "") throw new BenchError(`utterances line ${line}: expected text<TAB>expected`);
    if (seen.has(text)) throw new BenchError(`utterances line ${line}: ${JSON.stringify(text)} is given twice`);
    seen.add(text);
    return { line, text, lang: /\p{Script=Han}/u.test(text) ? "zh" : "en", expected: expectedOf(label, line) };
  });
  const count = (keep: (row: Row) => boolean): number => rows.filter(keep).length;
  const counts: readonly (readonly [string, number, number])[] = [
    ["rows", rows.length, ROW_COUNTS.rows],
    ["instant", count((row) => row.expected.kind === "instant"), ROW_COUNTS.instant],
    ["handoff", count((row) => row.expected.kind === "handoff"), ROW_COUNTS.handoff],
    ["Traditional Chinese", count((row) => row.lang === "zh"), ROW_COUNTS.zh],
    ["English", count((row) => row.lang === "en"), ROW_COUNTS.en],
  ];
  for (const [what, got, want] of counts) {
    if (got !== want) throw new BenchError(`utterances: ${got} ${what} rows, expected ${want}`);
  }
  return rows;
}

export type Outcome =
  | { readonly kind: "instant"; readonly route: string; readonly via: string }
  | { readonly kind: "handoff" | "refused"; readonly reason: string }
  | { readonly kind: "error"; readonly detail: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** The decision one `say --dry-run --json` printed. An instant window verb's route is `window:<verb>`. */
export function outcomeOf(stdout: string, code: number): Outcome {
  let report: unknown;
  try {
    report = JSON.parse(stdout);
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    return { kind: "error", detail: `exit ${code} without a JSON report` };
  }
  if (!isRecord(report)) return { kind: "error", detail: `exit ${code} without a JSON report` };
  const kind = report["kind"];
  if (kind === "handoff" || kind === "refused") return { kind, reason: text(report["reason"]) };
  const verb = text(report["verb"]);
  const route = report["run"] === "window_verb" ? (verb === "" ? "" : `window:${verb}`) : text(report["route"]);
  if (kind === "instant" && route !== "") return { kind, route, via: text(report["via"]) };
  return { kind: "error", detail: `exit ${code}: ${text(report["error"]) || stdout.trim()}` };
}

export interface RowResult {
  readonly row: Row;
  readonly outcome: Outcome;
  readonly ms: number;
}

export interface Miss {
  readonly line: number;
  readonly text: string;
  readonly expected: string;
  readonly got: string;
}

export interface Score {
  readonly precision: number;
  readonly recall: number;
  readonly p50_ms: number;
  readonly p95_ms: number;
  readonly instant_predicted: number;
  readonly instant_correct: number;
  readonly instant_expected: number;
  /** Instant decisions with another route than expected, or none expected. */
  readonly wrong: readonly Miss[];
  /** Expected-instant rows without the expected instant decision. */
  readonly missed: readonly Miss[];
  readonly errors: readonly Miss[];
}

/** Nearest rank; 0 for no values. */
export function percentile(values: readonly number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] ?? 0;
}

function labelOf(expected: Expected): string {
  return expected.kind === "instant" ? `instant:${expected.route}` : "handoff";
}

function gotOf(outcome: Outcome): string {
  switch (outcome.kind) {
    case "instant":
      return `instant:${outcome.route}`;
    case "handoff":
    case "refused":
      return `${outcome.kind}:${outcome.reason}`;
    case "error":
      return `error:${outcome.detail}`;
  }
}

const missOf = ({ row, outcome }: RowResult): Miss => ({ line: row.line, text: row.text, expected: labelOf(row.expected), got: gotOf(outcome) });
const ms1 = (ms: number): number => Math.round(ms * 10) / 10;

/** An instant decision counts as right only with the expected route; a hand-off where one was expected is no error. */
export function score(results: readonly RowResult[]): Score {
  const right = ({ row, outcome }: RowResult): boolean =>
    outcome.kind === "instant" && row.expected.kind === "instant" && outcome.route === row.expected.route;
  const predicted = results.filter((result) => result.outcome.kind === "instant");
  const expected = results.filter((result) => result.row.expected.kind === "instant");
  const correct = predicted.filter(right).length;
  const times = results.map((result) => result.ms);
  return {
    precision: predicted.length === 0 ? 1 : correct / predicted.length,
    recall: expected.length === 0 ? 1 : correct / expected.length,
    p50_ms: ms1(percentile(times, 0.5)),
    p95_ms: ms1(percentile(times, 0.95)),
    instant_predicted: predicted.length,
    instant_correct: correct,
    instant_expected: expected.length,
    wrong: predicted.filter((result) => !right(result)).map(missOf),
    missed: expected.filter((result) => !right(result)).map(missOf),
    errors: results.filter((result) => result.outcome.kind === "error").map(missOf),
  };
}

export interface SweepPoint {
  readonly accept_p: number;
  readonly score: Score;
}

export type DeciderDecision =
  | { readonly enabled: false }
  | { readonly enabled: true; readonly accept_p: number; readonly margin: number; readonly timeout_ms: number };

export function timeoutFor(deciderP95Ms: number): number {
  return Math.min(TIMEOUT_CAP_MS, Math.ceil(2 * deciderP95Ms));
}

/** The smallest accept_p whose pass keeps the precision floor without an error; disabled when none does. */
export function calibrate(sweep: readonly SweepPoint[], margin: number, deciderP95Ms: number): DeciderDecision {
  const pick = [...sweep]
    .sort((a, b) => a.accept_p - b.accept_p)
    .find((point) => point.score.precision >= PRECISION_FLOOR && point.score.errors.length === 0);
  return pick === undefined ? { enabled: false } : { enabled: true, accept_p: pick.accept_p, margin, timeout_ms: timeoutFor(deciderP95Ms) };
}

export function isFaultRun(env: Readonly<Record<string, string | undefined>>): boolean {
  return Object.keys(env).some((key) => key.startsWith("TANDEM_SPIKE_") || key === "TANDEM_DECIDER_ENDPOINTS");
}

export interface OutputPaths {
  readonly bench: string;
  readonly doc: string;
  readonly decider: string;
}

export function outputPaths(repoRoot: string, fault: boolean): OutputPaths {
  const fault_dir = join(repoRoot, "spikes", "tmp", "fault");
  return fault
    ? { bench: join(fault_dir, "bench.json"), doc: join(fault_dir, "BENCHMARKS.md"), decider: join(fault_dir, "decider.json") }
    : {
        bench: join(repoRoot, "spikes", "results", "bench.json"),
        doc: join(repoRoot, "docs", "BENCHMARKS.md"),
        decider: join(repoRoot, "config", "defaults", "decider.json"),
      };
}

/** The environment of one `say`: this process's, without its decider or fault variables, plus `extra`. */
export function childEnv(base: Readonly<Record<string, string | undefined>>, extra: Readonly<Record<string, string>>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined && !key.startsWith("TANDEM_DECIDER_") && !key.startsWith("TANDEM_SPIKE_")) env[key] = value;
  }
  return { ...env, ...extra };
}

export type Runner = (utterance: string, env: Readonly<Record<string, string>>) => Promise<{ readonly outcome: Outcome; readonly ms: number }>;

/** Runs `<cli> say --dry-run --json` for one utterance and times it, process start included. */
export function cliRunner(cli: string, target: string, cwd: string): Runner {
  return async (utterance, env) => {
    const started = performance.now();
    const argv = [cli, "say", "--dry-run", "--json", "--text", utterance, "--target", target];
    const proc = Bun.spawn(argv, { cwd, env: { ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    const ms = performance.now() - started;
    const outcome = outcomeOf(stdout, code);
    return { outcome: outcome.kind === "error" && stderr.trim() !== "" ? { ...outcome, detail: `${outcome.detail}; ${stderr.trim()}` } : outcome, ms };
  };
}

export async function runPass(rows: readonly Row[], run: Runner, env: Readonly<Record<string, string>>): Promise<RowResult[]> {
  const results: RowResult[] = [];
  for (const row of rows) results.push({ row, ...(await run(row.text, env)) });
  return results;
}

export type Probe = { readonly ok: true; readonly ms: number } | { readonly ok: false; readonly reason: string };

const PROBE_OPTION: DeciderOption = { id: "omarchy audio output volume", summary: "Change the output volume." };

/** One timed decider call to `endpoint` alone, through the client `say` uses (its
 * `#host=` fragment and connect limit included), within TIMEOUT_CAP_MS. It counts
 * when a well-formed answer comes back, accepted or not. */
export async function probeDecider(endpoint: string, utterance: string, model: string): Promise<Probe> {
  const settings = { enabled: true, endpoints: [endpoint], model, accept_p: 0, margin: 0, timeout_ms: TIMEOUT_CAP_MS };
  const started = performance.now();
  const choice = await choose(utterance, [PROBE_OPTION], deciderFrom(settings));
  const ms = performance.now() - started;
  return choice.available ? { ok: true, ms } : { ok: false, reason: choice.reason };
}

export type OnResult =
  | { readonly status: "unreachable"; readonly endpoints: readonly string[]; readonly reasons: Readonly<Record<string, string>> }
  | {
      readonly status: "ok" | "below_floor";
      readonly endpoints: readonly string[];
      readonly decider_p50_ms: number;
      readonly decider_p95_ms: number;
      readonly decider_failures: number;
      readonly sweep: readonly SweepPoint[];
    };

export async function deciderPass(rows: readonly Row[], run: Runner, env: Readonly<Record<string, string>>, settings: TandemConfig["decider"]): Promise<OnResult> {
  const reasons: Record<string, string> = {};
  const reachable: string[] = [];
  const times: number[] = [];
  for (const endpoint of settings.endpoints) {
    const first = await probeDecider(endpoint, rows[0]?.text ?? "", settings.model);
    if (first.ok) {
      reachable.push(endpoint);
      times.push(first.ms);
    } else reasons[endpoint] = first.reason;
  }
  const [primary] = reachable;
  if (primary === undefined) return { status: "unreachable", endpoints: settings.endpoints, reasons };
  let failures = 0;
  for (const row of rows) {
    const probe = await probeDecider(primary, row.text, settings.model);
    if (probe.ok) times.push(probe.ms);
    else failures += 1;
  }
  const decider_p95_ms = ms1(percentile(times, 0.95));
  const decider_p50_ms = ms1(percentile(times, 0.5));
  const sweepTimeout = timeoutFor(decider_p95_ms);
  const sweep: SweepPoint[] = [];
  for (const accept_p of ACCEPT_P_SWEEP) {
    const on = childEnv(env, {
      TANDEM_DECIDER_ENABLED: "1",
      TANDEM_DECIDER_ENDPOINTS: JSON.stringify(reachable),
      TANDEM_DECIDER_ACCEPT_P: String(accept_p),
      TANDEM_DECIDER_MARGIN: String(settings.margin),
      TANDEM_DECIDER_TIMEOUT_MS: String(sweepTimeout),
    });
    sweep.push({ accept_p, score: score(await runPass(rows, run, on)) });
  }
  const status = calibrate(sweep, settings.margin, decider_p95_ms).enabled ? "ok" : "below_floor";
  return { status, endpoints: reachable, decider_p50_ms, decider_p95_ms, decider_failures: failures, sweep };
}

const fixed3 = (value: number): string => value.toFixed(3);

/** The versions C6 records with every decision file; null where a tool is missing or fails. */
export interface MeasuredOn {
  readonly hyprland: string | null;
  readonly omarchy: string | null;
  readonly sway: string | null;
  readonly rex: string | null;
  readonly date: string;
}

export function renderDoc(off: Score, on: OnResult, decision: DeciderDecision, measured: MeasuredOn): string {
  const line = (pass: string, s: Score): string => `| ${pass} | ${fixed3(s.precision)} | ${fixed3(s.recall)} | ${s.p50_ms} | ${s.p95_ms} |`;
  const onLines = on.status === "unreachable" ? ["| Decider on | unreachable | - | - | - |"] : on.sweep.map((point) => line(`Decider on, accept_p ${point.accept_p}`, point.score));
  const misses = off.missed.map((miss) => `- line ${miss.line} \`${miss.text}\`: expected ${miss.expected}, got ${miss.got}`);
  return [
    "# Front-door benchmark",
    "",
    `Measured ${measured.date} on Hyprland ${measured.hyprland ?? "unknown"}, Omarchy ${measured.omarchy ?? "unknown"}, sway ${measured.sway ?? "unknown"}`,
    `and Rex ${measured.rex ?? "unknown"} by \`bun run spikes/bench.ts\`: the ${ROW_COUNTS.rows} rows of`,
    "`test/fixtures/utterances.tsv` (30 Traditional Chinese, 30 English; 40 instant, 20 hand-off), each one",
    "`tandem say --dry-run --json` process. An instant decision is right only with the expected route; a hand-off",
    "where one was expected is no error. Times are wall time per decision, process start included.",
    "",
    "| Pass | Precision | Recall | p50 (ms) | p95 (ms) |",
    "| --- | --- | --- | --- | --- |",
    line("Decider off", off),
    ...onLines,
    "",
    on.status === "unreachable"
      ? `Decider: unreachable (${Object.entries(on.reasons).map(([endpoint, reason]) => `${endpoint}: ${reason}`).join(", ") || "no endpoint configured"}).`
      : `Decider call: p50 ${on.decider_p50_ms} ms, p95 ${on.decider_p95_ms} ms (${on.decider_failures} failed).`,
    `Decision (\`config/defaults/decider.json\`): \`${JSON.stringify(decision)}\``,
    ...(misses.length === 0 ? [] : ["", "Instant rows the decider-off pass handed off:", "", ...misses]),
    "",
  ].join("\n");
}

async function versionOf(argv: readonly string[], pick: (stdout: string) => string | undefined): Promise<string | null> {
  const [name = ""] = argv;
  if (Bun.which(name, { PATH: process.env["PATH"] ?? "" }) === null) return null;
  const proc = Bun.spawn([...argv], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return code === 0 ? (pick(stdout) ?? null) : null;
}

/** Read-only version queries; `hyprctl -i 0` when no instance is named (C5). */
async function measuredOn(): Promise<MeasuredOn> {
  const hyprctl = process.env["HYPRLAND_INSTANCE_SIGNATURE"] ? ["hyprctl"] : ["hyprctl", "-i", "0"];
  const rex = (stdout: string): string | undefined => {
    const parsed: unknown = JSON.parse(stdout);
    const version = isRecord(parsed) ? parsed["rex_version"] : undefined;
    return typeof version === "string" ? version : undefined;
  };
  const [hyprland, omarchy, sway, rexVersion] = await Promise.all([
    versionOf([...hyprctl, "version"], (stdout) => /Hyprland\s+(\S+)/.exec(stdout)?.[1]),
    versionOf(["omarchy", "version"], (stdout) => stdout.split("\n").find((line) => line.trim() !== "")?.trim()),
    versionOf(["sway", "--version"], (stdout) => /sway\s+version\s+(\S+)/i.exec(stdout)?.[1]),
    versionOf(["rex", "whoami", "--json"], rex),
  ]);
  return { hyprland, omarchy, sway, rex: rexVersion, date: new Date().toISOString().slice(0, 10) };
}

function writeOut(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

async function main(argv: readonly string[]): Promise<number> {
  const repoRoot = join(import.meta.dir, "..");
  if (argv.length !== 0 && (argv.length !== 2 || argv[0] !== "--cli")) {
    console.error("usage: bun run spikes/bench.ts [--cli PATH_TO_TANDEM]");
    return EXIT.USAGE;
  }
  const cli = argv[1] ?? join(repoRoot, "bin", "tandem");
  const rows = parseUtterances(readFileSync(join(repoRoot, "test", "fixtures", "utterances.tsv"), "utf8"));
  const settings = loadConfig().decider;
  const measured_on = await measuredOn();
  const paths = outputPaths(repoRoot, isFaultRun(process.env));
  const [client] = fixtureClients();
  const window = { ...client, pid: process.pid };
  const [pinned] = parseWindows([window]);
  if (pinned === undefined) throw new BenchError("the compositor fixture holds no window");
  const base = mkdtempSync(join(tmpdir(), "tandem-bench-"));
  const fake = await FakeHypr.start({ clients: [window] });
  try {
    // A scratch state directory and config, and no phrases file: the owner's
    // phrases, config and stop latch are not what is measured. The catalogue
    // is the real one on PATH.
    const env = { ...process.env, TANDEM_STATE_DIR: join(base, "state"), TANDEM_PHRASES: join(base, "phrases.toml"), TANDEM_CONFIG: join(base, "config.toml") };
    const run = cliRunner(cli, pinned.stable_id, repoRoot);
    const offEnv = childEnv(env, { TANDEM_DECIDER_ENABLED: "0" });
    await run(rows[0]?.text ?? "", offEnv); // fills the catalogue cache before anything is timed
    const offResults = await runPass(rows, run, offEnv);
    const off = score(offResults);
    if (off.errors.length > 0 || off.precision < PRECISION_FLOOR) {
      for (const miss of [...off.errors, ...off.wrong]) console.error(`bench: line ${miss.line} ${JSON.stringify(miss.text)}: expected ${miss.expected}, got ${miss.got}`);
      console.error(`bench: decider-off precision ${fixed3(off.precision)} (floor ${PRECISION_FLOOR}), ${off.errors.length} errors`);
      return EXIT.FAILURE;
    }
    const on = await deciderPass(rows, run, env, settings);
    const decision = on.status === "unreachable" ? ({ enabled: false } as const) : calibrate(on.sweep, settings.margin, on.decider_p95_ms);
    const perRow = offResults.map((result) => ({ ...missOf(result), ms: ms1(result.ms) }));
    writeOut(paths.bench, `${JSON.stringify({ measured_on, off: { ...off, rows: perRow }, on, decider: decision }, null, 2)}\n`);
    writeOut(paths.doc, renderDoc(off, on, decision, measured_on));
    writeOut(paths.decider, `${JSON.stringify({ ...decision, measured_on }, null, 2)}\n`);
    console.log(JSON.stringify({ off: { precision: off.precision, recall: off.recall, p50_ms: off.p50_ms, p95_ms: off.p95_ms }, on: on.status, decider: decision, written: paths }));
    return EXIT.OK;
  } finally {
    await fake.stop();
    rmSync(base, { recursive: true, force: true });
  }
}

if (import.meta.main) process.exit(await main(Bun.argv.slice(2)));
