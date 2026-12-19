import { readFileSync } from "node:fs";
import { ConfigError, isDeniedClass } from "../core/config.ts";
import type { TandemConfig } from "../core/config.ts";
import { expandHome } from "../core/drawer.ts";
import type { HyprWindow } from "../hypr/windows.ts";
import { RexError, readHandoffRecord, rexJson } from "./handoff.ts";
import type { Mechanics, Rex } from "./handoff.ts";

// The context card: what the owner was looking at when her utterance ended.
//
// The pinned window's title goes in, because she is addressing that window,
// unless its class is a deny class. The Rex part comes only from the Rex
// client whose pid is that window's, and names what that client has on
// show, read once through the direct method the hand-off spike recorded. A
// Rexy client stays attached to every session it showed before, and each
// Rexy window keeps its own tab, so neither the client's session list nor
// the server's active window says what is on show. Nothing here reads the
// clipboard, another window's title or any capture but the one block's.

export const REDACTED = "redacted";

export interface ActiveWindow {
  readonly class: string;
  readonly title: string;
  readonly stable_id: string;
  readonly handed: boolean;
}

export interface RexView {
  /** The focused block of the tab on show. */
  readonly block_id: string;
  /** Its last `context.rex_tail_lines` lines; absent when it is the hand-off block. */
  readonly tail?: string;
}

export interface Card {
  readonly active_window: ActiveWindow | null;
  readonly rex: RexView | null;
  readonly time: string;
}

/** What `say --dry-run --json` shows of a card: never its title or pane text. */
export interface ContextShape {
  readonly class: string | null;
  readonly stable_id: string | null;
  readonly title_len: number;
  readonly rex_block_id: string | null;
  readonly rex_tail_lines: number;
}

export function lineCount(text: string): number {
  return text === "" ? 0 : text.split("\n").length;
}

export function shapeOf(card: Card): ContextShape {
  const window = card.active_window;
  return {
    class: window?.class ?? null,
    stable_id: window?.stable_id ?? null,
    title_len: window === null ? 0 : [...window.title].length,
    rex_block_id: card.rex?.block_id ?? null,
    rex_tail_lines: lineCount(card.rex?.tail ?? ""),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function parseCard(value: unknown): Card | null {
  if (!isRecord(value) || typeof value["time"] !== "string") return null;
  const window = value["active_window"];
  const rex = value["rex"];
  let active: ActiveWindow | null = null;
  if (window !== null) {
    const fields = record(window);
    const [cls, title, id, handed] = [fields["class"], fields["title"], fields["stable_id"], fields["handed"]];
    if (typeof cls !== "string" || typeof title !== "string" || typeof id !== "string" || typeof handed !== "boolean") return null;
    active = { class: cls, title, stable_id: id, handed };
  }
  let view: RexView | null = null;
  if (rex !== null) {
    const fields = record(rex);
    const block = fields["block_id"];
    const tail = fields["tail"];
    if (typeof block !== "string" || (tail !== undefined && typeof tail !== "string")) return null;
    view = tail === undefined ? { block_id: block } : { block_id: block, tail };
  }
  return { active_window: active, rex: view, time: value["time"] };
}

/** The card a file holds: with `context.file` set, that file is the whole
 * card and the desktop is not read. */
export function cardFromFile(path: string): Card {
  const file = expandHome(path);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    if (!(e instanceof Error)) throw e;
    throw new ConfigError(`context.file ${file} is not a readable JSON file: ${e.message}`, { key: "context.file" });
  }
  const card = parseCard(parsed);
  if (card === null) {
    throw new ConfigError(`context.file ${file} is not a context card {active_window, rex, time}`, { key: "context.file" });
  }
  return card;
}

/** The window the utterance is about, with its standing. */
export interface PinnedWindow {
  readonly window: HyprWindow;
  readonly handed: boolean;
}

export interface SnapshotDeps {
  readonly rex: Rex;
  readonly config: Pick<TandemConfig, "context" | "privacy">;
  /** Null when the hand-off spike has not run: the Rex part is then left out. */
  readonly mechanics: Pick<Mechanics, "client_pid_field" | "shown_method"> | null;
  readonly now?: () => Date;
}

const DIRECT_METHOD = /^api:client\.perform:([A-Za-z0-9_.-]+)$/;

function fieldAt(value: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((at, key) => record(at)[key], value);
}

/** The one Rex client whose recorded pid field is `pid`, or null for none or several. */
async function clientOf(rex: Rex, pid: number, field: string): Promise<string | null> {
  const clients = record(await rexJson(rex, ["client", "ls", "--json"]))["clients"];
  if (!Array.isArray(clients)) throw new RexError("bad_reply", "rex client ls did not list clients");
  const mine = clients.filter((client: unknown) => fieldAt(client, field) === pid);
  const only: unknown = mine.length === 1 ? mine[0] : undefined;
  return str(record(only)["client_id"]);
}

/** One read of what the client has on show, through the direct method. */
async function shownBy(rex: Rex, client: string, method: string): Promise<{ readonly session: string; readonly tab: string } | null> {
  const action = DIRECT_METHOD.exec(method)?.[1];
  if (action === undefined) return null;
  const reply = await rexJson(rex, ["api", "call", "client.perform", JSON.stringify({ client_id: client, action })]);
  const shown = record(record(reply)["result"]);
  const session = str(shown["session_id"]);
  const tab = str(shown["tab_id"]);
  return session === null || tab === null ? null : { session, tab };
}

async function rexPart(window: HyprWindow, deps: SnapshotDeps): Promise<RexView | null> {
  const { rex, mechanics } = deps;
  if (mechanics === null) return null;
  const client = await clientOf(rex, window.pid, mechanics.client_pid_field);
  if (client === null) return null;
  const shown = await shownBy(rex, client, mechanics.shown_method);
  if (shown === null) return null;
  const windows = record(await rexJson(rex, ["window", "ls", "-s", shown.session, "--json"]))["windows"];
  const tab = Array.isArray(windows) ? windows.find((entry: unknown) => record(entry)["window_id"] === shown.tab) : undefined;
  const block = str(record(tab)["focused_block_id"]);
  if (block === null) return null;
  if (readHandoffRecord()?.block_id === block) return { block_id: block };
  const lines = deps.config.context.rex_tail_lines;
  const shot = await rex.call(["capture", "-b", block, "--trim"]);
  if (shot.status !== 0) return null;
  const screen = shot.stdout.replace(/\n+$/, "").split("\n");
  return { block_id: block, tail: lines === 0 ? "" : screen.slice(-lines).join("\n") };
}

/** The card for the pinned window, taken now and held in memory, so a later
 * change of view or window cannot alter it. A Rex failure leaves the Rex
 * part out; the window part needs nothing but the compositor's reply. */
export async function snapshot(pinned: PinnedWindow | null, deps: SnapshotDeps): Promise<Card> {
  const time = (deps.now ?? (() => new Date()))().toISOString();
  if (pinned === null) return { active_window: null, rex: null, time };
  const { window, handed } = pinned;
  const denied = [window.class, window.initial_class].some((name) => isDeniedClass(name, deps.config.privacy.deny_classes));
  if (denied) return { active_window: { class: REDACTED, title: REDACTED, stable_id: window.stable_id, handed }, rex: null, time };
  let rex: RexView | null = null;
  try {
    rex = await rexPart(window, deps);
  } catch (e) {
    if (!(e instanceof RexError)) throw e;
    process.stderr.write(`say: the context card has no Rex part: ${e.code}\n`);
  }
  return { active_window: { class: window.class, title: window.title, stable_id: window.stable_id, handed }, rex, time };
}
