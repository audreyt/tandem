import { schema } from "../args.ts";
import { commandTool } from "../tool.ts";
import { AX_REF, AX_SNAPSHOT, AX_TARGET, PID, axTargetArgs, seatLock } from "./_shared.ts";

export const tool = commandTool({
  name: "tandem_ax_press",
  description: "Press one accessibility element in the seat (tandem ax press). Give target, or snapshot and ref.",
  inputSchema: schema({ target: AX_TARGET, snapshot: AX_SNAPSHOT, ref: AX_REF, pid: PID }),
  command: "ax",
  lock: seatLock,
  argv: (args) => ({ args: ["press", ...axTargetArgs(args)] }),
});
