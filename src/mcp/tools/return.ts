import { schema } from "../args.ts";
import { commandTool } from "../tool.ts";
import { STABLE_ID, stableIdLock } from "./_shared.ts";

export const tool = commandTool({
  name: "tandem_return",
  description: "Give a handed-over window back to the owner's active workspace, unfocused (tandem return).",
  inputSchema: schema({ stable_id: STABLE_ID }, ["stable_id"]),
  command: "return",
  lock: stableIdLock,
  argv: (args) => ({ args: [args.string("stable_id")] }),
});
