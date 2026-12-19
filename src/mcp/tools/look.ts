import { option, prop, schema } from "../args.ts";
import { commandTool } from "../tool.ts";
import { STABLE_ID, stableIdLock } from "./_shared.ts";

export const tool = commandTool({
  name: "tandem_look",
  description: "Capture one owned or handed-over window (tandem look). Returns the PNG as image content plus its audit sha256 and size.",
  inputSchema: schema({ stable_id: STABLE_ID, out: prop.string("Also write the PNG to this file.") }, ["stable_id"]),
  command: "look",
  lock: stableIdLock,
  image: { path: "path", hash: "sha256" },
  argv: (args) => ({ args: [args.string("stable_id"), ...option("--out", args.optString("out"))] }),
});
