import { schema } from "../args.ts";
import { commandTool } from "../tool.ts";
import { STABLE_ID, stableIdLock } from "./_shared.ts";

export const tool = commandTool({
  name: "tandem_close",
  description: "Close a window Tandem opened, or a handed-over one with approval (tandem close).",
  inputSchema: schema({ stable_id: STABLE_ID }, ["stable_id"]),
  command: "close",
  lock: stableIdLock,
  argv: (args) => ({ args: [args.string("stable_id")] }),
});
