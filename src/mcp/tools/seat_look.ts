import { option, prop, schema } from "../args.ts";
import { commandTool } from "../tool.ts";
import { CON_ID, seatLock } from "./_shared.ts";

export const tool = commandTool({
  name: "tandem_seat_look",
  description: "Capture the seat, or one container in it (tandem seat look). Returns the PNG as image content plus its audit image_sha256.",
  inputSchema: schema({ con_id: CON_ID, out: prop.string("Also write the PNG to this file.") }),
  command: "seat",
  lock: seatLock,
  image: { path: "path", hash: "image_sha256" },
  argv: (args) => ({ args: ["look", ...option("--con", args.optNumber("con_id")), ...option("--out", args.optString("out"))] }),
});
