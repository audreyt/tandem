import { readFileSync } from "node:fs";
import { join } from "node:path";
import { VERSION, type Command } from "../cli.ts";
import { EXIT } from "../core/exit.ts";

export const name = "skill" as const;
export const summary = "Print the agent guide for this Tandem version" as const;

const USAGE = "usage: tandem skill [--json]";
const GUIDE_FILE = join(import.meta.dir, "..", "..", "skill", "guide.md");

export function run(argv: readonly string[]): number {
  const json = argv.includes("--json");
  const extra = argv.find((arg) => arg !== "--json");
  if (extra !== undefined) {
    const message = `unknown argument: ${extra}`;
    console.error(`${message}\n${USAGE}`);
    if (json) console.log(JSON.stringify({ ok: false, error: message, code: EXIT.USAGE }));
    return EXIT.USAGE;
  }
  const guide = `# Tandem ${VERSION} agent guide\n\n${readFileSync(GUIDE_FILE, "utf8").trimEnd()}`;
  if (json) console.log(JSON.stringify({ ok: true, version: VERSION, guide }));
  else console.log(guide);
  return EXIT.OK;
}

export const command: Command = { name, summary, run };
