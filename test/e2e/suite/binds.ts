// E8's judgement of the owner's binds, as pure functions of what Hyprland
// reports and the chords Tandem installed. Tandem's own binds carry the
// description prefix "Tandem:" (hypr/tandem_core.lua). A chord of hers that
// no longer answers, with nothing of Tandem's on it, is her own change and
// inconclusive; a Tandem bind on one of her chords is a failure.

export interface Bind {
  readonly modmask: number;
  readonly key: string;
  readonly description: string;
}

/** `modmask` null: a modifier key bound alone, whatever modifier bit it reports. */
export interface OwnerChord {
  readonly label: string;
  readonly key: string;
  readonly modmask: number | null;
}

const MODIFIER_BITS: Readonly<Record<string, number>> = { SHIFT: 1, CTRL: 4, CONTROL: 4, ALT: 8, SUPER: 64 };
const TANDEM_PREFIX = "Tandem:";

export const OWNER_CHORDS: readonly OwnerChord[] = [
  { label: "Alt_R", key: "Alt_R", modmask: null },
  { label: "F9", key: "F9", modmask: 0 },
  { label: "ALT + SPACE", key: "SPACE", modmask: 8 },
  { label: "SUPER + CTRL + X", key: "X", modmask: 68 },
  { label: "SUPER + D", key: "D", modmask: 64 },
  { label: "SUPER + grave", key: "grave", modmask: 64 },
  { label: "SUPER + SHIFT + grave", key: "grave", modmask: 65 },
  { label: "Super_R", key: "Super_R", modmask: null },
];

export type Level = "fail" | "inconclusive";

export interface Finding {
  readonly level: Level;
  readonly what: string;
}

export interface ChordRow {
  readonly label: string;
  readonly descriptions: readonly string[];
}

/** `SUPER + CTRL + grave` as Hyprland reports it: modifier bits and a key. */
export function parseChord(chord: string): { readonly modmask: number; readonly key: string } {
  const parts = chord.split("+").map((part) => part.trim());
  const key = parts.pop() ?? "";
  return { key, modmask: parts.reduce((mask, part) => mask | (MODIFIER_BITS[part.toUpperCase()] ?? 0), 0) };
}

function sameKey(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function on(chord: OwnerChord, bind: Pick<Bind, "modmask" | "key">): boolean {
  return sameKey(chord.key, bind.key) && (chord.modmask === null || chord.modmask === bind.modmask);
}

export function classifyOwnerBinds(binds: readonly Bind[], tandemChords: readonly string[]): { readonly rows: ChordRow[]; readonly findings: Finding[] } {
  const installed = tandemChords.map(parseChord);
  const rows: ChordRow[] = [];
  const findings: Finding[] = [];
  for (const chord of OWNER_CHORDS) {
    const bound = binds.filter((bind) => on(chord, bind));
    const tandem = bound.filter((bind) => bind.description.startsWith(TANDEM_PREFIX));
    rows.push({ label: chord.label, descriptions: bound.map((bind) => bind.description) });
    if (tandem.length > 0 || installed.some((mine) => on(chord, mine))) {
      findings.push({ level: "fail", what: `Tandem holds the owner's chord ${chord.label}` });
    } else if (bound.length === 0) {
      findings.push({ level: "inconclusive", what: `${chord.label} is no longer registered, and nothing of Tandem's is on it` });
    }
  }
  return { rows, findings };
}

export function judge(findings: readonly Finding[]): Level | "pass" {
  if (findings.some((finding) => finding.level === "fail")) return "fail";
  return findings.length > 0 ? "inconclusive" : "pass";
}

export function parseBinds(reply: unknown): Bind[] {
  if (!Array.isArray(reply)) return [];
  return reply.flatMap((entry: unknown) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return [];
    const record: Record<string, unknown> = { ...entry };
    const { modmask, key, description } = record;
    return typeof modmask === "number" && typeof key === "string" ? [{ modmask, key, description: typeof description === "string" ? description : "" }] : [];
  });
}
