import { prop, schema, toggle } from "../args.ts";
import { commandTool } from "../tool.ts";

export const tool = commandTool({
  name: "tandem_doctor",
  description: "Check every component Tandem depends on, read-only (tandem doctor).",
  inputSchema: schema({ contracts: prop.boolean("Also compare the measured contracts.") }),
  command: "doctor",
  argv: (args) => ({ args: toggle("--contracts", args.boolean("contracts")) }),
});
