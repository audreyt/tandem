import { option, prop, schema } from "../args.ts";
import { commandTool } from "../tool.ts";
import { seatLock } from "./_shared.ts";

export const tool = commandTool({
  name: "tandem_seat_up",
  description: "Bring the agent's nested seat up (tandem seat up).",
  inputSchema: schema({ workspace: prop.string("The host workspace for the seat window.") }),
  command: "seat",
  lock: seatLock,
  argv: (args) => ({ args: ["up", ...option("--workspace", args.optString("workspace"))] }),
});
