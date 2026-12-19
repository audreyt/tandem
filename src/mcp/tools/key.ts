import { option, prop, schema } from "../args.ts";
import { commandTool } from "../tool.ts";
import { STABLE_ID, stableIdLock } from "./_shared.ts";

export const tool = commandTool({
  name: "tandem_key",
  description: "Send one chord, or typed text, to an owned or handed-over window (tandem key). Give chord or text, not both.",
  inputSchema: schema(
    {
      stable_id: STABLE_ID,
      chord: prop.string("One chord such as ctrl+s."),
      text: prop.string("Text to type, at most 200 characters."),
    },
    ["stable_id"],
  ),
  command: "key",
  lock: stableIdLock,
  argv: (args) => {
    const chord = args.optString("chord");
    return {
      args: [args.string("stable_id"), ...(chord === undefined ? [] : [chord]), ...option("--text", args.optString("text"))],
    };
  },
});
