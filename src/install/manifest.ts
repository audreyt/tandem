import { existsSync, readFileSync } from "node:fs";
import { kindOf, sha256, writeAtomic, type PathKind } from "./files.ts";

// <state>/install-manifest.json: every path install owns, the saved copies
// of the two files it edits in place, and the hashes it recorded.

export interface OwnedPath {
  readonly path: string;
  readonly kind: PathKind;
  readonly sha256: string | null;
}

/** A file edited in place and the copy taken before the edit; `copy` is null
 * when the file did not exist. */
export interface SavedCopy {
  readonly original: string;
  readonly copy: string | null;
  readonly sha256: string | null;
}

export interface InstallManifest {
  readonly version: string;
  readonly repo: string;
  readonly installed_at: string;
  readonly owned: readonly OwnedPath[];
  readonly host_lua: SavedCopy;
  readonly shell_json: SavedCopy;
  readonly bindings_lua_sha256: string | null;
  readonly dotfiles_status_exit: number | null;
  readonly tunnel: "restored" | "failed" | "absent";
}

const KINDS: readonly PathKind[] = ["file", "link", "dir"];

export function describePath(path: string): OwnedPath | null {
  const kind = kindOf(path);
  if (kind === null) return null;
  return { path, kind, sha256: kind === "file" ? sha256(readFileSync(path)) : null };
}

/** The paths in `paths` and `previous` that exist now, previous ones first. */
export function ownedPaths(previous: readonly OwnedPath[], paths: readonly string[]): OwnedPath[] {
  const ordered = [...new Set([...previous.map((entry) => entry.path), ...paths])];
  return ordered.flatMap((path) => describePath(path) ?? []);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function corrupt(path: string, detail: string): never {
  throw new Error(`install manifest ${path} is corrupt: ${detail}`);
}

function savedCopy(value: unknown, path: string, key: string): SavedCopy {
  if (!isRecord(value) || typeof value["original"] !== "string") corrupt(path, `${key}.original`);
  const copy = value["copy"];
  const hash = value["sha256"];
  if (copy !== null && typeof copy !== "string") corrupt(path, `${key}.copy`);
  if (hash !== null && typeof hash !== "string") corrupt(path, `${key}.sha256`);
  return { original: value["original"], copy, sha256: hash };
}

function owned(value: unknown, path: string): OwnedPath[] {
  if (!Array.isArray(value)) corrupt(path, "owned");
  return value.map((entry, index) => {
    const kind = KINDS.find((candidate) => isRecord(entry) && entry["kind"] === candidate);
    if (!isRecord(entry) || typeof entry["path"] !== "string" || kind === undefined) corrupt(path, `owned[${index}]`);
    const hash = entry["sha256"];
    return { path: entry["path"], kind, sha256: typeof hash === "string" ? hash : null };
  });
}

export function readManifest(path: string): InstallManifest | null {
  if (!existsSync(path)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    corrupt(path, e.message);
  }
  if (!isRecord(parsed)) corrupt(path, "not a JSON object");
  const text = (key: string): string => {
    const value = parsed[key];
    return typeof value === "string" ? value : corrupt(path, key);
  };
  const bindings = parsed["bindings_lua_sha256"];
  const dotfiles = parsed["dotfiles_status_exit"];
  const tunnel = parsed["tunnel"];
  return {
    version: text("version"),
    repo: text("repo"),
    installed_at: text("installed_at"),
    owned: owned(parsed["owned"], path),
    host_lua: savedCopy(parsed["host_lua"], path, "host_lua"),
    shell_json: savedCopy(parsed["shell_json"], path, "shell_json"),
    bindings_lua_sha256: typeof bindings === "string" ? bindings : null,
    dotfiles_status_exit: typeof dotfiles === "number" ? dotfiles : null,
    tunnel: tunnel === "restored" || tunnel === "failed" ? tunnel : "absent",
  };
}

export function writeManifest(path: string, manifest: InstallManifest): void {
  writeAtomic(path, `${JSON.stringify(manifest, null, 2)}\n`, 0o600);
}
