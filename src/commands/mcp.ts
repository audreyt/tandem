import { join } from "node:path";
import type { Command } from "../cli.ts";
import { EXIT } from "../core/exit.ts";
import { serveStdio } from "../mcp/server.ts";

export const name = "mcp" as const;
export const summary = "Serve Tandem's tools over MCP on stdio, or print the config a harness needs" as const;

const USAGE = "usage: tandem mcp [--print-config] [--json]";

// Registering the server is the owner's edit to her harness, so this only
// prints the snippet: the `tandem` on PATH (the installed launcher) when
// there is one, else this checkout's bin/tandem.
export function harnessConfig(): { readonly mcpServers: { readonly tandem: { readonly command: string; readonly args: readonly string[] } } } {
  const command = Bun.which("tandem", { PATH: process.env["PATH"] ?? "" }) ?? join(import.meta.dir, "..", "..", "bin", "tandem");
  return { mcpServers: { tandem: { command, args: ["mcp"] } } };
}

export async function run(argv: readonly string[]): Promise<number> {
  const unknown = argv.find((arg) => arg !== "--print-config" && arg !== "--json");
  if (unknown !== undefined) {
    console.error(`unknown argument: ${unknown}\n${USAGE}`);
    if (argv.includes("--json")) console.log(JSON.stringify({ ok: false, error: `unknown argument: ${unknown}`, code: EXIT.USAGE }));
    return EXIT.USAGE;
  }
  if (argv.includes("--print-config")) {
    console.log(JSON.stringify(harnessConfig(), null, 2));
    return EXIT.OK;
  }
  await serveStdio();
  return EXIT.OK;
}

export const command: Command = { name, summary, run };
