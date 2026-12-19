import { ArgsError, option, prop, schema, toggle } from "../args.ts";
import { commandTool } from "../tool.ts";
import { CON_ID, X, Y, seatLock } from "./_shared.ts";

const POINT = ["con_id", "x", "y"] as const;

export const tool = commandTool({
  name: "tandem_seat_click",
  description:
    "Click inside the seat (tandem seat click): at x,y in container con_id, or on an accessibility element given as ax. Give ax, or con_id with x and y.",
  inputSchema: schema({
    con_id: CON_ID,
    x: X,
    y: Y,
    ax: prop.string("The element as <snapshot>:<ref> from tandem_ax_tree or tandem_ax_find; its container and centre are the target."),
    button: prop.string("The mouse button.", ["left", "right", "middle"]),
    double: prop.boolean("Double-click."),
  }),
  command: "seat",
  lock: seatLock,
  argv: (args) => {
    const ax = args.optString("ax");
    const point = POINT.map((name) => args.optNumber(name));
    const given = point.filter((value) => value !== undefined).length;
    if (ax === undefined ? given !== POINT.length : given > 0) throw new ArgsError("give ax, or con_id with x and y, not both");
    return {
      args: [
        "click",
        ...(ax === undefined ? ["--con", ...point.map(String)] : ["--ax", ax]),
        ...option("--button", args.optString("button")),
        ...toggle("--double", args.boolean("double")),
      ],
    };
  },
});
