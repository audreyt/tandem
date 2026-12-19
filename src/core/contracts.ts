import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseJsonObject } from "./doctor-env.ts";
import type { Check } from "./doctor-env.ts";
import { ensureStateDir, stateDir } from "./paths.ts";

// <state>/contracts.json: the component versions seen when every core probe
// last passed. A version change alone is `changed` (a desktop that updates
// daily must not alarm); a failing core probe is `broken`.

export const CORE_PROBES = ["hypr", "plugin", "module", "spawn", "binds"] as const;

export type ContractStatus = "ok" | "changed" | "broken";

export interface ContractReport {
  readonly status: ContractStatus;
  readonly failing: readonly string[];
  readonly changed: readonly { readonly name: string; readonly from: string | null; readonly to: string }[];
}

export function contractsPath(): string {
  return join(stateDir(), "contracts.json");
}

function readBaseline(): Record<string, string> | undefined {
  const path = contractsPath();
  if (!existsSync(path)) return undefined;
  // An unreadable baseline is no baseline: the next passing run rewrites it.
  const versions = parseJsonObject(readFileSync(path, "utf8"))?.["versions"];
  if (typeof versions !== "object" || versions === null) return undefined;
  return Object.fromEntries(Object.entries(versions).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

function writeBaseline(versions: Record<string, string>): void {
  const path = join(ensureStateDir(), "contracts.json");
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ versions }, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, path);
}

export function compareContracts(checks: readonly Check[]): ContractReport {
  const failing = CORE_PROBES.filter((name) => checks.find((item) => item.name === name)?.status !== "ok");
  if (failing.length > 0) return { status: "broken", failing, changed: [] };
  const versions = Object.fromEntries(
    checks.flatMap((item) => (item.version === undefined ? [] : [[item.name, item.version] as const])),
  );
  const baseline = readBaseline();
  const changed = Object.entries(versions)
    .filter(([name, version]) => baseline !== undefined && baseline[name] !== version)
    .map(([name, to]) => ({ name, from: baseline?.[name] ?? null, to }));
  if (baseline === undefined || changed.length > 0) writeBaseline(versions);
  return { status: changed.length > 0 ? "changed" : "ok", failing: [], changed };
}
