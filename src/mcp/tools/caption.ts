import { prop, schema, toggle } from "../args.ts";
import { commandTool } from "../tool.ts";

export const tool = commandTool({
  name: "tandem_caption",
  description: "Show a short plain-text caption to the owner (tandem caption); at most 200 characters are kept.",
  inputSchema: schema({ text: prop.string("The caption."), done: prop.boolean("Mark the work as done.") }, ["text"]),
  command: "caption",
  argv: (args) => ({ args: toggle("--done", args.boolean("done")), rest: [args.string("text")] }),
});
