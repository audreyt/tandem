import { askHelper, gate, provedToolkits, realIo } from "./ax-seat.ts";
import type { AxIo, AxRef, Rect } from "./ax-seat.ts";
import type { Point } from "./target.ts";

// `tandem seat click --ax <snapshot>:<ref>`: the application's container is
// the `--con` target, and the node's window-relative extents, placed by the
// container's rectangle and the window's place inside it, give the point in
// seat layout coordinates. Allowed only for toolkits with `extents_ok`.

export interface AxClick {
  readonly conId: number;
  readonly point: Point;
}

function isRect(value: unknown): value is Rect {
  if (typeof value !== "object" || value === null) return false;
  const rect = value as Record<string, unknown>;
  return ["x", "y", "width", "height"].every((key) => typeof rect[key] === "number");
}

export async function resolveAxClick(target: AxRef, io: AxIo = realIo): Promise<AxClick> {
  const { seat, con } = await gate(io, "seat.click", target.pid);
  const reply = await askHelper(io, seat, {
    op: "extents",
    snapshot: target.snapshot,
    ref: target.ref,
    pid: target.pid,
    toolkits: provedToolkits("extents_ok"),
  });
  const extents = reply["extents_window"];
  if (!isRect(extents)) throw new Error("the accessibility helper replied without extents_window");
  return {
    conId: con.con_id,
    point: {
      x: Math.round(con.rect.x + con.window_rect.x + extents.x + extents.width / 2),
      y: Math.round(con.rect.y + con.window_rect.y + extents.y + extents.height / 2),
    },
  };
}
