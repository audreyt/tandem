import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

// Filesystem changes made by `tandem install`, each remembered with what was
// at its path before, so a failed run puts every path back as it found it.

export function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** One POSIX shell word: single-quoted, so no character reaches the shell as syntax. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export type Prior =
  | { readonly kind: "absent" }
  | { readonly kind: "file"; readonly data: Buffer; readonly mode: number }
  | { readonly kind: "link"; readonly target: string }
  | { readonly kind: "dir" };

export type PathKind = "file" | "link" | "dir";

function isMissing(e: unknown): boolean {
  return (e as NodeJS.ErrnoException).code === "ENOENT";
}

export function priorOf(path: string): Prior {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (e) {
    if (isMissing(e)) return { kind: "absent" };
    throw e;
  }
  if (stat.isSymbolicLink()) return { kind: "link", target: readlinkSync(path) };
  if (stat.isDirectory()) return { kind: "dir" };
  return { kind: "file", data: readFileSync(path), mode: stat.mode & 0o7777 };
}

export function kindOf(path: string): PathKind | null {
  const prior = priorOf(path);
  return prior.kind === "absent" ? null : prior.kind;
}

export function writeAtomic(path: string, data: string | Uint8Array, mode: number): void {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, data, { mode });
  chmodSync(temp, mode);
  renameSync(temp, path);
}

/** A directory goes only when empty; an absent path is already removed. */
export function removePath(path: string, kind: PathKind): void {
  const now = kindOf(path);
  if (now === null) return;
  if (kind === "dir") {
    if (now !== "dir") return;
    try {
      rmdirSync(path);
    } catch (e) {
      // A directory someone else put files in stays.
      if ((e as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw e;
    }
    return;
  }
  if (now === "dir") throw new Error(`refusing to remove ${path}: it is a directory`);
  unlinkSync(path);
}

function restore(path: string, prior: Prior): void {
  switch (prior.kind) {
    case "absent": {
      const now = kindOf(path);
      if (now !== null) removePath(path, now);
      return;
    }
    case "dir":
      if (kindOf(path) !== "dir") {
        rmSync(path, { force: true });
        mkdirSync(path);
      }
      return;
    case "file":
      if (kindOf(path) === "link") unlinkSync(path);
      writeAtomic(path, prior.data, prior.mode);
      return;
    case "link":
      rmSync(path, { force: true });
      symlinkSync(prior.target, path);
      return;
  }
}

export class Changes {
  private readonly priors = new Map<string, Prior>();

  /** Records what is at `path` now, once, before the first change to it. */
  remember(path: string): void {
    if (!this.priors.has(path)) this.priors.set(path, priorOf(path));
  }

  /** Paths this run brought into being, in the order it made them. */
  created(): readonly string[] {
    return [...this.priors].filter(([path, prior]) => prior.kind === "absent" && existsSync(path)).map(([path]) => path);
  }

  ensureDir(dir: string, mode = 0o755): void {
    const missing: string[] = [];
    for (let at = dir; !existsSync(at); at = dirname(at)) missing.unshift(at);
    for (const path of missing) {
      this.remember(path);
      mkdirSync(path, { mode });
    }
  }

  write(path: string, data: string | Uint8Array, mode: number): void {
    this.ensureDir(dirname(path));
    this.remember(path);
    if (kindOf(path) === "link") unlinkSync(path);
    writeAtomic(path, data, mode);
  }

  /** Rewrites a file in place, through a link when it is one, so a link
   * that another tool keeps there stays a link. */
  edit(path: string, data: string): void {
    const target = existsSync(path) ? realpathSync(path) : path;
    this.ensureDir(dirname(target));
    this.remember(target);
    writeFileSync(target, data, { mode: 0o644 });
  }

  link(path: string, target: string): void {
    this.ensureDir(dirname(path));
    this.remember(path);
    const now = kindOf(path);
    if (now === "dir") throw new Error(`${path} is a directory, not Tandem's link`);
    if (now !== null) unlinkSync(path);
    symlinkSync(target, path);
  }

  /** A real directory at `path`; a link there is replaced. */
  makeDir(path: string): void {
    this.ensureDir(dirname(path));
    this.remember(path);
    const now = kindOf(path);
    if (now === "dir") return;
    if (now !== null) unlinkSync(path);
    mkdirSync(path, { mode: 0o755 });
  }

  remove(path: string): void {
    this.remember(path);
    const now = kindOf(path);
    if (now !== null) removePath(path, now);
  }

  /** Puts every remembered path back, newest first; returns how many. */
  rollback(): number {
    const entries = [...this.priors].reverse();
    for (const [path, prior] of entries) restore(path, prior);
    this.priors.clear();
    return entries.length;
  }
}
