import { prop, schema } from "../args.ts";
import { commandTool } from "../tool.ts";
import { CON_ID, numbers, seatLock } from "./_shared.ts";

export const tool = commandTool({
  name: "tandem_seat_drag",
  description: "Drag from x1,y1 to x2,y2 inside one seat container (tandem seat drag).",
  inputSchema: schema(
    {
      con_id: CON_ID,
      x1: prop.integer("Start X."),
      y1: prop.integer("Start Y."),
      x2: prop.integer("End X."),
      y2: prop.integer("End Y."),
    },
    ["con_id", "x1", "y1", "x2", "y2"],
  ),
  command: "seat",
  lock: seatLock,
  argv: (args) => ({ args: ["drag", "--con", ...numbers(args, ["con_id", "x1", "y1", "x2", "y2"])] }),
});
