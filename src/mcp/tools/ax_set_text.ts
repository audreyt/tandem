import { option, prop, schema } from "../args.ts";
import { commandTool } from "../tool.ts";
import { AX_REF, AX_SNAPSHOT, AX_TARGET, PID, axTargetArgs, seatLock } from "./_shared.ts";

export const tool = commandTool({
  name: "tandem_ax_set_text",
  description: "Set the text of one accessibility element in the seat (tandem ax set-text). Give target, or snapshot and ref.",
  inputSchema: schema(
    { target: AX_TARGET, snapshot: AX_SNAPSHOT, ref: AX_REF, pid: PID, text: prop.string("The new text.") },
    ["text"],
  ),
  command: "ax",
  lock: seatLock,
  argv: (args) => ({ args: ["set-text", ...axTargetArgs(args), ...option("--text", args.string("text"))] }),
});
