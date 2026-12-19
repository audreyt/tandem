import type { Command } from "../cli.ts";
import { compareContracts } from "../core/contracts.ts";
import type { ContractReport } from "../core/contracts.ts";
import { runDoctor } from "../core/doctor.ts";
import { realDoctorEnv } from "../core/doctor-env.ts";
import type { Check, DoctorEnv } from "../core/doctor-env.ts";
import { EXIT } from "../core/exit.ts";

export const name = "doctor" as const;
export const summary = "Check every component Tandem depends on, read-only" as const;

const USAGE = "usage: tandem doctor [--json] [--contracts]";

interface Options {
  readonly json: boolean;
  readonly contracts: boolean;
}

function parseArgs(argv: readonly string[]): Options | string {
  let json = false;
  let contracts = false;
  for (const arg of argv) {
    if (arg === "--json") json = true;
    else if (arg === "--contracts") contracts = true;
    else return `unknown argument: ${arg}`;
  }
  return { json, contracts };
}

function humanReport(checks: readonly Check[], contracts: ContractReport | undefined): string {
  const lines = checks.map((item) => {
    const fix = item.fix === "" ? "" : `\n    fix: ${item.fix}`;
    return `${item.status.padEnd(13)} ${item.name}: ${item.detail}${fix}`;
  });
  if (contracts !== undefined) {
    const changed = contracts.changed.map((item) => `${item.name} ${item.from ?? "(new)"} -> ${item.to}`);
    const why = contracts.status === "broken" ? contracts.failing.join(", ") : changed.join(", ");
    lines.push(`contracts: ${contracts.status}${why === "" ? "" : ` (${why})`}`);
  }
  return lines.join("\n");
}

export async function runWith(argv: readonly string[], env: DoctorEnv): Promise<number> {
  const options = parseArgs(argv);
  if (typeof options === "string") {
    console.error(`${options}\n${USAGE}`);
    if (argv.includes("--json")) console.log(JSON.stringify({ ok: false, error: options, code: EXIT.USAGE }));
    return EXIT.USAGE;
  }
  const checks = await runDoctor(env);
  const contracts = options.contracts ? compareContracts(checks) : undefined;
  const broken = contracts?.status === "broken";
  if (options.json) {
    console.log(JSON.stringify({ ok: !broken, checks, ...(contracts === undefined ? {} : { contracts }) }));
  } else {
    console.log(humanReport(checks, contracts));
  }
  return broken ? EXIT.FAILURE : EXIT.OK;
}

export function run(argv: readonly string[]): Promise<number> {
  return runWith(argv, realDoctorEnv());
}

export const command: Command = { name, summary, run };
