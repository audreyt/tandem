import { schema } from "../args.ts";
import { commandTool } from "../tool.ts";

export const tool = commandTool({
  name: "tandem_seat_windows",
  description: "List the windows inside the seat with their con_id (tandem seat windows).",
  inputSchema: schema(),
  command: "seat",
  argv: () => ({ args: ["windows"] }),
});
