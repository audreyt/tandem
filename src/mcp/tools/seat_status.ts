import { schema } from "../args.ts";
import { commandTool } from "../tool.ts";

export const tool = commandTool({
  name: "tandem_seat_status",
  description: "Show the nested seat's state (tandem seat status).",
  inputSchema: schema(),
  command: "seat",
  argv: () => ({ args: ["status"] }),
});
