import { option, prop, schema } from "../args.ts";
import { commandTool } from "../tool.ts";

export const tool = commandTool({
  name: "tandem_wait",
  description: "Wait for one window event (tandem wait): open, close, title, active, workspace or handed.",
  inputSchema: schema(
    {
      event: prop.string("The event to wait for.", ["open", "close", "title", "active", "workspace", "handed"]),
      stable_id: prop.string("Only this window."),
      class: prop.string("Only windows whose class matches this regular expression."),
      timeout: prop.positive("Seconds to wait before giving up with timeout."),
    },
    ["event"],
  ),
  command: "wait",
  argv: (args) => ({
    args: [
      "--event",
      args.string("event"),
      ...option("--stable-id", args.optString("stable_id")),
      ...option("--class", args.optString("class")),
      ...option("--timeout", args.optNumber("timeout")),
    ],
  }),
});
