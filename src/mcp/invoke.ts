import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { format } from "node:util";
import type { Command } from "../cli.ts";
import { EXIT } from "../core/exit.ts";

// Every tool runs the CLI command module itself, in this process, with the
// same argv a shell would pass. Commands print their one JSON object with
// console.log; under `tandem mcp` stdout is the JSON-RPC stream, so what a
// command prints is collected per call and never reaches stdout.

export type CommandInvoker = (command: string, argv: readonly string[]) => Promise<number>;

export interface CommandRun {
  readonly exit: number;
  /** The command's JSON output, or `{ output }` when it printed no JSON. */
  readonly body: unknown;
}

const commandsDir = join(import.meta.dir, "..", "commands");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isCommand(value: unknown): value is Command {
  return isRecord(value) && typeof value["name"] === "string" && typeof value["run"] === "function";
}

// The module shapes src/cli.ts accepts. cli.ts itself cannot be imported
// from here: it is the entry point of `tandem mcp` and is still evaluating.
function commandOf(mod: unknown): Command | undefined {
  if (!isRecord(mod)) return undefined;
  return [mod["default"], mod, mod["command"]].find(isCommand);
}

export const invokeCommand: CommandInvoker = async (command, argv) => {
  const file = join(commandsDir, `${command}.ts`);
  if (!existsSync(file)) {
    console.log(JSON.stringify({ ok: false, error: `unknown command: ${command}`, code: EXIT.USAGE }));
    return EXIT.USAGE;
  }
  const found = commandOf(await import(file));
  if (found === undefined) throw new Error(`invalid command module: ${command}.ts`);
  try {
    const result = await found.run(argv);
    return typeof result === "number" ? result : EXIT.OK;
  } catch (e) { // no-excuse-ok: catch — the same top-level boundary as src/cli.ts main()
    const message = e instanceof Error ? e.message : String(e);
    console.error(message);
    console.log(JSON.stringify({ ok: false, error: message }));
    return EXIT.FAILURE;
  }
};

const captured = new AsyncLocalStorage<string[]>();
const originalLog = console.log.bind(console);
let stray: (line: string) => void = (line) => originalLog(line);
let installed = false;

function installCapture(): void {
  if (installed) return;
  installed = true;
  const write = (...args: unknown[]): void => {
    const line = format(...args);
    const lines = captured.getStore();
    if (lines === undefined) stray(line);
    else lines.push(line);
  };
  console.log = write;
  console.info = write;
  console.debug = write;
}

export function keepStdoutForProtocol(): void {
  installCapture();
  stray = (line) => process.stderr.write(`${line}\n`);
}

function bodyOf(lines: readonly string[]): unknown {
  const text = lines.join("\n").trim();
  const last = lines.findLast((line) => line.trim() !== "");
  for (const candidate of [text, last]) {
    if (candidate === undefined || candidate === "") continue;
    try {
      return JSON.parse(candidate);
    } catch (e) {
      if (!(e instanceof SyntaxError)) throw e;
    }
  }
  return { output: text };
}

export async function runCommand(invoke: CommandInvoker, command: string, argv: readonly string[]): Promise<CommandRun> {
  installCapture();
  const lines: string[] = [];
  const exit = await captured.run(lines, () => invoke(command, argv));
  return { exit, body: bodyOf(lines) };
}
