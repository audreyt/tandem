import { schema } from "../args.ts";
import { commandTool } from "../tool.ts";

export const tool = commandTool({
  name: "tandem_status",
  description: "Show Tandem's state with the stop latch and held locks (tandem status).",
  inputSchema: schema(),
  command: "status",
  argv: () => ({ args: [] }),
});
