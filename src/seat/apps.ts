import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OPEN_BOUND_MS } from "../core/drawer.ts";
import { checkGate } from "../core/latch.ts";
import { ensureDir } from "../core/paths.ts";
import { SeatError } from "./error.ts";
import { subscribeWindows } from "./events.ts";
import { SeatFault } from "./fault.ts";
import type { SeatSession } from "./nested.ts";
import { swayCommand, swayQuery } from "./sway.ts";
import { mintTarget, namesOf, seatFocus, seatWindows } from "./target.ts";
import type { Rect, SeatTarget } from "./target.ts";
import { beginAction, outcomeOf, requireAllowed, windowsNow } from "./unit.ts";

// Programs started inside the seat, and the windows the seat holds.
//
// sway runs `exec` through sh, but reads the line first: it splits on `;`
// and `,` and expands `$`. So the program's argv never enters that line. It
// goes to a file of NUL-terminated words that xargs turns back into argv,
// unread by any shell, and the line holds only fixed words and paths.
// The window is told from every other by a marker in its environment, which
// every process of the program inherits.

const MARKER = "TANDEM_SEAT_LAUNCH";
const A11Y_ENV = ["GTK_A11Y=atspi", "QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1"];
const SWAY_WORD = /^[A-Za-z0-9_./=:@+-]+$/;

export interface OpenRequest {
  readonly argv: readonly string[];
  readonly a11y: boolean;
}

export interface ActionContext {
  readonly epoch: number;
  readonly taskId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function launchLine(session: SeatSession, request: OpenRequest, marker: string, argvFile: string): string {
  const words = [
    "env",
    `${MARKER}=${marker}`,
    `WAYLAND_DISPLAY=${session.display}`,
    "GDK_BACKEND=wayland",
    "QT_QPA_PLATFORM=wayland",
    ...(request.a11y ? A11Y_ENV : []),
    "xargs", "-0", "-x", "-a", argvFile,
    "setsid", "--",
  ];
  const unsafe = words.find((word) => !SWAY_WORD.test(word));
  if (unsafe !== undefined) throw new SeatFault("open_failed", `cannot pass ${JSON.stringify(unsafe)} through sway's exec`);
  return `exec ${words.join(" ")}`;
}

/** Starts `argv` in the seat and returns the target of its first window. */
export async function seatOpen(session: SeatSession, request: OpenRequest, context: ActionContext): Promise<SeatTarget> {
  requireAllowed({ kind: "tool", tool: "seat.open" }, []);
  const { readText, schedule } = session.host.system;
  const marker = crypto.randomUUID();
  const argvFile = join(ensureDir(session.paths.dir), `open-${marker}.argv`);
  const line = launchLine(session, request, marker, argvFile);
  const ours = (event: unknown): boolean => {
    if (!isRecord(event) || event["change"] !== "new" || !isRecord(event["container"])) return false;
    const pid = event["container"]["pid"];
    return typeof pid === "number" && (readText(`/proc/${pid}/environ`)?.split("\0").includes(`${MARKER}=${marker}`) ?? false);
  };
  writeFileSync(argvFile, request.argv.map((word) => `${word}\0`).join(""), { mode: 0o600 });
  try {
    const events = await subscribeWindows(session.sock, schedule);
    try {
      const end = beginAction({ ...context, tool: "seat.open", payload: request.argv.join("\0") });
      try {
        checkGate(context.epoch);
        await swayCommand(session.nested, session.sock, line);
      } catch (e) {
        // Only a swaymsg that never finished may have started the program.
        const unknown = e instanceof SeatError && e.code === "seat_call_timeout";
        end(unknown ? "action.unknown" : "action.not_applied", { outcome: outcomeOf(e) });
        throw e;
      }
      const event = await events.next(ours, OPEN_BOUND_MS);
      if (!isRecord(event)) {
        end("action.unknown", { outcome: "open_timeout" });
        throw new SeatFault("open_timeout", `the program opened no window in the seat within ${OPEN_BOUND_MS} ms`);
      }
      const opened = seatWindows(event["container"]);
      try {
        const target = mintTarget(opened, opened[0]?.con_id ?? -1, readText);
        end("action.applied", { target });
        return target;
      } catch (e) {
        end("action.unknown", { outcome: outcomeOf(e) });
        throw e;
      }
    } finally {
      events.close();
    }
  } finally {
    rmSync(argvFile, { force: true });
  }
}

export interface WindowListing {
  readonly con_id: number;
  readonly pid: number;
  readonly app_id: string | null;
  readonly title: string;
  readonly rect: Rect;
  readonly visible: boolean;
  readonly floating: boolean;
  /** The seats whose focus is this container, from `get_seats`. */
  readonly focused_by: readonly string[];
}

export async function seatWindowList(session: SeatSession): Promise<WindowListing[]> {
  const windows = await windowsNow(session);
  const seats = seatFocus(await swayQuery(session.nested, session.sock, "get_seats"));
  return windows.map((window) => ({
    con_id: window.con_id,
    pid: window.pid,
    app_id: namesOf(window)[0] ?? null,
    title: window.title,
    rect: window.rect,
    visible: window.visible,
    floating: window.floating,
    focused_by: seats.filter((seat) => seat.focus === window.con_id).map((seat) => seat.name),
  }));
}
