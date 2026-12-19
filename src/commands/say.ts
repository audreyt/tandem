import type { Command } from "../cli.ts";
import { ConfigError } from "../core/config.ts";
import { EXIT } from "../core/exit.ts";
import type { Origin } from "../core/policy.ts";
import { say } from "../door/execute.ts";
import type { SayReport, SayRequest, SayResult } from "../door/execute.ts";

export { say };
export type { SayReport, SayRequest, SayResult };

export const name = "say" as const;
export const summary = "Run an utterance as an instant command, or hand it to the drawer agent with a context card" as const;

const USAGE = "usage: tandem say --text T [--target STABLE_ID] [--origin typed|file] [--dry-run [--print-context]] [--json]";

interface Options extends SayRequest {
  readonly json: boolean;
}

class UsageError extends Error {}

function parseArgs(argv: readonly string[]): Options {
  let text: string | undefined;
  let target: string | undefined;
  let origin: Origin = "typed";
  let dryRun = false;
  let printContext = false;
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") json = true;
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--print-context") printContext = true;
    else if (arg === "--text" || arg === "--target" || arg === "--origin") {
      // A flag in the value's place means the value is missing: `--text --json`
      // is a usage error, not the utterance "--json" answered without JSON.
      const value = argv[(index += 1)];
      if (value === undefined || value.startsWith("--")) throw new UsageError(`${arg} needs a value`);
      if (arg === "--text") text = value;
      else if (arg === "--target") target = value;
      // An utterance is from the microphone only when `tandem listen` recorded
      // it; a caller of this command cannot claim that and skip an approval.
      else if (value === "typed" || value === "file") origin = value;
      else throw new UsageError(`--origin is typed or file, not ${value}`);
    } else throw new UsageError(`unknown argument: ${arg}`);
  }
  if (text === undefined || text.trim() === "") throw new UsageError("--text is required");
  // The full card is for inspecting a fixture window; it is never printed by a real hand-off.
  if (printContext && !dryRun) throw new UsageError("--print-context needs --dry-run");
  return { text, origin, dryRun, printContext, json, ...(target === undefined ? {} : { target }) };
}

function exitCodeOf(e: unknown): number | undefined {
  if (e instanceof ConfigError) return e.code;
  if (e instanceof Error && "exitCode" in e && typeof e.exitCode === "number") return e.exitCode;
  return undefined;
}

function line(report: SayReport): string {
  if ("error" in report) return `say: ${report.error}`;
  if (report.kind === "handoff" && report.outcome !== undefined) return `handoff ${report.outcome}: ${report.reason}`;
  if (report.kind !== "instant") return `${report.kind}: ${report.reason}`;
  const state = report.outcome ?? (report.confirm ? "would ask to run" : "would run");
  return `${state}: ${report.argv.join(" ")}`;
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
  let result: SayResult;
  try {
    result = await say(options);
  } catch (e) {
    const code = exitCodeOf(e);
    if (code === undefined || !(e instanceof Error)) throw e;
    console.error(e.message);
    if (options.json) console.log(JSON.stringify({ ok: false, error: e.message, code }));
    return code;
  }
  if (options.json) console.log(JSON.stringify(result.report));
  else console.log(line(result.report));
  return result.code;
}

export const command: Command = { name, summary, run };
