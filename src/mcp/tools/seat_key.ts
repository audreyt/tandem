import { prop, schema } from "../args.ts";
import { commandTool } from "../tool.ts";
import { CON_ID, seatLock } from "./_shared.ts";

export const tool = commandTool({
  name: "tandem_seat_key",
  description: "Press one chord in one seat container (tandem seat key).",
  inputSchema: schema({ con_id: CON_ID, chord: prop.string("One chord such as ctrl+s.") }, ["con_id", "chord"]),
  command: "seat",
  lock: seatLock,
  argv: (args) => ({ args: ["key", "--con", String(args.number("con_id")), args.string("chord")] }),
});
