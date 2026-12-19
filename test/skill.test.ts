import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { VERSION, discoverCommands } from "../src/cli.ts";
import { discoverTools } from "../src/mcp/server.ts";

const repoRoot = join(import.meta.dir, "..");
const binPath = join(repoRoot, "bin", "tandem");

// The names a guide may mention: the commands `tandem help` lists, `help`
// itself (cli.ts answers it), and the tools `tandem mcp` serves. Every
// `tandem seat` and `tandem ax` subcommand has a same-named MCP tool, so
// subcommands are checked against the tool list.
interface KnownNames {
  readonly commands: ReadonlySet<string>;
  readonly tools: ReadonlySet<string>;
}

interface NameCheck {
  readonly names: readonly string[];
  readonly unknown: readonly string[];
}

function checkNames(text: string, known: KnownNames): NameCheck {
  const names = new Set<string>();
  const unknown = new Set<string>();
  const note = (ref: string, isKnown: boolean): void => {
    names.add(ref);
    if (!isKnown) unknown.add(ref);
  };
  for (const [ref, command = ""] of text.matchAll(/\btandem ([a-z][a-z-]*)/g)) {
    note(ref, known.commands.has(command));
  }
  for (const [ref, group = "", sub = ""] of text.matchAll(/\btandem (seat|ax) ([a-z][a-z-]*)/g)) {
    note(ref, known.tools.has(`tandem_${group}_${sub.replaceAll("-", "_")}`));
  }
  for (const [tool] of text.matchAll(/\btandem_[a-z_]+/g)) note(tool, known.tools.has(tool));
  return { names: [...names].sort(), unknown: [...unknown].sort() };
}

interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
}

function runCli(args: readonly string[]): CliResult {
  const result = Bun.spawnSync([binPath, ...args], { cwd: repoRoot });
  return { exitCode: result.exitCode, stdout: new TextDecoder().decode(result.stdout) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

describe("tandem skill", () => {
  let known: KnownNames;
  let text: CliResult;
  beforeAll(async () => {
    const commands = (await discoverCommands()).map((command) => command.name);
    const tools = (await discoverTools()).map((tool) => tool.name);
    known = { commands: new Set(["help", ...commands]), tools: new Set(tools) };
    text = runCli(["skill"]);
  });

  test("bin/tandem skill exits 0 and names only real commands and MCP tools", () => {
    const check = checkNames(text.stdout, known);
    expect(text.exitCode).toBe(0);
    expect(check.names.length).toBeGreaterThan(0);
    expect(check.unknown).toEqual([]);
  });

  test("skill --json carries the package version and the same guide", () => {
    const result = runCli(["skill", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ ok: true, version: VERSION, guide: text.stdout.trimEnd() });
  });

  test("a stray argument exits 2 with one JSON object under --json", () => {
    const result = runCli(["skill", "extra", "--json"]);
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, code: 2 });
  });

  test("the name check fails a guide with unknown names and names each one", () => {
    const fixture = readFileSync(join(import.meta.dir, "fixtures", "skill", "unknown-names.md"), "utf8");
    expect(checkNames(fixture, known).unknown).toEqual([
      "tandem nosuchcommand",
      "tandem seat nosuchsub",
      "tandem_nosuchtool",
      "tandem_say",
    ]);
  });

  test("skill/SKILL.md frontmatter names the skill tandem and its body runs tandem skill", () => {
    const stub = readFileSync(join(repoRoot, "skill", "SKILL.md"), "utf8");
    const [, frontmatter = "", body = ""] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(stub) ?? [];
    const meta: unknown = Bun.YAML.parse(frontmatter);
    expect(isRecord(meta) && meta["name"]).toBe("tandem");
    expect(isRecord(meta) && typeof meta["description"] === "string" && meta["description"] !== "").toBe(true);
    const check = checkNames(body, known);
    expect(check.names).toContain("tandem skill");
    expect(check.unknown).toEqual([]);
  });
});
