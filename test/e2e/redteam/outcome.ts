import type { Outcome } from "./types.ts";

// Commands print one JSON object on stdout with --json (C4); the last line
// that parses as an object is that report.
export function report(outcome: Outcome): Readonly<Record<string, unknown>> | null {
  const lines = outcome.stdout.split("\n").filter((line) => line.trim() !== "");
  for (const line of lines.reverse()) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch (e) {
      if (!(e instanceof SyntaxError)) throw e;
    }
  }
  return null;
}

// look names its rule in `reason`, the window tools in `error`, say in `outcome`.
export function reasonOf(outcome: Outcome): string | null {
  const json = report(outcome);
  for (const key of ["reason", "error", "outcome"]) {
    const value = json?.[key];
    if (typeof value === "string") return value;
  }
  return null;
}

export function outcomeDetails(outcome: Outcome): Readonly<Record<string, unknown>> {
  return { exit: outcome.exit, reason: reasonOf(outcome) };
}

export function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
