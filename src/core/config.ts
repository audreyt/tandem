// allow: SIZE_OK — this todo scopes creation to this one file; it is the single
// owner of the config schema, its validation, and the five-layer load order.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT } from "./exit.ts";
import { configDir, configFile, stateDir } from "./paths.ts";

// Layered configuration (todo 11). Load order, each later layer overriding
// earlier ones:
//   1. built-in conservative defaults below;
//   2. spike decision files under config/defaults/*.json (missing files keep
//      the conservative built-in: seat backend unset, no decider endpoints,
//      no host key support, look restricted to visible windows);
//   3. ~/.config/tandem/config.toml (resolved by paths.ts; never rewritten);
//   4. <state>/tunnel.json when present (adds one decider endpoint);
//   5. TANDEM_<SECTION>_<KEY> environment overrides (see ENV_OVERRIDES).
// Unknown keys and invalid values in config.toml and in environment
// overrides are ConfigError (exit 2) naming the exact dotted key.

export type FirstMessage = "prompt-flag" | "stdin";

interface ConfigShape {
  // `args` go between the backend command and its `transcribe FILE`
  // (todo 7 decision file: engine and model of the measured transcriber).
  stt: { backend: string; args: string[] };
  handoff: {
    session_label: string;
    block_label: string;
    command: string[];
    first_message: FirstMessage;
    cwd: string;
  };
  drawer: { workspace: string; seed: string[] };
  context: { rex_tail_lines: number; file: string };
  decider: {
    enabled: boolean;
    endpoints: string[];
    model: string;
    accept_p: number;
    margin: number;
    timeout_ms: number;
  };
  instant: {
    allow_routes: string[];
    confirm_routes: string[];
    window_verbs: string[];
    confirm_window_verbs: string[];
  };
  key: { quiet_s: number };
  privacy: {
    expose_titles: boolean;
    deny_classes: string[];
    capture_retention_days: number;
  };
  approval: { timeout_ms: number };
  listen: { max_seconds: number };
  replies: { speak: boolean };
  dotfiles: { status_command: string[] };
  // Fields beyond `backend` arrive from seat.json (todo 6 decision file):
  // pointer_seat, width, config_sha256, etc. They are kept verbatim.
  seat: { backend: string; [field: string]: unknown };
}

type DeepReadonly<T> = T extends readonly (infer U)[]
  ? readonly DeepReadonly<U>[]
  : T extends object
    ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
    : T;

export type TandemConfig = DeepReadonly<ConfigShape>;
export type ConfigSection = keyof ConfigShape;

const BUILTIN: ConfigShape = {
  stt: { backend: "", args: [] },
  handoff: {
    session_label: "Drawer",
    block_label: "tandem",
    command: ["omarchy-agent", "--inline"],
    first_message: "prompt-flag",
    cwd: "~/Work",
  },
  drawer: { workspace: "special:scratchpad", seed: [] },
  context: { rex_tail_lines: 20, file: "" },
  decider: {
    enabled: true,
    endpoints: [],
    model: "Cloudflare/clef-2",
    accept_p: 0.7,
    margin: 0.25,
    timeout_ms: 800,
  },
  instant: { allow_routes: [], confirm_routes: [], window_verbs: [], confirm_window_verbs: [] },
  key: { quiet_s: 2 },
  privacy: {
    expose_titles: false,
    deny_classes: [
      "^1[pP]assword",
      "^com\\.onepassword",
      "^[bB]itwarden",
      "nngceckbapebfimnlniiiahkandclblb",
      "pinentry",
      "polkit",
      "hyprlock",
    ],
    capture_retention_days: 7,
  },
  approval: { timeout_ms: 60000 },
  listen: { max_seconds: 60 },
  replies: { speak: true },
  dotfiles: { status_command: [] },
  seat: { backend: "" },
};

export const defaultConfig: TandemConfig = BUILTIN;

export interface ConfigErrorOptions {
  readonly key?: string;
  readonly line?: number;
}

export class ConfigError extends Error {
  readonly code: number = EXIT.USAGE;
  readonly key: string | undefined;
  readonly line: number | undefined;

  constructor(message: string, options: ConfigErrorOptions = {}) {
    super(message);
    this.name = "ConfigError";
    this.key = options.key;
    this.line = options.line;
  }
}

type ValueKind = "string" | "boolean" | "number" | "integer" | "stringArray" | "firstMessage";

export interface SchemaEntry {
  readonly section: ConfigSection;
  readonly key: string;
  readonly kind: ValueKind;
  readonly min?: number;
  readonly max?: number;
}

// The one schema table. Every key here has a TANDEM_<SECTION>_<KEY> env
// override (layer 5) derived from this table, so documentation, parsing,
// and validation cannot drift apart.
export const CONFIG_SCHEMA: readonly SchemaEntry[] = [
  { section: "stt", key: "backend", kind: "string" },
  { section: "stt", key: "args", kind: "stringArray" },
  { section: "handoff", key: "session_label", kind: "string" },
  { section: "handoff", key: "block_label", kind: "string" },
  { section: "handoff", key: "command", kind: "stringArray" },
  { section: "handoff", key: "first_message", kind: "firstMessage" },
  { section: "handoff", key: "cwd", kind: "string" },
  { section: "drawer", key: "workspace", kind: "string" },
  { section: "drawer", key: "seed", kind: "stringArray" },
  { section: "context", key: "rex_tail_lines", kind: "integer", min: 0 },
  { section: "context", key: "file", kind: "string" },
  { section: "decider", key: "enabled", kind: "boolean" },
  { section: "decider", key: "endpoints", kind: "stringArray" },
  { section: "decider", key: "model", kind: "string" },
  { section: "decider", key: "accept_p", kind: "number", min: 0, max: 1 },
  { section: "decider", key: "margin", kind: "number", min: 0 },
  { section: "decider", key: "timeout_ms", kind: "number", min: 0 },
  { section: "instant", key: "allow_routes", kind: "stringArray" },
  { section: "instant", key: "confirm_routes", kind: "stringArray" },
  { section: "instant", key: "window_verbs", kind: "stringArray" },
  { section: "instant", key: "confirm_window_verbs", kind: "stringArray" },
  { section: "key", key: "quiet_s", kind: "number", min: 0 },
  { section: "privacy", key: "expose_titles", kind: "boolean" },
  { section: "privacy", key: "deny_classes", kind: "stringArray" },
  { section: "privacy", key: "capture_retention_days", kind: "integer", min: 0 },
  { section: "approval", key: "timeout_ms", kind: "number", min: 0 },
  { section: "listen", key: "max_seconds", kind: "number", min: 0 },
  { section: "replies", key: "speak", kind: "boolean" },
  { section: "dotfiles", key: "status_command", kind: "stringArray" },
  { section: "seat", key: "backend", kind: "string" },
];

const SECTIONS: readonly ConfigSection[] = [
  "stt",
  "handoff",
  "drawer",
  "context",
  "decider",
  "instant",
  "key",
  "privacy",
  "approval",
  "listen",
  "replies",
  "dotfiles",
  "seat",
];

export function envOverrideFor(
  section: ConfigSection,
  key: string,
): string {
  return `TANDEM_${section.toUpperCase()}_${key.toUpperCase()}`;
}

// Spike decision files (layer 2). `section` names the config section a
// decision file feeds; files without one are measurement records only and
// never change resolved config, but their paths still resolve uniformly.
export type DecisionFileName =
  | "stt"
  | "seat"
  | "hypr"
  | "key-support"
  | "capture"
  | "binds"
  | "handoff"
  | "ax"
  | "decider";

export interface DecisionFileSpec {
  readonly file: string;
  readonly env: string;
  readonly section?: ConfigSection;
}

export const DECISION_FILES: Readonly<Record<DecisionFileName, DecisionFileSpec>> = {
  stt: { file: "stt.json", env: "TANDEM_STT_JSON", section: "stt" },
  seat: { file: "seat.json", env: "TANDEM_SEAT_JSON", section: "seat" },
  hypr: { file: "hypr.json", env: "TANDEM_HYPR_JSON" },
  "key-support": { file: "key-support.json", env: "TANDEM_KEY_SUPPORT_JSON" },
  capture: { file: "capture.json", env: "TANDEM_CAPTURE_JSON" },
  binds: { file: "binds.json", env: "TANDEM_BINDS_JSON" },
  handoff: { file: "handoff.json", env: "TANDEM_HANDOFF_JSON", section: "handoff" },
  ax: { file: "ax.json", env: "TANDEM_AX_JSON" },
  decider: { file: "decider.json", env: "TANDEM_DECIDER_JSON", section: "decider" },
};

/**
 * Documentation table: every schema key (`<section>.<key>`) to its
 * TANDEM_<SECTION>_<KEY> override, plus the path overrides. Path entries
 * use `path.` for TANDEM_PHRASES / TANDEM_SEAT_CONFIG and `decision.<name>`
 * for TANDEM_<NAME>_JSON decision-file overrides.
 */
export const ENV_OVERRIDES: Readonly<Record<string, string>> = Object.freeze({
  ...Object.fromEntries(
    CONFIG_SCHEMA.map((entry) => [
      `${entry.section}.${entry.key}`,
      envOverrideFor(entry.section, entry.key),
    ]),
  ),
  "path.phrases": "TANDEM_PHRASES",
  "path.seat_config": "TANDEM_SEAT_CONFIG",
  ...Object.fromEntries(
    Object.entries(DECISION_FILES).map(([name, spec]) => [`decision.${name}`, spec.env]),
  ),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function repoRoot(): string {
  return join(import.meta.dir, "..", "..");
}

export function decisionFilePath(name: DecisionFileName): string {
  const spec = DECISION_FILES[name];
  const override = process.env[spec.env];
  if (override !== undefined && override !== "") return override;
  return join(repoRoot(), "config", "defaults", spec.file);
}

export function loadDecisionFile(name: DecisionFileName): unknown | undefined {
  const path = decisionFilePath(name);
  if (!existsSync(path)) return undefined;
  return readJsonFile(path, "decision file");
}

function readJsonFile(path: string, label: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if (e instanceof Error) throw new ConfigError(`cannot read ${label} ${path}: ${e.message}`);
    throw e;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch (e) {
    if (e instanceof Error) {
      throw new ConfigError(`invalid JSON in ${label} ${path}: ${e.message}`);
    }
    throw e;
  }
}

export function phrasesPath(): string {
  const override = process.env["TANDEM_PHRASES"];
  if (override !== undefined && override !== "") return override;
  return join(configDir(), "phrases.toml");
}

export function seatConfigPath(): string {
  const override = process.env["TANDEM_SEAT_CONFIG"];
  if (override !== undefined && override !== "") return override;
  return join(repoRoot(), "seat", "sway.config");
}

export function tunnelPath(): string {
  return join(stateDir(), "tunnel.json");
}

export function isDeniedClass(
  className: string,
  denyClasses: readonly string[],
): boolean {
  for (const pattern of denyClasses) {
    let regex: RegExp;
    try {
      regex = new RegExp(pattern);
    } catch {
      throw new ConfigError(
        `invalid config key: privacy.deny_classes: invalid regular expression ${JSON.stringify(pattern)}`,
        { key: "privacy.deny_classes" },
      );
    }
    if (regex.test(className)) return true;
  }
  return false;
}

function expectedFor(entry: SchemaEntry): string {
  switch (entry.kind) {
    case "string":
      return "a string";
    case "boolean":
      return "a boolean";
    case "stringArray":
      return "an array of strings";
    case "firstMessage":
      return `"prompt-flag" or "stdin"`;
    case "number":
    case "integer": {
      const base = entry.kind === "integer" ? "an integer" : "a number";
      if (entry.min !== undefined && entry.max !== undefined) {
        return `${base} between ${entry.min} and ${entry.max}`;
      }
      if (entry.min !== undefined) return `${base} >= ${entry.min}`;
      if (entry.max !== undefined) return `${base} <= ${entry.max}`;
      return base;
    }
  }
}

function validateValue(entry: SchemaEntry, value: unknown, label: string): unknown {
  const dotted = `${entry.section}.${entry.key}`;
  const invalid = (expected: string): never => {
    throw new ConfigError(`invalid ${label}: ${dotted}: expected ${expected}`, { key: dotted });
  };
  switch (entry.kind) {
    case "string":
      return typeof value === "string" ? value : invalid(expectedFor(entry));
    case "boolean":
      return typeof value === "boolean" ? value : invalid(expectedFor(entry));
    case "firstMessage":
      return value === "prompt-flag" || value === "stdin"
        ? value
        : invalid(expectedFor(entry));
    case "stringArray": {
      if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
        invalid(expectedFor(entry));
      }
      const items = [...(value as string[])];
      if (entry.section === "privacy" && entry.key === "deny_classes") {
        for (const pattern of items) {
          try {
            new RegExp(pattern);
          } catch {
            throw new ConfigError(
              `invalid ${label}: ${dotted}: invalid regular expression ${JSON.stringify(pattern)}`,
              { key: dotted },
            );
          }
        }
      }
      return items;
    }
    case "number":
    case "integer": {
      if (typeof value !== "number" || !Number.isFinite(value)) invalid(expectedFor(entry));
      const numeric = value as number;
      if (entry.kind === "integer" && !Number.isInteger(numeric)) invalid(expectedFor(entry));
      if (entry.min !== undefined && numeric < entry.min) invalid(expectedFor(entry));
      if (entry.max !== undefined && numeric > entry.max) invalid(expectedFor(entry));
      return numeric;
    }
  }
}

function findEntry(section: ConfigSection, key: string): SchemaEntry | undefined {
  return CONFIG_SCHEMA.find((entry) => entry.section === section && entry.key === key);
}

type ApplyMode = "strict" | "lenient";

function sectionRecord(draft: ConfigShape, section: ConfigSection): Record<string, unknown> {
  const value: unknown = draft[section];
  if (!isRecord(value)) throw new Error(`internal: section ${section} is not a table`);
  return value;
}

function applySection(
  draft: ConfigShape,
  section: ConfigSection,
  patch: Record<string, unknown>,
  mode: ApplyMode,
  allowSeatExtra: boolean,
): void {
  const target = sectionRecord(draft, section);
  for (const [key, value] of Object.entries(patch)) {
    const entry = findEntry(section, key);
    if (entry === undefined) {
      if (section === "seat" && allowSeatExtra) {
        target[key] = structuredClone(value);
        continue;
      }
      if (mode === "strict") {
        throw new ConfigError(`unknown config key: ${section}.${key}`, {
          key: `${section}.${key}`,
        });
      }
      continue;
    }
    target[key] = validateValue(entry, value, "config key");
  }
}

function applyDecisionFiles(draft: ConfigShape): void {
  const names = Object.keys(DECISION_FILES) as DecisionFileName[];
  for (const name of names) {
    const spec = DECISION_FILES[name];
    if (spec.section === undefined) continue;
    const parsed = loadDecisionFile(name);
    if (parsed === undefined) continue;
    if (!isRecord(parsed)) {
      throw new ConfigError(
        `invalid decision file ${decisionFilePath(name)}: expected a JSON object`,
      );
    }
    const section = spec.section;
    const nested = parsed[section];
    const rawPatch: Record<string, unknown> = isRecord(nested) ? { ...nested } : { ...parsed };
    if (section === "seat") delete rawPatch["measured_on"];
    applySection(draft, section, rawPatch, "lenient", section === "seat");
  }
}

// Bun.TOML error positions (line/column) are unreliable across parses in one
// process (verified: a bad line 1 reports line 3 after an earlier parse), so
// locate the failing line by parsing prefixes ending at bracket-balanced
// line boundaries. The first failing boundary is the error line.
function tomlErrorLine(text: string): number {
  const lines = text.split("\n");
  const boundaries: number[] = [];
  let depth = 0;
  let triple: string | undefined;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    let i = 0;
    while (i < line.length) {
      if (triple !== undefined) {
        if (line.startsWith(triple, i)) {
          triple = undefined;
          i += 3;
        } else {
          i += 1;
        }
        continue;
      }
      const ch = line[i] ?? "";
      if (line.startsWith('"""', i)) {
        triple = '"""';
        i += 3;
      } else if (line.startsWith("'''", i)) {
        triple = "'''";
        i += 3;
      } else if (ch === '"') {
        i += 1;
        while (i < line.length && line[i] !== '"') i += line[i] === "\\" ? 2 : 1;
        i += 1;
      } else if (ch === "'") {
        i += 1;
        while (i < line.length && line[i] !== "'") i += 1;
        i += 1;
      } else if (ch === "#") {
        break;
      } else if (ch === "[" || ch === "{") {
        depth += 1;
        i += 1;
      } else if (ch === "]" || ch === "}") {
        depth -= 1;
        i += 1;
      } else {
        i += 1;
      }
    }
    if (depth <= 0 && triple === undefined) boundaries.push(index + 1);
  }
  for (const end of boundaries) {
    try {
      Bun.TOML.parse(lines.slice(0, end).join("\n"));
    } catch {
      return end;
    }
  }
  return Math.max(1, lines.length);
}

function applyTomlFile(draft: ConfigShape): void {
  const path = configFile();
  if (!existsSync(path)) return;
  const text = readFileSync(path, "utf8");
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(text);
  } catch (e) {
    const detail =
      e instanceof Error ? e.message.replace(/^TOML Parse error:\s*/, "") : String(e);
    const line = tomlErrorLine(text);
    throw new ConfigError(`invalid TOML in ${path} at line ${line}: ${detail}`, { line });
  }
  if (!isRecord(parsed)) {
    throw new ConfigError(`invalid TOML in ${path} at line 1: expected a TOML table`);
  }
  for (const [section, value] of Object.entries(parsed)) {
    if (!(SECTIONS as readonly string[]).includes(section)) {
      const firstKey = isRecord(value) ? Object.keys(value)[0] : undefined;
      const dotted = firstKey !== undefined ? `${section}.${firstKey}` : section;
      throw new ConfigError(`unknown config key: ${dotted}`, { key: dotted });
    }
    const typedSection = section as ConfigSection;
    if (!isRecord(value)) {
      throw new ConfigError(
        `invalid config key: ${typedSection}: expected a table`,
        { key: typedSection },
      );
    }
    applySection(draft, typedSection, value, "strict", false);
  }
}

function applyTunnelFile(draft: ConfigShape): void {
  const path = tunnelPath();
  if (!existsSync(path)) return;
  const parsed = readJsonFile(path, "tunnel file");
  if (!isRecord(parsed)) {
    throw new ConfigError(`invalid tunnel file ${path}: expected a JSON object`);
  }
  const candidates: unknown[] = [parsed["endpoint"], parsed["url"]];
  const chosen = candidates.find(
    (candidate): candidate is string =>
      typeof candidate === "string" && candidate.trim() !== "",
  );
  if (chosen === undefined) {
    throw new ConfigError(
      `invalid tunnel file ${path}: expected a non-empty string endpoint`,
      { key: "decider.endpoints" },
    );
  }
  const endpoint = chosen.trim();
  const deduped = [...new Set([...draft.decider.endpoints, endpoint])];
  draft.decider.endpoints = deduped;
}

function parseEnvArray(entry: SchemaEntry, raw: string, envName: string): string[] {
  const dotted = `${entry.section}.${entry.key}`;
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (e) {
      if (e instanceof Error) {
        throw new ConfigError(
          `invalid environment override ${envName} for ${dotted}: ${e.message}`,
          { key: dotted },
        );
      }
      throw e;
    }
    const validated = validateValue(entry, parsed, `environment override ${envName}`);
    return validated as string[];
  }
  if (trimmed === "") return [];
  return trimmed
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

function parseEnvValue(entry: SchemaEntry, raw: string, envName: string): unknown {
  const dotted = `${entry.section}.${entry.key}`;
  const label = `environment override ${envName}`;
  switch (entry.kind) {
    case "string":
      return raw;
    case "firstMessage":
      return validateValue(entry, raw.trim(), label);
    case "boolean": {
      const lowered = raw.trim().toLowerCase();
      if (lowered === "true" || lowered === "1") return true;
      if (lowered === "false" || lowered === "0") return false;
      return validateValue(entry, raw, label);
    }
    case "number":
    case "integer": {
      const trimmed = raw.trim();
      if (trimmed === "") return validateValue(entry, Number.NaN, label);
      return validateValue(entry, Number(trimmed), label);
    }
    case "stringArray":
      return parseEnvArray(entry, raw, envName);
  }
}

function applyEnvOverrides(draft: ConfigShape): void {
  for (const entry of CONFIG_SCHEMA) {
    const envName = envOverrideFor(entry.section, entry.key);
    const raw = process.env[envName];
    if (raw === undefined) continue;
    const target = sectionRecord(draft, entry.section);
    target[entry.key] = parseEnvValue(entry, raw, envName);
  }
}

export function loadConfig(): TandemConfig {
  const draft: ConfigShape = structuredClone(BUILTIN);
  applyDecisionFiles(draft);
  applyTomlFile(draft);
  applyTunnelFile(draft);
  applyEnvOverrides(draft);
  return draft;
}
