import { schema } from "../args.ts";
import { commandTool } from "../tool.ts";
import { seatLock } from "./_shared.ts";

export const tool = commandTool({
  name: "tandem_seat_down",
  description: "Take the nested seat down (tandem seat down).",
  inputSchema: schema(),
  command: "seat",
  lock: seatLock,
  argv: () => ({ args: ["down"] }),
});
