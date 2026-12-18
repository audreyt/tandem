import { existsSync } from "node:fs";
import type { Command } from "../cli.ts";
import {
  CONFIG_SCHEMA,
  ConfigError,
  loadConfig,
  type TandemConfig,
} from "../core/config.ts";
import { EXIT } from "../core/exit.ts";
import { configDir, configFile } from "../core/paths.ts";

export const name = "config" as const;
export const summary = "Show the resolved Tandem configuration" as const;

const USAGE = "usage: tandem config show|path [--json]";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function formatValue(value: unknown): string {
  if (Array.isArray(value)) return JSON.stringify(value);
  if (typeof value === "string") return value;
  return JSON.stringify(value) ?? String(value);
}

function formatConfig(config: TandemConfig): string {
  const lines: string[] = [];
  for (const entry of CONFIG_SCHEMA) {
    const section = asRecord(config[entry.section]);
    lines.push(`${entry.section}.${entry.key}=${formatValue(section[entry.key])}`);
  }
  const knownSeatKeys = new Set(
    CONFIG_SCHEMA.filter((entry) => entry.section === "seat").map((entry) => entry.key),
  );
  const seat = asRecord(config.seat);
  for (const key of Object.keys(seat).sort()) {
    if (knownSeatKeys.has(key)) continue;
    lines.push(`seat.${key}=${formatValue(seat[key])}`);
  }
  return lines.join("\n");
}

export function run(argv: readonly string[]): number {
  const subcommand = argv[0];
  if (subcommand !== "show" && subcommand !== "path") {
    console.error(
      subcommand === undefined ? USAGE : `unknown config subcommand: ${subcommand}\n${USAGE}`,
    );
    return EXIT.USAGE;
  }
  let json = false;
  for (const flag of argv.slice(1)) {
    if (flag === "--json") {
      json = true;
    } else {
      console.error(`unknown flag: ${flag}\n${USAGE}`);
      return EXIT.USAGE;
    }
  }

  if (subcommand === "path") {
    const file = configFile();
    if (json) {
      console.log(
        JSON.stringify({ config_file: file, config_dir: configDir(), exists: existsSync(file) }),
      );
    } else {
      console.log(file);
    }
    return EXIT.OK;
  }

  let config: TandemConfig;
  try {
    config = loadConfig();
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(e.message);
      return EXIT.USAGE;
    }
    throw e;
  }
  if (json) {
    console.log(JSON.stringify(config));
  } else {
    console.log(formatConfig(config));
  }
  return EXIT.OK;
}

export const command: Command = { name, summary, run };
