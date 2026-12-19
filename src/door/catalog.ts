import { readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { EXIT } from "../core/exit.ts";
import { ensureStateDir, stateDir } from "../core/paths.ts";

// What this Omarchy offers: the commands `omarchy commands --json` lists and
// the themes that are installed. The catalogue is asked for once per Omarchy
// version and kept in <state>/catalog.json; everything the front door runs is
// checked against it.

export class CatalogError extends Error {
  readonly exitCode = EXIT.UNSUPPORTED;

  constructor(message: string) {
    super(message);
    this.name = "CatalogError";
  }
}

export interface CatalogEntry {
  readonly route: string;
  readonly name: string;
  readonly summary: string;
  readonly examples: readonly string[];
  readonly requires_sudo: boolean;
  readonly binary: string;
  /** Every route that reaches this command: its own and its aliases. */
  readonly routes: readonly string[];
}

export interface Resolved {
  readonly entry: CatalogEntry;
  readonly args: readonly string[];
}

export interface Hit {
  readonly entry: CatalogEntry;
  readonly score: number;
}

export interface Catalog {
  readonly entries: readonly CatalogEntry[];
  /** The command an argv runs: the longest route its words spell, by route,
   * alias or binary name. Undefined for anything that is no Omarchy command. */
  resolve(argv: readonly string[]): Resolved | undefined;
  search(words: readonly string[], limit: number): readonly Hit[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** The entries of an `omarchy commands --json` reply. Hidden entries are
 * dropped. An entry without a route or without its sudo flag is an error:
 * nothing is assumed about a command that may need root. */
export function parseCatalog(reply: unknown): CatalogEntry[] {
  const commands = isRecord(reply) ? reply["commands"] : undefined;
  if (!Array.isArray(commands)) throw new CatalogError("the omarchy catalogue holds no commands list");
  const entries: CatalogEntry[] = [];
  commands.forEach((value: unknown, index) => {
    if (!isRecord(value)) throw new CatalogError(`catalogue entry ${index} is not an object`);
    const { route, requires_sudo } = value;
    if (typeof route !== "string" || route === "" || typeof requires_sudo !== "boolean") {
      throw new CatalogError(`catalogue entry ${index} has no route or no requires_sudo flag`);
    }
    if (value["hidden"] === true) return;
    entries.push({
      route,
      name: text(value["name"]),
      summary: text(value["summary"]),
      examples: strings(value["examples"]),
      requires_sudo,
      binary: text(value["binary"]),
      routes: [...new Set([route, ...strings(value["routes"]), ...strings(value["aliases"])])],
    });
  });
  return entries;
}

function wordsOf(value: string): string[] {
  return value.toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

export function indexCatalog(entries: readonly CatalogEntry[]): Catalog {
  const byRoute = new Map<string, CatalogEntry>();
  const byBinary = new Map<string, CatalogEntry>();
  for (const entry of entries) {
    for (const route of entry.routes) if (!byRoute.has(route)) byRoute.set(route, entry);
    if (entry.binary !== "") byBinary.set(entry.binary, entry);
  }
  const index = entries.map((entry) => ({
    entry,
    words: new Set(wordsOf([entry.route, entry.name, entry.summary, ...entry.examples].join(" "))),
  }));

  return {
    entries,
    resolve(argv) {
      const [program, ...rest] = argv;
      if (program === undefined) return undefined;
      if (program !== "omarchy") {
        const entry = byBinary.get(basename(program));
        return entry === undefined ? undefined : { entry, args: rest };
      }
      for (let length = argv.length; length > 1; length -= 1) {
        const entry = byRoute.get(argv.slice(0, length).join(" "));
        if (entry !== undefined) return { entry, args: argv.slice(length) };
      }
      return undefined;
    },
    search(words, limit) {
      const wanted = [...new Set(words.map((word) => word.toLowerCase()))];
      return index
        .map((item) => ({ entry: item.entry, score: wanted.filter((word) => item.words.has(word)).length }))
        .filter((hit) => hit.score > 0)
        .sort((a, b) => b.score - a.score || a.entry.route.localeCompare(b.entry.route))
        .slice(0, limit);
    },
  };
}

function omarchyPath(): string {
  const path = process.env["OMARCHY_PATH"];
  return path !== undefined && path !== "" ? path : "/usr/share/omarchy";
}

export function catalogCacheFile(): string {
  return join(stateDir(), "catalog.json");
}

/** What the cache is kept for: the Omarchy version, the `omarchy` program
 * that answered, and when its command directory last changed. A development
 * checkout keeps one version text across commits, so the directory time is
 * what tells two of its catalogues apart. */
function cacheKey(program: string): string {
  let version = "unknown";
  let changed = 0;
  try {
    version = readFileSync(join(omarchyPath(), "version"), "utf8").trim() || "unknown";
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  try {
    changed = statSync(join(omarchyPath(), "bin")).mtimeMs;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  return `${version} ${program} ${changed}`;
}

function readCache(key: string): CatalogEntry[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(catalogCacheFile(), "utf8"));
  } catch (e) {
    if (e instanceof SyntaxError || (e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  if (!isRecord(parsed) || parsed["key"] !== key) return null;
  try {
    return parseCatalog(parsed["reply"]);
  } catch (e) {
    if (e instanceof CatalogError) return null;
    throw e;
  }
}

function writeCache(key: string, reply: unknown): void {
  const file = catalogCacheFile();
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    ensureStateDir();
    writeFileSync(temp, `${JSON.stringify({ key, reply })}\n`, { mode: 0o600 });
    renameSync(temp, file);
  } catch (e) {
    // The cache only saves a later call; the catalogue in hand is still good.
    rmSync(temp, { force: true });
    if (!(e instanceof Error)) throw e;
    console.error(`catalog: the cache was not written: ${e.message}`);
  }
}

async function askOmarchy(program: string): Promise<unknown> {
  const proc = Bun.spawn([program, "commands", "--json"], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env } });
  const [stdout, stderr, status] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (status !== 0) throw new CatalogError(`omarchy commands --json exited ${status}: ${stderr.trim()}`);
  try {
    const parsed: unknown = JSON.parse(stdout);
    return parsed;
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    throw new CatalogError(`omarchy commands --json printed no JSON: ${e.message}`);
  }
}

/** The catalogue of the `omarchy` on PATH, from the cache when it was made
 * for this version. Throws CatalogError (exit 7) when Omarchy cannot be asked. */
export async function loadCatalog(): Promise<Catalog> {
  const program = Bun.which("omarchy", { PATH: process.env.PATH ?? "" });
  if (program === null) throw new CatalogError("omarchy is not on PATH, so there is no command catalogue");
  const key = cacheKey(program);
  const cached = readCache(key);
  if (cached !== null) return indexCatalog(cached);
  const reply = await askOmarchy(program);
  const entries = parseCatalog(reply);
  writeCache(key, reply);
  return indexCatalog(entries);
}

/** Folder names of the installed themes, as `omarchy theme set` looks them
 * up: Omarchy's own and the user's. */
export function installedThemes(): string[] {
  const names = new Set<string>();
  for (const dir of [join(omarchyPath(), "themes"), join(homedir(), ".config", "omarchy", "themes")]) {
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory() || entry.isSymbolicLink()) names.add(entry.name);
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  return [...names].sort();
}
