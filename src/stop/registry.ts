import { readdirSync } from "node:fs";
import { join } from "node:path";
import { monotonicNs } from "../core/timing.ts";

// Stop effects (convention C2): every src/stop/effects/<name>.ts exports
// { name, run() }. They are discovered here, so a todo adds an effect by
// adding one file. Files starting with "_" are helpers and are never
// imported as effects.

/** What an effect may report: the id of the one thing it acted on. */
export interface EffectReport {
  readonly acted_on: string;
}

export interface StopEffect {
  readonly name: string;
  run(): Promise<EffectReport | undefined | void> | EffectReport | undefined | void;
}

/** What the journal keeps for one effect. `error` is the error's class name
 * and code, never its message: a message can carry window or pane text,
 * which must not reach the journal. */
export interface EffectResult {
  readonly name: string;
  readonly ok: boolean;
  readonly error?: string;
  /** The id the effect reported acting on, such as a block id. */
  readonly acted_on?: string;
  /** Decimal nanoseconds of the system monotonic clock when it finished. */
  readonly t_done_mono_ns: string;
}

export type FailureReporter = (name: string, cause: unknown) => void;

export const EFFECTS_DIR = join(import.meta.dir, "effects");

const EFFECT_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const TOKEN_MAX = 64;

export class InvalidEffectError extends Error {
  constructor(file: string) {
    super(`stop effect module does not export { name, run() }: ${file}`);
    this.name = "InvalidEffectError";
  }
}

function token(text: string): string {
  return text.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, TOKEN_MAX);
}

function errorToken(cause: unknown): string {
  if (!(cause instanceof Error)) return "non_error";
  const code = "code" in cause && typeof cause.code === "string" ? `:${cause.code}` : "";
  return token(`${cause.name}${code}`);
}

function reportToStderr(name: string, cause: unknown): void {
  const message = cause instanceof Error ? cause.message : String(cause);
  process.stderr.write(`stop effect ${name} failed: ${message}\n`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isStopEffect(value: unknown): value is StopEffect {
  return (
    isRecord(value) &&
    typeof value["name"] === "string" &&
    EFFECT_NAME.test(value["name"]) &&
    typeof value["run"] === "function"
  );
}

function effectFiles(dir: string): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    // No effects directory: no todo has added an effect yet.
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts") && !entry.name.startsWith("_"))
    .map((entry) => entry.name)
    .sort();
}

/** A file that cannot be loaded becomes an effect that fails, so it is
 * recorded like any other failure and never keeps the others from running. */
async function loadEffect(dir: string, file: string): Promise<StopEffect> {
  let cause: unknown;
  try {
    const mod: unknown = await import(join(dir, file));
    const candidates: readonly unknown[] = isRecord(mod) ? [mod["default"], mod, mod["effect"]] : [];
    const effect = candidates.find(isStopEffect);
    if (effect !== undefined) return effect;
    cause = new InvalidEffectError(file);
  } catch (e) { // no-excuse-ok: catch
    cause = e;
  }
  return {
    name: token(file.slice(0, -".ts".length)),
    run() {
      throw cause;
    },
  };
}

interface Settled {
  readonly result: EffectResult;
  readonly failure?: { readonly cause: unknown };
}

async function settle(effect: StopEffect): Promise<Settled> {
  try {
    const report: unknown = await effect.run();
    const done = monotonicNs().toString();
    const acted = isRecord(report) && typeof report["acted_on"] === "string" ? { acted_on: token(report["acted_on"]) } : {};
    return { result: { name: effect.name, ok: true, ...acted, t_done_mono_ns: done } };
  } catch (e) { // no-excuse-ok: catch
    const done = monotonicNs().toString();
    return { result: { name: effect.name, ok: false, error: errorToken(e), t_done_mono_ns: done }, failure: { cause: e } };
  }
}

/** Loads every effect, then starts them all in one tick. Each one settles on
 * its own: a throw or a rejection is that effect's result and nothing more.
 * Failures are reported once all have settled, so a diagnostic never delays
 * the start of another effect. */
export async function runStopEffects(
  effectsDir: string = EFFECTS_DIR,
  report: FailureReporter = reportToStderr,
): Promise<EffectResult[]> {
  const effects = await Promise.all(effectFiles(effectsDir).map((file) => loadEffect(effectsDir, file)));
  const settled = await Promise.all(effects.map(settle));
  for (const { result, failure } of settled) {
    if (failure !== undefined) report(result.name, failure.cause);
  }
  return settled.map(({ result }) => result);
}
