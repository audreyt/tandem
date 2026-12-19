import { option, prop, schema } from "../args.ts";
import { commandTool } from "../tool.ts";
import { PID, seatLock } from "./_shared.ts";

export const tool = commandTool({
  name: "tandem_ax_tree",
  description: "Read the accessibility tree of an application in the seat (tandem ax tree).",
  inputSchema: schema({ pid: PID, max_depth: prop.integer("Deepest level to read.", 0) }, ["pid"]),
  command: "ax",
  lock: seatLock,
  argv: (args) => ({ args: ["tree", "--pid", String(args.number("pid")), ...option("--max-depth", args.optNumber("max_depth"))] }),
});
