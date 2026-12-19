import { option, prop, schema, toggle } from "../args.ts";
import { commandTool } from "../tool.ts";

export const tool = commandTool({
  name: "tandem_open",
  description: "Start a program on a workspace, unfocused, and own its window (tandem open). Returns its stable_id; the server keeps that window's lock.",
  inputSchema: schema(
    {
      argv: prop.strings("The program and its arguments."),
      label: prop.string("A label recorded with the owned window."),
      workspace: prop.string("The workspace to open on; the configured drawer workspace when omitted."),
      float: prop.boolean("Open floating."),
      size: prop.string("WxH in pixels."),
      pos: prop.string("X,Y in pixels."),
    },
    ["argv"],
  ),
  command: "open",
  retainsOpened: true,
  argv: (args) => ({
    args: [
      ...option("--label", args.optString("label")),
      ...option("--workspace", args.optString("workspace")),
      ...toggle("--float", args.boolean("float")),
      ...option("--size", args.optString("size")),
      ...option("--pos", args.optString("pos")),
    ],
    rest: args.strings("argv"),
  }),
});
