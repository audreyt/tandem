import { chmodSync, mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Tandem's XDG directories. The resolvers are pure (they only read the
// environment); the ensure* helpers create the directory. TANDEM_* env vars
// override the XDG defaults and are how tests and fixtures point Tandem at
// scratch space.

export function stateDir(): string {
  const override = process.env["TANDEM_STATE_DIR"];
  if (override !== undefined && override !== "") return override;
  const base = process.env["XDG_STATE_HOME"] ?? join(homedir(), ".local", "state");
  return join(base, "tandem");
}

export function runtimeDir(): string {
  const override = process.env["TANDEM_RUNTIME_DIR"];
  if (override !== undefined && override !== "") return override;
  const xdgRuntime = process.env["XDG_RUNTIME_DIR"];
  const base =
    xdgRuntime !== undefined && xdgRuntime !== ""
      ? xdgRuntime
      : join(tmpdir(), `tandem-runtime-${process.getuid?.() ?? 0}`);
  return join(base, "tandem");
}

// TANDEM_CONFIG may point at a config file (a path ending in .toml) or at a
// config directory (the file is then <dir>/config.toml).
export function configFile(): string {
  const override = process.env["TANDEM_CONFIG"];
  if (override !== undefined && override !== "") {
    return override.endsWith(".toml") ? override : join(override, "config.toml");
  }
  return join(configDir(), "config.toml");
}

export function configDir(): string {
  const override = process.env["TANDEM_CONFIG"];
  if (override !== undefined && override !== "") {
    return override.endsWith(".toml") ? dirname(override) : override;
  }
  const base = process.env["XDG_CONFIG_HOME"] ?? join(homedir(), ".config");
  return join(base, "tandem");
}

export function ensureDir(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Enforce the mode explicitly: a pre-existing directory, or a umask that
  // already narrowed the mkdir mode, must not leave the directory wider
  // than 0o700.
  chmodSync(dir, 0o700);
  return dir;
}

export function ensureStateDir(): string {
  return ensureDir(stateDir());
}

export function ensureRuntimeDir(): string {
  return ensureDir(runtimeDir());
}

export function ensureConfigDir(): string {
  return ensureDir(configDir());
}
