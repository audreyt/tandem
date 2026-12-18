// allow: SIZE_OK — plan todo 8 names this single spike file as the only deliverable code file
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EXIT } from "../src/core/exit.ts";

type Mode = "hold" | "press";
type Candidate = { readonly chord: string; readonly mode: Mode };
type Choice = { readonly chord: string; readonly mode: Mode };
type MeasuredOn = {
  readonly hyprland: string | null;
  readonly omarchy: string | null;
  readonly sway: string | null;
  readonly rex: string | null;
  readonly date: string;
};
type Decision = {
  readonly measured_on: MeasuredOn;
  readonly talk: Choice | null;
  readonly stop: Choice | null;
  readonly resume: Choice | null;
  readonly approve: Choice | null;
  readonly deny: Choice | null;
  readonly give: Choice | null;
  readonly take: Choice | null;
};
type CmdResult = {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly status: number | null;
};
type TakenSource = {
  readonly total: number;
  readonly distinct: number;
  readonly chords: ReadonlySet<string>;
  readonly skipped: number;
  readonly note: string;
};
type CandidateRow = {
  readonly action: string;
  readonly index: number;
  readonly chord: string;
  readonly mode: Mode;
  readonly canonical: string;
  readonly status: string;
};

const ACTIONS = ["talk", "stop", "resume", "approve", "deny", "give", "take"] as const;
type ActionName = (typeof ACTIONS)[number];

const CANDIDATES: Record<ActionName, readonly Candidate[]> = {
  talk: [
    { chord: "F8", mode: "hold" },
    { chord: "CTRL + F9", mode: "hold" },
    { chord: "SUPER + CTRL + ALT + SPACE", mode: "press" },
  ],
  stop: [
    { chord: "SUPER + CTRL + Escape", mode: "press" },
    { chord: "SUPER + CTRL + SHIFT + Escape", mode: "press" },
  ],
  resume: [{ chord: "SUPER + CTRL + ALT + Escape", mode: "press" }],
  approve: [
    { chord: "SUPER + CTRL + Y", mode: "press" },
    { chord: "SUPER + CTRL + ALT + Return", mode: "press" },
  ],
  deny: [
    { chord: "SUPER + CTRL + ALT + BackSpace", mode: "press" },
    { chord: "SUPER + CTRL + backslash", mode: "press" },
  ],
  give: [
    { chord: "SUPER + CTRL + grave", mode: "press" },
    { chord: "SUPER + CTRL + ALT + grave", mode: "press" },
  ],
  take: [{ chord: "SUPER + CTRL + SHIFT + grave", mode: "press" }],
};

const MOD_BITS = { SHIFT: 1, CTRL: 4, ALT: 8, SUPER: 64 } as const;
const KNOWN_MASK = MOD_BITS.SUPER | MOD_BITS.ALT | MOD_BITS.CTRL | MOD_BITS.SHIFT;
const FORBIDDEN_CHORDS = [
  "Super_R",
  "SUPER + Escape",
  "SUPER + ALT + Escape",
  "SUPER + CTRL + Return",
  "SUPER + CTRL + BackSpace",
] as const;

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function normalizeModifierToken(token: string): string {
  const t = token.trim().toLowerCase();
  switch (t) {
    case "super":
    case "cmd":
    case "meta":
    case "win":
    case "command":
      return "SUPER";
    case "ctrl":
    case "control":
      return "CTRL";
    case "alt":
    case "option":
      return "ALT";
    case "shift":
      return "SHIFT";
    default:
      return t.toUpperCase();
  }
}

function normalizeKey(raw: string): string {
  const k = raw.trim().toLowerCase();
  switch (k) {
    case "esc":
      return "escape";
    case "enter":
      return "return";
    case "spacebar":
      return "space";
    case "`":
      return "grave";
    case "\\":
      return "backslash";
    case "rsuper":
    case "rightsuper":
    case "right_super":
    case "super-r":
      return "super_r";
    case "lsuper":
    case "leftsuper":
    case "left_super":
    case "super-l":
      return "super_l";
    case "rightalt":
    case "right_alt":
      return "alt_r";
    case "leftalt":
    case "left_alt":
      return "alt_l";
    default:
      return k;
  }
}

function canonical(mods: readonly string[], keyRaw: string): string {
  const normalized = [...new Set(mods.map(normalizeModifierToken))].sort();
  const key = normalizeKey(keyRaw);
  return normalized.length > 0 ? `${normalized.join("+")}+${key}` : key;
}

function parseChordString(chord: string): string | null {
  const tokens = chord
    .split("+")
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return null;
  const keyToken = tokens[tokens.length - 1];
  if (keyToken === undefined) return null;
  return canonical(tokens.slice(0, -1), keyToken);
}

function canonicalFromModmask(modmask: number, keyRaw: string): string {
  const mods: string[] = [];
  if ((modmask & MOD_BITS.SUPER) !== 0) mods.push("SUPER");
  if ((modmask & MOD_BITS.ALT) !== 0) mods.push("ALT");
  if ((modmask & MOD_BITS.CTRL) !== 0) mods.push("CTRL");
  if ((modmask & MOD_BITS.SHIFT) !== 0) mods.push("SHIFT");
  for (let bit = 0; bit < 31; bit += 1) {
    const flag = 1 << bit;
    if ((modmask & flag) !== 0 && (KNOWN_MASK & flag) === 0) mods.push(`BIT${bit}`);
  }
  return canonical(mods, keyRaw);
}

function runArgv(argv: readonly string[]): CmdResult {
  const bin = argv[0];
  if (bin === undefined) {
    return { ok: false, stdout: "", stderr: "empty argv", status: null };
  }
  const res = spawnSync(bin, [...argv.slice(1)], {
    encoding: "utf8",
    timeout: 10000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const stdoutText = toText(res.stdout);
  const stderrText = toText(res.stderr);
  const errText = res.error instanceof Error ? res.error.message : "";
  return {
    ok: res.error === undefined && res.status === 0,
    stdout: stdoutText,
    stderr: stderrText.trim() !== "" ? stderrText : errText,
    status: res.status,
  };
}

function toText(value: unknown): string {
  if (typeof value === "string") return value;
  return "";
}

function recordGet(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  const got: unknown = Reflect.get(value, key);
  return got;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string") out.push(item);
  }
  return out;
}

function firstNonEmptyLine(text: string): string {
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed !== "") return trimmed;
  }
  return "";
}

function matchGroup(text: string, pattern: RegExp): string | null {
  const found = pattern.exec(text)?.[1];
  return found !== undefined && found !== "" ? found : null;
}

function rexVersionFromJson(text: string): string | null {
  try {
    const parsed: unknown = JSON.parse(text);
    const version = recordGet(parsed, "rex_version");
    return typeof version === "string" && version !== "" ? version : null;
  } catch (e) {
    if (e instanceof SyntaxError) return null;
    throw e;
  }
}

function versionOrNull(
  argv: readonly string[],
  extract: (text: string) => string | null,
): string | null {
  const res = runArgv(argv);
  if (!res.ok) return null;
  return extract(res.stdout);
}

function measureVersions(hyprPrefix: readonly string[]): MeasuredOn {
  return {
    hyprland: versionOrNull(["hyprctl", ...hyprPrefix, "version"], (text) =>
      matchGroup(text, /Hyprland\s+(\S+)/),
    ),
    omarchy: versionOrNull(["omarchy", "version"], (text) => {
      const line = firstNonEmptyLine(text);
      return line !== "" ? line : null;
    }),
    sway: versionOrNull(["sway", "--version"], (text) =>
      matchGroup(text, /sway\s+version\s+(\S+)/i),
    ),
    rex: versionOrNull(["rex", "whoami", "--json"], rexVersionFromJson),
    date: new Date().toISOString().slice(0, 10),
  };
}

function parseHyprBinds(text: string, note: string): TakenSource {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    if (e instanceof SyntaxError) {
      throw new Error(`hypr binds source is not valid JSON: ${e.message}`);
    }
    throw e;
  }
  if (!Array.isArray(parsed)) {
    throw new Error("hypr binds source is not a JSON array");
  }
  const chords = new Set<string>();
  let skipped = 0;
  for (const entry of parsed) {
    const modmask = recordGet(entry, "modmask");
    const key = recordGet(entry, "key");
    if (typeof modmask !== "number" || typeof key !== "string" || key.trim() === "") {
      skipped += 1;
      continue;
    }
    chords.add(canonicalFromModmask(modmask, key));
  }
  return { total: parsed.length, distinct: chords.size, chords, skipped, note };
}

function loadHyprBinds(hyprPrefix: readonly string[]): TakenSource {
  const override = process.env["TANDEM_SPIKE_BINDS_JSON"];
  if (override !== undefined && override !== "") {
    const text = readFileSync(resolve(repoRoot, override), "utf8");
    return parseHyprBinds(text, `file ${override} (TANDEM_SPIKE_BINDS_JSON)`);
  }
  const res = runArgv(["hyprctl", ...hyprPrefix, "-j", "binds"]);
  if (!res.ok) {
    throw new Error(
      `hyprctl binds failed (status ${String(res.status)}): ${res.stderr.trim()}`,
    );
  }
  const argvText = ["hyprctl", ...hyprPrefix, "-j", "binds"].join(" ");
  return parseHyprBinds(res.stdout, `live \`${argvText}\``);
}

function pushChord(out: string[], value: string): void {
  if (value.trim() !== "") out.push(value);
}

function collectSwChords(parsed: unknown, out: string[]): void {
  if (Array.isArray(parsed)) {
    for (const item of stringArray(parsed)) pushChord(out, item);
    return;
  }
  if (!isRecord(parsed)) return;
  const shortcuts = recordGet(parsed, "shortcuts");
  if (isRecord(shortcuts)) {
    const values: readonly unknown[] = Object.values(shortcuts);
    for (const value of values) {
      if (typeof value === "string") pushChord(out, value);
    }
  }
  const system = recordGet(parsed, "system");
  if (isRecord(system)) {
    const values: readonly unknown[] = Object.values(system);
    for (const value of values) {
      if (typeof value === "string") pushChord(out, value);
      for (const item of stringArray(value)) pushChord(out, item);
    }
  }
  const taken = recordGet(parsed, "taken");
  if (isRecord(taken)) {
    for (const key of Object.keys(taken)) pushChord(out, key);
  }
}

function parseSwText(text: string, note: string): TakenSource {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    if (e instanceof SyntaxError) {
      throw new Error(`superwhisper shortcuts source is not valid JSON: ${e.message}`);
    }
    throw e;
  }
  if (!Array.isArray(parsed) && !isRecord(parsed)) {
    throw new Error("superwhisper shortcuts source has unexpected root shape");
  }
  if (isRecord(parsed)) {
    const knownKeys = ["shortcuts", "system", "taken"] as const;
    const hasKnownKey = knownKeys.some((key) => key in parsed);
    if (!hasKnownKey) {
      throw new Error("superwhisper shortcuts source has unexpected root shape");
    }
    for (const key of knownKeys) {
      if (key in parsed && !isRecord(recordGet(parsed, key))) {
        throw new Error("superwhisper shortcuts source has unexpected root shape");
      }
    }
  }
  const rawChords: string[] = [];
  collectSwChords(parsed, rawChords);
  const parseNote = `${note}; JSON`;
  const chords = new Set<string>();
  let skipped = 0;
  for (const raw of rawChords) {
    const canon = parseChordString(raw);
    if (canon === null) skipped += 1;
    else chords.add(canon);
  }
  return {
    total: rawChords.length,
    distinct: chords.size,
    chords,
    skipped,
    note: parseNote,
  };
}

function loadSuperwhisper(): TakenSource {
  const override = process.env["TANDEM_SPIKE_SW_SHORTCUTS"];
  if (override !== undefined && override !== "") {
    let text: string;
    try {
      text = readFileSync(resolve(repoRoot, override), "utf8");
    } catch (e) {
      if (e instanceof Error) {
        throw new Error(`TANDEM_SPIKE_SW_SHORTCUTS unreadable: ${e.message}`);
      }
      throw e;
    }
    return parseSwText(text, `file ${override} (TANDEM_SPIKE_SW_SHORTCUTS)`);
  }
  const res = runArgv(["superwhisper", "shortcuts", "show"]);
  if (!res.ok) {
    throw new Error(
      `superwhisper shortcuts show failed (status ${String(res.status)}): ${res.stderr.trim()}`,
    );
  }
  return parseSwText(res.stdout, "live `superwhisper shortcuts show`");
}

function showVersion(value: string | null): string {
  return value ?? "unknown";
}

function main(): void {
  const isFault = Object.keys(process.env).some((k) => k.startsWith("TANDEM_SPIKE_"));
  const signature = process.env["HYPRLAND_INSTANCE_SIGNATURE"];
  const hyprPrefix: readonly string[] =
    signature !== undefined && signature !== "" ? [] : ["-i", "0"];
  const hypr = loadHyprBinds(hyprPrefix);
  const sw = loadSuperwhisper();

  const forbidden = new Set<string>();
  for (const chord of FORBIDDEN_CHORDS) {
    const canon = parseChordString(chord);
    if (canon !== null) forbidden.add(canon);
  }
  forbidden.add(canonical([], "Super_R"));
  forbidden.add(canonical(["SUPER"], "Super_R"));

  const rows: CandidateRow[] = [];
  const choices = new Map<ActionName, Choice>();
  const chosenBy = new Map<string, ActionName>();
  for (const action of ACTIONS) {
    const candidates = CANDIDATES[action];
    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i];
      if (candidate === undefined) continue;
      const canon = parseChordString(candidate.chord) ?? candidate.chord.toLowerCase();
      const sources: string[] = [];
      if (forbidden.has(canon)) sources.push("forbidden");
      if (hypr.chords.has(canon)) sources.push("hyprctl");
      if (sw.chords.has(canon)) sources.push("superwhisper");
      const prior = chosenBy.get(canon);
      if (prior !== undefined && prior !== action) {
        sources.push(`already chosen for ${prior}`);
      }
      const status = sources.length > 0 ? `taken (${sources.join(" + ")})` : "free";
      rows.push({
        action,
        index: i + 1,
        chord: candidate.chord,
        mode: candidate.mode,
        canonical: canon,
        status,
      });
      if (status === "free" && !choices.has(action)) {
        choices.set(action, { chord: candidate.chord, mode: candidate.mode });
        chosenBy.set(canon, action);
      }
    }
  }

  const measured = measureVersions(hyprPrefix);
  const decision: Decision = {
    measured_on: measured,
    talk: choices.get("talk") ?? null,
    stop: choices.get("stop") ?? null,
    resume: choices.get("resume") ?? null,
    approve: choices.get("approve") ?? null,
    deny: choices.get("deny") ?? null,
    give: choices.get("give") ?? null,
    take: choices.get("take") ?? null,
  };
  const verdict = ACTIONS.every((a) => choices.has(a)) ? "PASS" : "BLOCKED";

  const lines: string[] = [
    "# Binds spike audit",
    "",
    "## Sources checked",
    "",
    `- Hyprland binds: ${hypr.note} - ${hypr.total} entries, ${hypr.distinct} distinct chords, ${hypr.skipped} skipped.`,
    `- Superwhisper shortcuts: ${sw.note} - ${sw.total} chord strings, ${sw.distinct} distinct chords, ${sw.skipped} skipped.`,
    `- Forbidden chords (never chosen): ${FORBIDDEN_CHORDS.join(", ")} (Super_R also in its SUPER-modmask form).`,
    "- No bind was registered in Hyprland or Superwhisper; both sources were read-only.",
    isFault
      ? "- Fault injection detected (a TANDEM_SPIKE_* variable is set): outputs written only under spikes/tmp/fault/."
      : "- Live run: decision written to config/defaults/binds.json.",
    "",
    `Measured on: hyprland=${showVersion(measured.hyprland)}, omarchy=${showVersion(measured.omarchy)}, sway=${showVersion(measured.sway)}, rex=${showVersion(measured.rex)}, date=${measured.date}`,
    "",
    "## Candidates",
    "",
    "| Action | # | Chord | Mode | Canonical | Status |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows.map(
      (r) => `| ${r.action} | ${r.index} | ${r.chord} | ${r.mode} | ${r.canonical} | ${r.status} |`,
    ),
    "",
    "## Chosen",
    "",
    "| Action | Chord | Mode |",
    "| --- | --- | --- |",
    ...ACTIONS.map((a) => {
      const choice = choices.get(a);
      return choice === undefined
        ? `| ${a} | null (no free candidate) | |`
        : `| ${a} | ${choice.chord} | ${choice.mode} |`;
    }),
    "",
    `VERDICT: ${verdict}`,
  ];

  const jsonPath = isFault
    ? join(repoRoot, "spikes", "tmp", "fault", "binds.json")
    : join(repoRoot, "config", "defaults", "binds.json");
  const mdPath = isFault
    ? join(repoRoot, "spikes", "tmp", "fault", "binds.md")
    : join(repoRoot, "spikes", "results", "binds.md");
  mkdirSync(dirname(jsonPath), { recursive: true });
  mkdirSync(dirname(mdPath), { recursive: true });
  writeFileSync(jsonPath, `${JSON.stringify(decision, null, 2)}\n`, "utf8");
  writeFileSync(mdPath, `${lines.join("\n")}\n`, "utf8");
  console.log(`binds spike: VERDICT: ${verdict}`);
  process.exitCode = verdict === "PASS" ? EXIT.OK : EXIT.BLOCKED;
}

try {
  main();
} catch (e) {
  if (e instanceof Error) {
    console.error(`binds spike failed: ${e.message}`);
  } else {
    console.error(`binds spike failed: ${String(e)}`);
  }
  process.exitCode = EXIT.FAILURE;
}
