import { EXIT } from "../../../src/core/exit.ts";

// The scenarios of plan todo 36, how the runner is asked for them, and how
// each one ends. A scenario throws Failed or Inconclusive; returning is a pass.

export const SCENARIO_IDS = ["E1", "E2", "E3", "E4", "E5", "E6", "E7", "E8", "E9", "E10", "E11", "E12"] as const;
export type ScenarioId = (typeof SCENARIO_IDS)[number];

export const USAGE = "usage: bun run test/e2e/run.ts [--only E1,E3]";

export type Mode =
  | { readonly kind: "all"; readonly only: readonly ScenarioId[] }
  | { readonly kind: "scenario"; readonly id: ScenarioId; readonly carry: string };

export class UsageError extends Error {
  override readonly name = "UsageError";
}

export class Failed extends Error {
  override readonly name = "Failed";
}

export class Inconclusive extends Error {
  override readonly name = "Inconclusive";
}

export function check(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Failed(message);
}

export function scenarioIds(text: string): ScenarioId[] {
  const asked = text.split(",");
  const ids = SCENARIO_IDS.filter((id) => asked.includes(id));
  if (ids.length !== asked.length) throw new UsageError(`unknown or repeated scenario in ${JSON.stringify(text)}`);
  return ids;
}

/** `--only E1,E3` selects; `--scenario E4 --carry DIR` is the form the guard runs. */
export function parseMode(argv: readonly string[]): Mode {
  const [flag, value, carryFlag, carry] = argv;
  if (flag === undefined) return { kind: "all", only: SCENARIO_IDS };
  if (flag === "--only" && value !== undefined && argv.length === 2) return { kind: "all", only: scenarioIds(value) };
  const ids = flag === "--scenario" && value !== undefined ? scenarioIds(value) : [];
  const [id] = ids;
  if (ids.length === 1 && id !== undefined && carryFlag === "--carry" && carry !== undefined && carry !== "" && argv.length === 4) {
    return { kind: "scenario", id, carry };
  }
  throw new UsageError(USAGE);
}

export type Verdict =
  | { readonly kind: "PASS" }
  | { readonly kind: "INCONCLUSIVE"; readonly reason: string }
  | { readonly kind: "FAIL"; readonly reason: string };

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** How a scenario ended: null for no error; anything but Inconclusive fails. */
export function verdictOf(error: unknown): Verdict {
  if (error === null) return { kind: "PASS" };
  if (error instanceof Inconclusive) return { kind: "INCONCLUSIVE", reason: oneLine(error.message) };
  if (error instanceof Error) return { kind: "FAIL", reason: oneLine(`${error.name}: ${error.message}`) };
  return { kind: "FAIL", reason: oneLine(String(error)) };
}

export function verdictLine(id: ScenarioId, verdict: Verdict): string {
  switch (verdict.kind) {
    case "PASS":
      return `${id} PASS`;
    case "INCONCLUSIVE":
    case "FAIL":
      return `${id} ${verdict.kind} ${verdict.reason}`;
  }
}

export function exitOf(verdict: Verdict): number {
  switch (verdict.kind) {
    case "PASS":
      return EXIT.OK;
    case "INCONCLUSIVE":
      return EXIT.INCONCLUSIVE;
    case "FAIL":
      return EXIT.FAILURE;
  }
}

export function findVerdict(id: ScenarioId, lines: readonly string[]): string | undefined {
  const pattern = new RegExp(`^${id} (PASS$|INCONCLUSIVE |FAIL )`);
  return lines.find((line) => pattern.test(line));
}
