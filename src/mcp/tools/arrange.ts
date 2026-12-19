import { option, prop, schema } from "../args.ts";
import { commandTool } from "../tool.ts";
import { STABLE_ID, stableIdLock } from "./_shared.ts";

export const tool = commandTool({
  name: "tandem_arrange",
  description: "Move, float, resize or place a window Tandem opened (tandem arrange).",
  inputSchema: schema(
    {
      stable_id: STABLE_ID,
      workspace: prop.string("Move it to this workspace."),
      float: prop.boolean("Float (true) or tile (false)."),
      size: prop.string("WxH in pixels."),
      pos: prop.string("X,Y in pixels."),
    },
    ["stable_id"],
  ),
  command: "arrange",
  lock: stableIdLock,
  argv: (args) => {
    const float = args.optBoolean("float");
    return {
      args: [
        args.string("stable_id"),
        ...option("--workspace", args.optString("workspace")),
        ...option("--float", float === undefined ? undefined : float ? "on" : "off"),
        ...option("--size", args.optString("size")),
        ...option("--pos", args.optString("pos")),
      ],
    };
  },
});
