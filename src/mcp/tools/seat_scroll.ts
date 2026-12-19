import { prop, schema } from "../args.ts";
import { commandTool } from "../tool.ts";
import { CON_ID, X, Y, numbers, seatLock } from "./_shared.ts";

export const tool = commandTool({
  name: "tandem_seat_scroll",
  description: "Scroll by dy at x,y inside one seat container (tandem seat scroll).",
  inputSchema: schema({ con_id: CON_ID, x: X, y: Y, dy: prop.integer("Scroll steps; negative scrolls up.") }, ["con_id", "x", "y", "dy"]),
  command: "seat",
  lock: seatLock,
  argv: (args) => ({ args: ["scroll", "--con", ...numbers(args, ["con_id", "x", "y", "dy"])] }),
});
