import { prop, schema } from "../args.ts";
import { commandTool } from "../tool.ts";
import { CON_ID, seatLock } from "./_shared.ts";

export const tool = commandTool({
  name: "tandem_seat_type",
  description: "Type text into one seat container (tandem seat type).",
  inputSchema: schema({ con_id: CON_ID, text: prop.string("The text to type.") }, ["con_id", "text"]),
  command: "seat",
  lock: seatLock,
  argv: (args) => ({ args: ["type", "--con", String(args.number("con_id"))], rest: [args.string("text")] }),
});
