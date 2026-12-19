import { schema } from "../args.ts";
import { commandTool } from "../tool.ts";
import { CON_ID, X, Y, numbers, seatLock } from "./_shared.ts";

export const tool = commandTool({
  name: "tandem_seat_move",
  description: "Move the seat pointer to x,y inside one seat container (tandem seat move).",
  inputSchema: schema({ con_id: CON_ID, x: X, y: Y }, ["con_id", "x", "y"]),
  command: "seat",
  lock: seatLock,
  argv: (args) => ({ args: ["move", "--con", ...numbers(args, ["con_id", "x", "y"])] }),
});
