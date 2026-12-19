import { prop, schema, toggle } from "../args.ts";
import { commandTool } from "../tool.ts";
import { seatLock } from "./_shared.ts";

export const tool = commandTool({
  name: "tandem_seat_open",
  description: "Start a program inside the seat (tandem seat open).",
  inputSchema: schema(
    { argv: prop.strings("The program and its arguments."), a11y: prop.boolean("Turn on the toolkit's accessibility tree.") },
    ["argv"],
  ),
  command: "seat",
  lock: seatLock,
  argv: (args) => ({ args: ["open", ...toggle("--a11y", args.boolean("a11y"))], rest: args.strings("argv") }),
});
