import type { Command } from "../cli.ts";
import { ConfigError, isDeniedClass, loadConfig } from "../core/config.ts";
import { EXIT } from "../core/exit.ts";
import { isHandedOver, ownerEntry, readOwned } from "../core/ownership.ts";
import type { OwnedEntry } from "../core/ownership.ts";
import { startTicks } from "../core/state.ts";
import type { World } from "../core/target.ts";
import { loadHyprDecision } from "../hypr/decision.ts";
import type { HyprDecision } from "../hypr/decision.ts";
import { HyprError, queryJson, resolveInstance } from "../hypr/ipc.ts";
import type { IpcOptions } from "../hypr/ipc.ts";
import { listWindows } from "../hypr/windows.ts";
import type { HyprWindow } from "../hypr/windows.ts";

export const name = "windows" as const;
export const summary = "List windows; titles only for owned or handed-over ones" as const;

const USAGE = "usage: tandem windows [--owned|--handed|--all] [--json]";

export const REDACTED = "redacted";

/** What Tandem tells about one window. `title` is present only for a window
 * Tandem owns or the owner handed over, or when `privacy.expose_titles` is
 * set; a window of a denied class shows the class `redacted` and never a
 * title. */
export interface WindowView {
  readonly stable_id: string;
  readonly class: string;
  readonly workspace: string;
  readonly owned: boolean;
  readonly handed: boolean;
  readonly title?: string;
}

export interface WindowRow extends WindowView {
  readonly focused: boolean;
}

/** Everything but the window that decides how a window is shown. */
export interface Viewer {
  readonly instance: string;
  readonly decision: HyprDecision;
  readonly owned: readonly OwnedEntry[];
  readonly exposeTitles: boolean;
  readonly denyClasses: readonly string[];
}

export function loadViewer(options: IpcOptions = {}): Viewer {
  const { privacy } = loadConfig();
  return {
    instance: (options.instance ?? resolveInstance()).signature,
    decision: loadHyprDecision(),
    owned: readOwned(),
    exposeTitles: privacy.expose_titles,
    denyClasses: privacy.deny_classes,
  };
}

export function isDeniedWindow(window: HyprWindow, viewer: Viewer): boolean {
  return isDeniedClass(window.class, viewer.denyClasses) || isDeniedClass(window.initial_class, viewer.denyClasses);
}

export function viewWindow(window: HyprWindow, viewer: Viewer): WindowView {
  const world: World = { instance: viewer.instance, windows: [window], startTicks };
  const owned = ownerEntry(window, world, viewer.owned) !== null;
  const handed = isHandedOver(window, viewer.decision);
  const base = { stable_id: window.stable_id, workspace: window.workspace, owned, handed };
  if (isDeniedWindow(window, viewer)) return { ...base, class: REDACTED };
  if (owned || handed || viewer.exposeTitles) return { ...base, class: window.class, title: window.title };
  return { ...base, class: window.class };
}

export const SCOPES = ["default", "owned", "handed", "all"] as const;
/** `default` is the windows Tandem may act on: owned or handed over. */
export type Scope = (typeof SCOPES)[number];

function inScope(view: WindowView, scope: Scope): boolean {
  switch (scope) {
    case "all":
      return true;
    case "owned":
      return view.owned;
    case "handed":
      return view.handed;
    case "default":
      return view.owned || view.handed;
  }
}

/** A compositor address as the event stream writes it: no `0x`. */
export function bareAddress(address: string): string {
  return address.startsWith("0x") ? address.slice(2) : address;
}

function focusedAddress(active: unknown): string | null {
  if (typeof active !== "object" || active === null) return null;
  const address = (active as Record<string, unknown>)["address"];
  return typeof address === "string" && address !== "" ? bareAddress(address) : null;
}

/** One reading of the compositor: the window list and the active window. */
export async function windowRows(scope: Scope, options: IpcOptions = {}): Promise<WindowRow[]> {
  const instance = options.instance ?? resolveInstance();
  const viewer = loadViewer({ ...options, instance });
  const [windows, active] = await Promise.all([
    listWindows({ ...options, instance }),
    queryJson("activewindow", { ...options, instance }),
  ]);
  const focused = focusedAddress(active);
  const rows: WindowRow[] = [];
  for (const window of windows) {
    const view = viewWindow(window, viewer);
    if (!inScope(view, scope)) continue;
    const { title, ...rest } = view;
    const row = { ...rest, focused: bareAddress(window.address) === focused };
    rows.push(title === undefined ? row : { ...row, title });
  }
  return rows;
}

class UsageError extends Error {}

function parseArgs(argv: readonly string[]): { readonly scope: Scope; readonly json: boolean } {
  let scope: Scope = "default";
  let json = false;
  for (const arg of argv) {
    if (arg === "--json") {
      json = true;
      continue;
    }
    const named = SCOPES.find((candidate) => candidate !== "default" && `--${candidate}` === arg);
    if (named === undefined) throw new UsageError(`unknown argument: ${arg}`);
    if (scope !== "default" && scope !== named) throw new UsageError(`--${scope} and --${named} exclude each other`);
    scope = named;
  }
  return { scope, json };
}

// A title is untrusted text: it is printed as one JSON string, so it cannot
// add a line or a control sequence to the listing.
function line(row: WindowRow): string {
  const marks = [row.focused ? "focused" : "", row.owned ? "owned" : "", row.handed ? "handed" : ""].filter(
    (mark) => mark !== "",
  );
  const parts = [row.stable_id, row.class, row.workspace, marks.length === 0 ? "-" : marks.join(",")];
  if (row.title !== undefined) parts.push(JSON.stringify(row.title));
  return parts.join("  ");
}

function fail(message: string, code: number, json: boolean, usage: boolean, reason: string): number {
  console.error(usage ? `${message}\n${USAGE}` : message);
  if (json) console.log(JSON.stringify({ ok: false, error: message, code, reason }));
  return code;
}

export async function run(argv: readonly string[]): Promise<number> {
  const json = argv.includes("--json");
  try {
    const options = parseArgs(argv);
    const rows = await windowRows(options.scope);
    if (options.json) console.log(JSON.stringify(rows));
    else if (rows.length > 0) console.log(rows.map(line).join("\n"));
    return EXIT.OK;
  } catch (e) {
    if (e instanceof UsageError) return fail(e.message, EXIT.USAGE, json, true, "usage");
    if (e instanceof ConfigError) return fail(e.message, e.code, json, false, "config_error");
    if (e instanceof HyprError) return fail(e.message, e.exitCode, json, false, e.code);
    return fail(e instanceof Error ? e.message : "failure", EXIT.FAILURE, json, false, "failure");
  }
}

export const command: Command = { name, summary, run };
