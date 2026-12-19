import type { Command } from "../cli.ts";
import { EXIT } from "../core/exit.ts";
import { appendJournal } from "../core/journal.ts";
import { readLatch, stop } from "../core/latch.ts";
import { EFFECTS_DIR, runStopEffects } from "../stop/registry.ts";
import type { EffectResult, FailureReporter } from "../stop/registry.ts";

export const name = "stop" as const;
export const summary = "Set the stop latch and run every stop effect" as const;

const USAGE = "usage: tandem stop [--effects-only] [--json]";

interface Options {
  /** The stop chord sets the latch itself and passes this. */
  readonly effectsOnly: boolean;
  readonly json: boolean;
}

export interface StopReport {
  readonly ctl_epoch: number;
  readonly stopped: boolean;
  readonly latch_written: boolean;
  readonly effects: readonly EffectResult[];
}

class UsageError extends Error {}

function parseArgs(argv: readonly string[]): Options {
  let effectsOnly = false;
  let json = false;
  for (const arg of argv) {
    if (arg === "--json") json = true;
    else if (arg === "--effects-only") effectsOnly = true;
    else throw new UsageError(`unknown argument: ${arg}`);
  }
  return { effectsOnly, json };
}

/** Sets the latch, runs the stop effects, then journals `control.stop`. The
 * latch is written before anything else is read or started, so stopping
 * never waits on an effect, the journal, a lock or the state file. */
export async function runStop(
  options: Pick<Options, "effectsOnly">,
  effectsDir: string = EFFECTS_DIR,
  report?: FailureReporter,
): Promise<StopReport> {
  const latch = options.effectsOnly ? readLatch() : stop();
  const effects = await runStopEffects(effectsDir, report);
  // `outcome` is a string field: the per-effect results travel as JSON text.
  appendJournal({ kind: "control.stop", ctl_epoch: latch.epoch, outcome: JSON.stringify({ effects }) });
  return { ctl_epoch: latch.epoch, stopped: latch.stopped, latch_written: !options.effectsOnly, effects };
}

function lines(report: StopReport): string {
  const latch = report.latch_written ? "latch written" : "latch left as it was";
  return [
    `stop: epoch ${report.ctl_epoch}, ${latch}, ${report.effects.length} effects`,
    ...report.effects.map((effect) => {
      const acted = effect.acted_on === undefined ? "" : ` on ${effect.acted_on}`;
      return `effect ${effect.name}: ${effect.ok ? `ok${acted}` : `failed (${effect.error})`}`;
    }),
  ].join("\n");
}

export async function run(argv: readonly string[]): Promise<number> {
  let options: Options;
  try {
    options = parseArgs(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    console.error(`${e.message}\n${USAGE}`);
    if (argv.includes("--json")) console.log(JSON.stringify({ ok: false, error: e.message, code: EXIT.USAGE }));
    return EXIT.USAGE;
  }
  const report = await runStop(options);
  if (options.json) console.log(JSON.stringify({ ok: true, ...report }));
  else console.log(lines(report));
  return EXIT.OK;
}

export const command: Command = { name, summary, run };
