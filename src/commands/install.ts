import { parseArgs } from "node:util";
import type { Command } from "../cli.ts";
import { ConfigError } from "../core/config.ts";
import { EXIT } from "../core/exit.ts";
import { pinInstance, realInstallEnv, type InstallEnv } from "../install/env.ts";
import type { InstallOptions } from "../install/extras.ts";
import { install } from "../install/install.ts";
import { Report } from "../install/report.ts";

export const name = "install" as const;
export const summary = "Install Tandem into this desktop: launcher, Hyprland module, shell plugin, skill and update check" as const;

const USAGE = "usage: tandem install [--drawer-seed '<json argv>'] [--dotfiles-status '<json argv>'] [--json]";

class UsageError extends Error {}

// A lone surrogate has no TOML form, so it is refused here rather than in config.toml.
const LONE_SURROGATE = /[\uD800-\uDFFF]/u;

function argvOption(raw: string | undefined, flag: string): readonly string[] | null {
  if (raw === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    throw new UsageError(`${flag} must be a JSON array of strings: ${e.message}`);
  }
  const valid =
    Array.isArray(parsed) &&
    parsed.length > 0 &&
    parsed.every((item) => typeof item === "string" && item !== "" && !LONE_SURROGATE.test(item));
  if (!valid) throw new UsageError(`${flag} must be a JSON array of non-empty strings`);
  return parsed as string[];
}

function parse(argv: readonly string[]): { readonly options: InstallOptions; readonly json: boolean } {
  let values;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: false,
      options: {
        "drawer-seed": { type: "string" },
        "dotfiles-status": { type: "string" },
        json: { type: "boolean" },
      },
    }));
  } catch (e) {
    if (e instanceof TypeError) throw new UsageError(e.message);
    throw e;
  }
  return {
    options: {
      drawerSeed: argvOption(values["drawer-seed"], "--drawer-seed"),
      dotfilesStatus: argvOption(values["dotfiles-status"], "--dotfiles-status"),
    },
    json: values.json === true,
  };
}

export async function run(argv: readonly string[], env: InstallEnv = realInstallEnv()): Promise<number> {
  const report = new Report(argv.includes("--json"));
  let parsed;
  try {
    parsed = parse(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    report.diagnostic(`${e.message}\n${USAGE}`);
    return report.finish(EXIT.USAGE, { error: e.message });
  }
  await pinInstance(env.exec);
  try {
    return await install(env, parsed.options, report);
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    report.diagnostic(e.message);
    return report.finish(EXIT.USAGE, { error: e.message });
  }
}

export const command: Command = { name, summary, run };
