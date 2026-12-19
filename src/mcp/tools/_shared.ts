import { option, prop } from "../args.ts";
import type { ToolArgs } from "../args.ts";
import { windowLock } from "../tool.ts";

export const SEAT_LOCK = "seat";

export const STABLE_ID = prop.string("The window's stable_id, as listed by tandem_windows.");
export const CON_ID = prop.integer("The seat container id (con_id) from tandem_seat_windows.", 1);
export const X = prop.integer("X in seat output pixels.");
export const Y = prop.integer("Y in seat output pixels.");
export const PID = prop.integer("The application's process id inside the seat.", 2);
export const AX_TARGET = prop.string("The element as <snapshot>:<ref> from tandem_ax_tree or tandem_ax_find.");
export const AX_SNAPSHOT = prop.string("The snapshot id, given together with ref instead of target.");
export const AX_REF = prop.string("The element ref, given together with snapshot instead of target.");

export function seatLock(): string {
  return SEAT_LOCK;
}

export function stableIdLock(args: ToolArgs): string {
  return windowLock(args.string("stable_id"));
}

export function numbers(args: ToolArgs, names: readonly string[]): string[] {
  return names.map((name) => String(args.number(name)));
}

export function axTargetArgs(args: ToolArgs): string[] {
  const target = args.optString("target");
  return [
    ...(target === undefined ? [] : [target]),
    ...option("--snapshot", args.optString("snapshot")),
    ...option("--ref", args.optString("ref")),
    ...option("--pid", args.optNumber("pid")),
  ];
}
