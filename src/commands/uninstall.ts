import type { Command } from "../cli.ts";
import { EXIT } from "../core/exit.ts";
import { pinInstance, realInstallEnv, type InstallEnv } from "../install/env.ts";
import { Report } from "../install/report.ts";
import { uninstall } from "../install/uninstall.ts";

export const name = "uninstall" as const;
export const summary = "Remove what tandem install added; --purge also deletes Tandem's config and state" as const;

const USAGE = "usage: tandem uninstall [--purge] [--json]";

export async function run(argv: readonly string[], env: InstallEnv = realInstallEnv()): Promise<number> {
  const report = new Report(argv.includes("--json"));
  const unknown = argv.find((arg) => arg !== "--purge" && arg !== "--json");
  if (unknown !== undefined) {
    report.diagnostic(`unknown argument: ${unknown}\n${USAGE}`);
    return report.finish(EXIT.USAGE, { error: `unknown argument: ${unknown}` });
  }
  await pinInstance(env.exec);
  return uninstall(env, argv.includes("--purge"), report);
}

export const command: Command = { name, summary, run };
