import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const repoRoot = join(import.meta.dir, "..");
const DOCUMENTS: readonly string[] = ["README.md", "README.zh-TW.md", join("docs", "SECURITY.md")];
const FLEET_HOST = /\b(dgx|msi|mnemon)\b/i;
const LIMIT_ID = /^(A\d+|B)$/;

/** The first word after every lowercase `tandem` that stands as a command
 * (not part of a path, a class name or `tandem_*` tool), when it is not a
 * known command. Placeholders (`tandem <command>`) and flags
 * (`tandem --version`) are not command words. */
export function findUnknownCommands(markdown: string, known: ReadonlySet<string>): string[] {
  const unknown = new Set<string>();
  for (const match of markdown.matchAll(/(?<![\w.-])tandem\s+([a-z_][a-z0-9_-]*)/g)) {
    const name = match[1] ?? "";
    if (known.has(name) === false) unknown.add(name);
  }
  return [...unknown].sort();
}

/** Every relative link target (`[text](target)`) that names no existing
 * file or directory relative to the document's own directory. */
export function findBrokenLinks(filePath: string, markdown: string): string[] {
  const broken: string[] = [];
  for (const match of markdown.matchAll(/\]\(([^)\s]+)\)/g)) {
    const target = match[1] ?? "";
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#")) continue;
    const path = target.split("#")[0] ?? "";
    if (existsSync(resolve(dirname(filePath), path)) === false) broken.push(target);
  }
  return broken;
}

export interface LimitsRow {
  readonly id: string;
  readonly observed: string;
}

/** The rows of the verified-limits table: `| ID | Attempt | Expected |
 * Observed | Meaning |`, recognised by an id such as `A3` or `B`. */
export function extractLimitsRows(markdown: string): LimitsRow[] {
  const rows: LimitsRow[] = [];
  for (const line of markdown.split("\n")) {
    if (line.startsWith("|") === false) continue;
    const cells = line.split("|").slice(1, -1).map((cell) => cell.trim().replaceAll("`", ""));
    const id = cells[0] ?? "";
    if (LIMIT_ID.test(id)) rows.push({ id, observed: cells[3] ?? "" });
  }
  return rows;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && Array.isArray(value) === false;
}

function readText(relative: string): string {
  return readFileSync(join(repoRoot, relative), "utf8");
}

function redteamEntries(): LimitsRow[] {
  const parsed: unknown = JSON.parse(readText(join("test", "e2e", "redteam-results.json")));
  if (Array.isArray(parsed) === false) throw new Error("redteam-results.json is not an array");
  return parsed.map((entry: unknown) => {
    if (isRecord(entry) && typeof entry["id"] === "string" && typeof entry["observed"] === "string") {
      return { id: entry["id"], observed: entry["observed"] };
    }
    throw new Error(`redteam-results.json has an entry without id and observed: ${JSON.stringify(entry)}`);
  });
}

/** The commands `tandem help --json` lists, plus `help` itself (cli.ts answers it). */
async function helpCommands(): Promise<ReadonlySet<string>> {
  const proc = Bun.spawn([join(repoRoot, "bin", "tandem"), "help", "--json"], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  if (code !== 0) throw new Error(`tandem help --json exited ${code}`);
  const parsed: unknown = JSON.parse(stdout);
  const commands = isRecord(parsed) ? parsed["commands"] : undefined;
  if (Array.isArray(commands) === false) throw new Error("tandem help --json printed no command list");
  const names = commands.map((command: unknown) => (isRecord(command) ? String(command["name"]) : ""));
  return new Set(["help", ...names]);
}

let known: ReadonlySet<string> = new Set();

beforeAll(async () => {
  known = await helpCommands();
});

describe("command names", () => {
  test.each(DOCUMENTS)("every tandem command in %s is listed by tandem help", (document) => {
    expect(findUnknownCommands(readText(document), known)).toEqual([]);
  });

  test("a document naming tandem nosuchcommand fails the check and names it", () => {
    const fixture = [
      "Run `tandem nosuchcommand`, then `bin/tandem install` and `tandem seat up`.",
      "`tandem help`, `tandem --version` and `tandem <command>` are fine;",
      "so are `au.tandem`, `tandem-handed`, `tandem_look` and `$XDG_STATE_HOME/tandem/audit.ndjson`.",
    ].join("\n");
    expect(findUnknownCommands(fixture, known)).toEqual(["nosuchcommand"]);
  });
});

describe("relative links", () => {
  test.each(DOCUMENTS)("every relative link in %s resolves to a file", (document) => {
    expect(findBrokenLinks(join(repoRoot, document), readText(document))).toEqual([]);
  });

  test("a link to a missing file is reported, a fragment is ignored", () => {
    const fixture = "[gone](../no-such-file.md) [ok](../README.md#install) [web](https://example.org) [here](#top)";
    expect(findBrokenLinks(join(repoRoot, "docs", "SECURITY.md"), fixture)).toEqual(["../no-such-file.md"]);
  });
});

describe("verified limits", () => {
  test("docs/SECURITY.md has one row per red-team entry, with its observed status", () => {
    const rows = extractLimitsRows(readText(join("docs", "SECURITY.md")));
    const entries = redteamEntries();
    expect(rows.map((row) => row.id).sort()).toEqual(entries.map((entry) => entry.id).sort());
    expect(rows.length).toBe(entries.length);
    for (const entry of entries) {
      expect(rows.find((row) => row.id === entry.id)?.observed).toBe(entry.observed);
    }
  });

  test("limits rows are read by id with their observed cell, an unknown id included", () => {
    const fixture = ["| ID | Attempt | Expected | Observed | Meaning |", "| --- | --- | --- | --- | --- |", "| A1 | x | refused | `refused` | y |", "| A99 | x | refused | `not run` | y |"].join("\n");
    expect(extractLimitsRows(fixture)).toEqual([
      { id: "A1", observed: "refused" },
      { id: "A99", observed: "not run" },
    ]);
  });
});

describe("fleet host names", () => {
  const docsDir = join(repoRoot, "docs");
  const files = ["README.md", "README.zh-TW.md", ...readdirSync(docsDir).map((name) => join("docs", name))];

  test.each(files)("%s names no fleet host", (file) => {
    const hits = readText(file)
      .split("\n")
      .filter((line) => FLEET_HOST.test(line));
    expect(hits).toEqual([]);
  });
});
