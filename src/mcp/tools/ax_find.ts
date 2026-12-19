import { option, prop, schema } from "../args.ts";
import { commandTool } from "../tool.ts";
import { PID, seatLock } from "./_shared.ts";

export const tool = commandTool({
  name: "tandem_ax_find",
  description: "Find accessibility elements by role and name in a seat application (tandem ax find).",
  inputSchema: schema({ pid: PID, role: prop.string("Element role."), name: prop.string("Element name.") }, ["pid"]),
  command: "ax",
  lock: seatLock,
  argv: (args) => ({
    args: ["find", "--pid", String(args.number("pid")), ...option("--role", args.optString("role")), ...option("--name", args.optString("name"))],
  }),
});
