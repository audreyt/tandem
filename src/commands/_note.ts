import type { Command } from "../cli.ts";
import { EXIT } from "../core/exit.ts";
import { appendJournal, readJournal } from "../core/journal.ts";
import type { JournalRecord } from "../core/journal.ts";
import { readLatch } from "../core/latch.ts";

// `tandem _note handed <stable_id> on|off`: the Hyprland module runs this
// when the owner gives a window or takes it back. It journals the change so
// `tandem wait --event handed` can see it. It grants nothing: the tag the
// module put on the window is the grant, and this never touches the
// compositor.

export const name = "_note" as const;
export const summary = "Journal a change the Hyprland module made (internal)" as const;

const USAGE = "usage: tandem _note handed <stable_id> on|off [--json]";

export const HANDED_KIND = "window.handed";

export interface HandedNote {
  readonly stable_id: string;
  readonly handed: boolean;
}

const STABLE_ID = /^[0-9A-Za-z]+$/;

/** The note a `window.handed` journal record carries, or null for any other record. */
export function handedNote(record: unknown): HandedNote | null {
  if (typeof record !== "object" || record === null) return null;
  const { kind, target } = record as Record<string, unknown>;
  if (kind !== HANDED_KIND || typeof target !== "object" || target === null) return null;
  const { stable_id, handed } = target as Record<string, unknown>;
  return typeof stable_id === "string" && typeof handed === "boolean" ? { stable_id, handed } : null;
}

/** Every moment the journal records the window being handed over. */
export function handedAtMs(stableId: string): number[] {
  return readJournal().flatMap((record) => {
    const note = handedNote(record);
    return note !== null && note.stable_id === stableId && note.handed ? [Date.parse(record.t_wall)] : [];
  });
}

export function noteHanded(note: HandedNote): JournalRecord {
  return appendJournal({
    kind: HANDED_KIND,
    ctl_epoch: readLatch().epoch,
    target: { stable_id: note.stable_id, handed: note.handed },
  });
}

function parseArgs(argv: readonly string[]): HandedNote | string {
  const [what, stableId, state, ...rest] = argv.filter((arg) => arg !== "--json");
  if (what !== "handed") return what === undefined ? "missing note" : `unknown note: ${what}`;
  if (stableId === undefined || !STABLE_ID.test(stableId)) return "the stable id must be letters and digits";
  if (state !== "on" && state !== "off") return "the state must be on or off";
  if (rest.length > 0) return `unknown argument: ${rest[0]}`;
  return { stable_id: stableId, handed: state === "on" };
}

export function run(argv: readonly string[]): number {
  const json = argv.includes("--json");
  const note = parseArgs(argv);
  if (typeof note === "string") {
    console.error(`${note}\n${USAGE}`);
    if (json) console.log(JSON.stringify({ ok: false, error: note, code: EXIT.USAGE }));
    return EXIT.USAGE;
  }
  noteHanded(note);
  if (json) console.log(JSON.stringify({ ok: true, kind: HANDED_KIND, ...note }));
  return EXIT.OK;
}

export const command: Command = { name, summary, run };
