import type { Command } from "../cli.ts";
import { tailAuditLog, verifyAuditLog } from "../core/audit.ts";
import { EXIT } from "../core/exit.ts";

export const name = "audit" as const;
export const summary = "Verify or tail the hash-chained capture audit log" as const;

const DEFAULT_TAIL = 20;

function usageError(message: string, json = false): number {
  console.error(`audit: ${message}`);
  if (json) console.log(JSON.stringify({ ok: false, error: message, code: EXIT.USAGE }));
  return EXIT.USAGE;
}

function runVerify(args: readonly string[], json: boolean): number {
  if (args.length > 0) return usageError(`verify takes no arguments, got: ${args.join(" ")}`, json);
  const result = verifyAuditLog();
  if (result.ok) {
    if (json) console.log(JSON.stringify({ ok: true, count: result.count }));
    else console.log(`audit chain ok: ${result.count} record(s)`);
    return EXIT.OK;
  }
  const diagnostic = `audit verify failed at line ${result.badLine}: ${result.reason}`;
  console.error(diagnostic);
  if (json) {
    console.log(JSON.stringify({ ok: false, bad_line: result.badLine, reason: result.reason }));
  }
  return EXIT.FAILURE;
}

function parseTailArgs(args: readonly string[]): { n: number } | { error: string } {
  let n = DEFAULT_TAIL;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "-n") {
      const value = args[i + 1];
      if (value === undefined) return { error: "-n requires a value" };
      if (!/^\d+$/.test(value)) return { error: `-n expects a non-negative integer, got: ${value}` };
      n = Number.parseInt(value, 10);
      i += 1;
    } else {
      return { error: `unknown argument: ${arg}` };
    }
  }
  return { n };
}

function runTail(args: readonly string[], json: boolean): number {
  const parsed = parseTailArgs(args);
  if ("error" in parsed) return usageError(parsed.error, json);
  try {
    const records = tailAuditLog(parsed.n);
    if (json) {
      console.log(JSON.stringify({ ok: true, records }));
    } else {
      for (const record of records) console.log(JSON.stringify(record));
    }
    return EXIT.OK;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`audit tail failed: ${message}`);
    if (json) console.log(JSON.stringify({ ok: false, error: message }));
    return EXIT.FAILURE;
  }
}

export function run(argv: readonly string[]): number {
  const json = argv.includes("--json");
  const args = argv.filter((arg) => arg !== "--json");
  const subcommand = args[0];
  const rest = args.slice(1);
  switch (subcommand) {
    case "verify":
      return runVerify(rest, json);
    case "tail":
      return runTail(rest, json);
    case undefined:
      return usageError("missing subcommand: verify or tail", json);
    default:
      return usageError(`unknown subcommand: ${subcommand}`, json);
  }
}

export const command: Command = { name, summary, run };
