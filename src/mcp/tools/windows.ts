import { prop, schema } from "../args.ts";
import { commandTool } from "../tool.ts";

export const tool = commandTool({
  name: "tandem_windows",
  description: "List host windows (tandem windows). By default only windows Tandem owns or the owner handed over; titles only for those.",
  inputSchema: schema({ scope: prop.string("Which windows: owned, handed or all.", ["owned", "handed", "all"]) }),
  command: "windows",
  argv: (args) => {
    const scope = args.optString("scope");
    return { args: scope === undefined ? [] : [`--${scope}`] };
  },
});
