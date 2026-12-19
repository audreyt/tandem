import { readFileSync } from "node:fs";
import { ConfigError, phrasesPath } from "../core/config.ts";

// The owner's own phrases: ~/.config/tandem/phrases.toml (TANDEM_PHRASES
// overrides the path) holds [[phrase]] tables with `say`, the wordings, and
// `run`, the argv they stand for. A phrase is matched whole, never in part.

export interface Phrase {
  readonly say: readonly string[];
  readonly run: readonly string[];
}

export function normalizePhrase(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[\p{P}\s]/gu, "");
}

function invalid(path: string, what: string): never {
  throw new ConfigError(`invalid phrases file ${path}: ${what}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function words(value: unknown, path: string, key: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || !value.every((item) => typeof item === "string" && item !== "")) {
    invalid(path, `${key}: expected a non-empty array of non-empty strings`);
  }
  return value as string[];
}

/** Every phrase of the file; a missing file holds none. Anything the file
 * says that is not a phrase is an error, and so is one wording given twice. */
export function loadPhrases(path: string = phrasesPath()): Phrase[] {
  let source: string;
  try {
    source = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(source);
  } catch (e) {
    if (!(e instanceof Error)) throw e;
    invalid(path, e.message);
  }
  if (!isRecord(parsed)) invalid(path, "expected a TOML table");
  for (const key of Object.keys(parsed)) {
    if (key !== "phrase") invalid(path, `unknown key: ${key}`);
  }
  const tables = parsed["phrase"] ?? [];
  if (!Array.isArray(tables)) invalid(path, "phrase: expected [[phrase]] tables");

  const seen = new Set<string>();
  return tables.map((table: unknown, index) => {
    const at = `phrase[${index}]`;
    if (!isRecord(table)) invalid(path, `${at}: expected a table`);
    for (const key of Object.keys(table)) {
      if (key !== "say" && key !== "run") invalid(path, `unknown key: ${at}.${key}`);
    }
    const say = words(table["say"], path, `${at}.say`);
    for (const wording of say) {
      const normal = normalizePhrase(wording);
      if (normal === "") invalid(path, `${at}.say: ${JSON.stringify(wording)} holds no letter or digit`);
      if (seen.has(normal)) invalid(path, `${at}.say: ${JSON.stringify(wording)} is given twice`);
      seen.add(normal);
    }
    return { say, run: words(table["run"], path, `${at}.run`) };
  });
}

export function matchPhrase(phrases: readonly Phrase[], text: string): Phrase | undefined {
  const said = normalizePhrase(text);
  return phrases.find((phrase) => phrase.say.some((wording) => normalizePhrase(wording) === said));
}
