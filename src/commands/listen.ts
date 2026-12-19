import type { Command } from "../cli.ts";
import { ConfigError } from "../core/config.ts";
import { EXIT } from "../core/exit.ts";
import { beginRecording, cancelRecording, finishListening, listening } from "../door/listen.ts";
import type { ListenReport, ListenResult, StopRequest } from "../door/listen.ts";

export const name = "listen" as const;
export const summary = "Push-to-talk: record the microphone, transcribe it and run the utterance" as const;

const USAGE = [
  "usage: tandem listen start [--json]",
  "       tandem listen stop [--target STABLE_ID] [--wav FILE] [--dry-run [--print-context]] [--json]",
  "       tandem listen toggle [stop options]",
  "       tandem listen cancel [--json]",
].join("\n");

type Action = "start" | "stop" | "toggle" | "cancel";

interface Options extends StopRequest {
  readonly action: Action;
  readonly json: boolean;
}

class UsageError extends Error {}

const ACTIONS: readonly Action[] = ["start", "stop", "toggle", "cancel"];
const TAKES_STOP_FLAGS: readonly Action[] = ["stop", "toggle"];
// The exit status `timeout` gives when it could not run the recorder.
const RECORDER_MISSING = [125, 126, 127];
const SIGNAL_EXIT: Readonly<Record<string, number>> = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };

function parseArgs(argv: readonly string[]): Options {
  const action = argv[0];
  if (action === undefined || !(ACTIONS as readonly string[]).includes(action)) {
    throw new UsageError(action === undefined ? "an action is required" : `unknown action: ${action}`);
  }
  const act = action as Action;
  let target: string | undefined;
  let wav: string | undefined;
  let dryRun = false;
  let printContext = false;
  let json = false;
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") json = true;
    else if (!TAKES_STOP_FLAGS.includes(act)) throw new UsageError(`unknown argument: ${arg}`);
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--print-context") printContext = true;
    else if (arg === "--target" || arg === "--wav") {
      const value = argv[(index += 1)];
      if (value === undefined || value.startsWith("--") || value === "") throw new UsageError(`${arg} needs a value`);
      if (arg === "--target") target = value;
      else wav = value;
    } else throw new UsageError(`unknown argument: ${arg}`);
  }
  // The full card is for inspecting a fixture window; it is never printed by a real run.
  if (printContext && !dryRun) throw new UsageError("--print-context needs --dry-run");
  return {
    action: act,
    json,
    dryRun,
    printContext,
    ...(target === undefined ? {} : { target }),
    ...(wav === undefined ? {} : { wav }),
  };
}

function exitCodeOf(e: unknown): number | undefined {
  if (e instanceof ConfigError) return e.code;
  if (e instanceof Error && "exitCode" in e && typeof e.exitCode === "number") return e.exitCode;
  return undefined;
}

function print(json: boolean, report: ListenReport | Readonly<Record<string, unknown>>, text: string): void {
  if (json) console.log(JSON.stringify(report));
  else console.log(text);
}

function line(report: ListenReport): string {
  if ("error" in report) return `listen: ${report.error}`;
  if (report.outcome !== "heard") return `listen: ${report.outcome}`;
  return `heard (${report.origin}): ${report.transcript}`;
}

async function start(json: boolean): Promise<number> {
  const begun = await beginRecording();
  if (begun.kind === "stopped") {
    print(json, { ok: false, error: "stopped", code: EXIT.STOPPED }, "listen: stopped");
    return EXIT.STOPPED;
  }
  if (begun.kind === "already") {
    print(json, { ok: true, outcome: "already_listening" }, "listen: already listening");
    return EXIT.OK;
  }
  // If this process dies, the recorder goes with it and its file is deleted.
  for (const [signal, code] of Object.entries(SIGNAL_EXIT)) {
    process.once(signal, () => {
      begun.kill();
      void begun.finished.finally(() => process.exit(code));
    });
  }
  process.once("exit", begun.kill);
  const status = await begun.finished;
  if (RECORDER_MISSING.includes(status)) {
    console.error(`listen: the recorder could not be started (timeout exited ${status})`);
    print(json, { ok: false, error: "recorder_unavailable", code: EXIT.UNSUPPORTED }, "listen: recorder_unavailable");
    return EXIT.UNSUPPORTED;
  }
  print(json, { ok: true, outcome: "recorded", id: begun.recording.id, recorder_exit: status }, "listen: recorded");
  return EXIT.OK;
}

async function finish(options: Options): Promise<number> {
  let result: ListenResult;
  try {
    result = await finishListening(options);
  } catch (e) {
    const code = exitCodeOf(e);
    if (code === undefined || !(e instanceof Error)) throw e;
    console.error(e.message);
    if (options.json) console.log(JSON.stringify({ ok: false, error: e.message, code }));
    return code;
  }
  print(options.json, result.report, line(result.report));
  return result.code;
}

async function cancel(json: boolean): Promise<number> {
  const id = await cancelRecording();
  print(json, { ok: true, outcome: id === undefined ? "idle" : "cancelled", ...(id === undefined ? {} : { id }) }, id === undefined ? "listen: idle" : "listen: cancelled");
  return EXIT.OK;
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
  switch (options.action) {
    case "start":
      return start(options.json);
    case "stop":
      return finish(options);
    case "toggle":
      return listening() ? finish(options) : start(options.json);
    case "cancel":
      return cancel(options.json);
  }
}

export const command: Command = { name, summary, run };
