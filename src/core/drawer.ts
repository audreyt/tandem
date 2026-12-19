import { homedir } from "node:os";
import { escapeLuaString, luaInteger, targetlessExpression } from "../hypr/dispatch.ts";
import { EventStream } from "../hypr/events.ts";
import { HyprError, dispatch } from "../hypr/ipc.ts";
import type { IpcOptions } from "../hypr/ipc.ts";
import { listWindows } from "../hypr/windows.ts";
import type { HyprWindow } from "../hypr/windows.ts";
import { ConfigError } from "./config.ts";
import type { TandemConfig } from "./config.ts";
import { EXIT } from "./exit.ts";
import { observeWorld } from "./target.ts";
import type { World } from "./target.ts";

// The drawer rule, and the one way Tandem starts a program on a workspace.
//
// The drawer is the owner's: her drawer key seeds her own agent there, and
// only while the workspace is empty. So Tandem never brings the drawer into
// being and never puts the first window on it. Before placing anything on the
// drawer workspace while it has no window, Tandem runs the configured seed,
// launched the way her key launches it, and waits for that window. With no
// seed configured there is nothing Tandem may do, and the caller exits 7.
//
// Every launch carries `workspace = "<W> silent"`, so nothing Tandem starts
// changes the workspace the owner is looking at.

/** C9: a window may take this long to open (chromium's cold start). */
export const OPEN_BOUND_MS = 15_000;

export class DrawerError extends Error {
  readonly code = "drawer_not_seeded";
  readonly exitCode = EXIT.UNSUPPORTED;

  /** `missing` names what the drawer lacks: by default a window on `workspace`. */
  constructor(workspace: string, missing = `the drawer workspace ${workspace} has no window`) {
    super(`${missing} and no drawer.seed is configured`);
    this.name = "DrawerError";
  }
}

const BARE_WORD = /^[A-Za-z0-9_@%+=:./-]+$/;

/** One word of a shell command line. A word of plain characters is written
 * as it is; any other is single-quoted, so the shell reads back exactly the
 * characters that went in. */
export function shellQuote(word: string): string {
  return BARE_WORD.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

export function shellCommand(argv: readonly string[]): string {
  return argv.map(shellQuote).join(" ");
}

export interface SilentLaunch {
  /** A shell command line; shellCommand makes one from an argv. */
  readonly command: string;
  readonly workspace: string;
  readonly float?: boolean;
  readonly noInitialFocus?: boolean;
  readonly size?: { readonly width: number; readonly height: number };
  readonly renderUnfocused?: boolean;
}

// The name is followed by " silent" inside one rule value, so it must be one
// plain word: `special:scratchpad`, `special:tandem-spike`, `3`.
const WORKSPACE = /^[A-Za-z0-9][A-Za-z0-9:._-]*$/;

function requireWorkspaceName(workspace: string): void {
  if (!WORKSPACE.test(workspace)) {
    throw new ConfigError(`invalid workspace name: ${JSON.stringify(workspace)}`, { key: "workspace" });
  }
}

/** Starts a command from inside the compositor, with launch rules that put
 * its window on `workspace` without showing that workspace. This is the
 * dispatch form the seat spike measured. */
export async function launchSilently(launch: SilentLaunch, options: IpcOptions = {}): Promise<void> {
  requireWorkspaceName(launch.workspace);
  const rules = [
    `workspace = ${escapeLuaString(`${launch.workspace} silent`)}`,
    ...(launch.float === true ? ["float = true"] : []),
    ...(launch.noInitialFocus === true ? ["no_initial_focus = true"] : []),
    ...(launch.size === undefined ? [] : [`size = { ${luaInteger(launch.size.width)}, ${luaInteger(launch.size.height)} }`]),
    ...(launch.renderUnfocused === true ? ["render_unfocused = true"] : []),
  ];
  const expression = targetlessExpression(`hl.dsp.exec_cmd(${escapeLuaString(launch.command)}, { ${rules.join(", ")} })`);
  const reply = await dispatch(expression, options);
  if (!reply.ok) throw new HyprError("dispatch_rejected", `the compositor refused the launch: ${reply.error}`);
}

export interface FoundWindow {
  readonly world: World;
  readonly window: HyprWindow;
}

/** The first window `pick` accepts: looked for now, and again after every
 * window that opens, each wait bounded by OPEN_BOUND_MS (exit 3). `stream`
 * must have been connected before whatever opens the window was triggered. */
export async function awaitWindow(
  stream: EventStream,
  pick: (window: HyprWindow) => boolean,
  options: IpcOptions = {},
): Promise<FoundWindow> {
  for (;;) {
    // Registered before the look, so a window that opens during it is not
    // missed; withdrawn once the look has found the window.
    const found = new AbortController();
    const opened = stream.waitFor((event) => event.kind === "open", OPEN_BOUND_MS, found.signal).then(
      () => null,
      (reason: unknown) => reason,
    );
    const world = await observeWorld(options);
    const window = world.windows.find(pick);
    if (window !== undefined) {
      found.abort();
      return { world, window };
    }
    const failure = await opened;
    if (failure !== null) throw failure;
  }
}

export function expandHome(word: string): string {
  return word === "~" || word.startsWith("~/") ? `${homedir()}${word.slice(1)}` : word;
}

/** What the drawer rule found: the workspace is not the drawer, the drawer
 * already holds a window, or it was empty and the seed's window has opened. */
export type DrawerState = "elsewhere" | "occupied" | "seeded";

/** Applies the drawer rule before anything is placed on `workspace`. Throws
 * DrawerError (exit 7 `drawer_not_seeded`) when the drawer is empty and no
 * seed is configured, and ConfigError (exit 2) for a name no launch rule
 * can carry. */
export async function ensureDrawerSeeded(
  workspace: string,
  drawer: TandemConfig["drawer"],
  options: IpcOptions = {},
): Promise<DrawerState> {
  requireWorkspaceName(workspace);
  if (workspace !== drawer.workspace) return "elsewhere";
  const onDrawer = (window: HyprWindow): boolean => window.workspace === workspace;
  if ((await listWindows(options)).some(onDrawer)) return "occupied";
  if (drawer.seed.length === 0) throw new DrawerError(workspace);
  const stream = await EventStream.connect(options);
  try {
    await launchSilently({ command: shellCommand(drawer.seed.map(expandHome)), workspace }, options);
    await awaitWindow(stream, onDrawer, options);
    return "seeded";
  } finally {
    stream.close();
  }
}
