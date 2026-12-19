import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadDecisionFile } from "../../../src/core/config.ts";
import { call, connect } from "../mcp_client.ts";
import { Failed, check } from "./ids.ts";
import { SPIKE_WORKSPACE, STEP_MS, TANDEM, isPng, isRecord, report, run } from "./kit.ts";
import type { Kit } from "./kit.ts";
import { launchInSeat, seatUp } from "./seat.ts";
import type { SeatFixture } from "./seat.ts";
import { fixtureEvents, waitFixture } from "./watch.ts";

// E3: a task in the seat, on the accessibility tree first. E9: one driver at
// a time, between two live MCP servers.

export const CURSOR_CARRIED = "cursorpos.json";
const TYPED = "tandem e3 typed";

async function cursorpos(): Promise<string> {
  return (await run(["hyprctl", "cursorpos"])).stdout.trim();
}

function axPressProved(): boolean {
  const ax = loadDecisionFile("ax");
  return isRecord(ax) && Object.values(ax).some((toolkit) => isRecord(toolkit) && toolkit["action_ok"] === true);
}

async function pressByAx(kit: Kit, fixture: SeatFixture): Promise<void> {
  const found = report(await kit.tandem(["ax", "find", "--pid", String(fixture.pid), "--name", "Toggle", "--json"]), "tandem ax find");
  const nodes = Array.isArray(found["nodes"]) ? found["nodes"] : [];
  const button: unknown = nodes.find((node) => isRecord(node) && String(node["role"]).includes("button"));
  if (typeof found["snapshot"] !== "string" || !isRecord(button)) throw new Failed(`tandem ax find found no Toggle button: ${JSON.stringify(found)}`);
  const target = `${found["snapshot"]}:${String(button["ref"])}`;
  const pressed = await kit.tandem(["ax", "press", target, "--json"]);
  check(pressed.exit === 0, `tandem ax press ${target} exited ${pressed.exit}`);
  kit.note(`Toggle pressed through tandem ax press ${target}`);
}

/** With no toolkit whose actions the ax spike proved, the button is clicked
 * at the rectangle the fixture logged for it, inside its seat container. */
async function pressByClick(kit: Kit, fixture: SeatFixture): Promise<void> {
  const alloc = fixtureEvents(fixture.log).findLast((event) => event["event"] === "alloc" && event["widget"] === "button");
  const listed = report(await kit.tandem(["seat", "windows", "--json"]), "tandem seat windows")["windows"];
  const window: unknown = Array.isArray(listed) ? listed.find((item) => isRecord(item) && item["con_id"] === fixture.conId) : undefined;
  const rect = isRecord(window) ? window["rect"] : undefined;
  const [bx, by, bw, bh, wx, wy] = [alloc?.["x"], alloc?.["y"], alloc?.["width"], alloc?.["height"], isRecord(rect) ? rect["x"] : undefined, isRecord(rect) ? rect["y"] : undefined];
  if (![bx, by, bw, bh, wx, wy].every((value) => typeof value === "number")) throw new Failed("no logged rectangle for the Toggle button");
  const at = [Number(wx) + Number(bx) + Math.floor(Number(bw) / 2), Number(wy) + Number(by) + Math.floor(Number(bh) / 2)];
  const clicked = await kit.tandem(["seat", "click", "--con", String(fixture.conId), ...at.map(String), "--json"]);
  check(clicked.exit === 0, `tandem seat click exited ${clicked.exit}`);
  kit.note(`Toggle clicked through tandem seat click at ${at.join(",")} (ax.json proves no toolkit's actions)`);
}

async function seatTask(kit: Kit): Promise<void> {
  const fixture = await launchInSeat(kit, await seatUp(kit), "gtk4", "e3");
  await waitFixture(fixture.log, (event) => event["event"] === "alloc", STEP_MS, "the fixture's first layout").value;
  const typed = waitFixture(fixture.log, (event) => event["event"] === "text" && event["text"] === TYPED, STEP_MS, "the typed text in the fixture log");
  const ran = await kit.tandem(["seat", "type", "--con", String(fixture.conId), "--json", "--", TYPED]);
  check(ran.exit === 0, `tandem seat type exited ${ran.exit}`);
  await typed.value;
  kit.note(`tandem seat type: the fixture log holds the text ${JSON.stringify(TYPED)}`);
  const toggled = waitFixture(fixture.log, (event) => event["event"] === "toggle" && event["state"] === "on", STEP_MS, "the toggle in the fixture log");
  await (axPressProved() ? pressByAx(kit, fixture) : pressByClick(kit, fixture));
  await toggled.value;
  const png = join(kit.temp(), "e3-seat.png");
  const looked = await kit.tandem(["seat", "look", "--out", png, "--json"]);
  const bytes = readFileSync(png);
  check(looked.exit === 0 && isPng(bytes), `tandem seat look exited ${looked.exit} without a PNG`);
  kit.note(`fixture log shows toggle on; tandem seat look wrote a ${bytes.length}-byte PNG`);
}

export async function e3(kit: Kit): Promise<void> {
  const before = await cursorpos();
  try {
    await seatTask(kit);
  } finally {
    await run([kit.tools.kill, "--all"]);
    await kit.tandem(["seat", "down", "--json"], {}, 2 * STEP_MS);
    const after = await cursorpos();
    kit.note(`hyprctl cursorpos before ${before}, after ${after} (recorded, not asserted)`);
    kit.keep(CURSOR_CARRIED, JSON.stringify({ before, after }));
  }
}

export async function e9(kit: Kit): Promise<void> {
  const server = [TANDEM, "mcp"];
  const first = await connect(server);
  kit.defer("close the first MCP client", () => first.close());
  const second = await connect(server);
  kit.defer("close the second MCP client", () => second.close());
  const workspace = { workspace: SPIKE_WORKSPACE };
  const up = await call(first, "tandem_seat_up", workspace);
  check(!up.isError, `the first client's seat up failed: ${JSON.stringify(up.body)}`);
  const refused = await call(second, "tandem_seat_up", workspace);
  check(refused.isError && refused.body["error"] === "busy", `the second client got ${JSON.stringify(refused.body)}`);
  kit.note(`second client refused: ${JSON.stringify(refused.body)}`);
  const released = await call(first, "tandem_release", {});
  const keys = released.body["released"];
  check(Array.isArray(keys) && keys.includes("seat"), `tandem_release answered ${JSON.stringify(released.body)}`);
  const again = await call(second, "tandem_seat_up", workspace);
  check(!again.isError, `the second client's seat up after the release failed: ${JSON.stringify(again.body)}`);
  kit.note(`after tandem_release the second client drives: ${JSON.stringify(again.body)}`);
  const down = await call(second, "tandem_seat_down", {});
  check(!down.isError, `the second client's seat down failed: ${JSON.stringify(down.body)}`);
  await call(second, "tandem_release", {});
}

