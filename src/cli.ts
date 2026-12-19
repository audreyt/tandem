import { join } from "node:path";
import pkg from "../package.json";
import { EXIT } from "./core/exit.ts";

export const VERSION: string = pkg.version;

export interface Command {
  readonly name: string;
  readonly summary: string;
  run(argv: readonly string[]): Promise<number | void> | number | void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isCommand(value: unknown): value is Command {
  return (
    isRecord(value) &&
    typeof value["name"] === "string" &&
    typeof value["summary"] === "string" &&
    typeof value["run"] === "function"
  );
}

function extractCommand(mod: unknown): Command | undefined {
  if (!isRecord(mod)) return undefined;
  const candidates: readonly unknown[] = [mod["default"], mod, mod["command"]];
  for (const candidate of candidates) {
    if (isCommand(candidate)) return candidate;
  }
  return undefined;
}

export async function discoverCommands(): Promise<readonly Command[]> {
  const commandsDir = join(import.meta.dir, "commands");
  const glob = new Bun.Glob("*.ts");
  const files: string[] = [];
  for await (const file of glob.scan({ cwd: commandsDir, onlyFiles: true })) {
    if (!file.startsWith("_")) files.push(file);
  }
  files.sort();
  const commands: Command[] = [];
  for (const file of files) {
    const mod: unknown = await import(join(commandsDir, file));
    const command = extractCommand(mod);
    if (command === undefined) {
      throw new Error(`invalid command module: ${file}`);
    }
    commands.push(command);
  }
  commands.sort((a, b) => a.name.localeCompare(b.name));
  return commands;
}

// Commands the Hyprland module runs and nobody lists. Each is named here,
// so no other file starting with `_` is ever imported.
const INTERNAL_COMMANDS: readonly string[] = ["_note", "_probe"];

async function internalCommand(name: string): Promise<Command | undefined> {
  if (!INTERNAL_COMMANDS.includes(name)) return undefined;
  const mod: unknown = await import(join(import.meta.dir, "commands", `${name}.ts`));
  const command = extractCommand(mod);
  if (command === undefined) throw new Error(`invalid command module: ${name}.ts`);
  return command;
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value));
}

function helpText(commands: readonly Command[]): string {
  const lines = commands.map((command) => `  ${command.name}  ${command.summary}`);
  return ["Usage: tandem <command> [--json]", "", "Commands:", ...lines].join("\n");
}

export async function main(argv: readonly string[]): Promise<number> {
  const json = argv.includes("--json");
  const commands = await discoverCommands();
  const first = argv[0];

  if (first === undefined || first === "help" || first === "--help" || first === "-h") {
    if (json) {
      printJson({
        ok: true,
        commands: commands.map((command) => ({ name: command.name, summary: command.summary })),
      });
    } else {
      console.log(helpText(commands));
    }
    return EXIT.OK;
  }

  if (first === "--version") {
    if (json) printJson({ ok: true, version: VERSION });
    else console.log(VERSION);
    return EXIT.OK;
  }

  const command = commands.find((candidate) => candidate.name === first) ?? (await internalCommand(first));
  if (command === undefined) {
    const message = `unknown command: ${first}`;
    console.error(message);
    if (json) printJson({ ok: false, error: message, code: EXIT.USAGE });
    return EXIT.USAGE;
  }

  try {
    const result = await command.run(argv.slice(1));
    return typeof result === "number" ? result : EXIT.OK;
  } catch (e) { // no-excuse-ok: catch
    const message = e instanceof Error ? e.message : String(e);
    console.error(message);
    if (json) printJson({ ok: false, error: message });
    return EXIT.FAILURE;
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
