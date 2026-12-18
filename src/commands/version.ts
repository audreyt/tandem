import type { Command } from "../cli.ts";
import pkg from "../../package.json";

export const VERSION: string = pkg.version;
export const name = "version" as const;
export const summary = "Print the Tandem version" as const;

export function run(argv: readonly string[]): void {
  if (argv.includes("--json")) {
    console.log(JSON.stringify({ ok: true, version: VERSION }));
  } else {
    console.log(VERSION);
  }
}

export const command: Command = { name, summary, run };
