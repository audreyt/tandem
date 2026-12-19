import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadDecisionFile } from "../../../src/core/config.ts";
import { EXIT } from "../../../src/core/exit.ts";
import { callOwner, launchFixture } from "../desk.ts";
import type { Fixture } from "../desk.ts";
import { Failed, check } from "./ids.ts";
import { STEP_MS, TANDEM, bounded, isPng, isRecord, report, run, start } from "./kit.ts";
import type { Kit } from "./kit.ts";

// E5: a capture of a window that is neither owned nor handed over is refused
// and audited. E6: hand over, capture, take back, with the fixture placed by
// convention C11's capture branch.

async function newestAudit(kit: Kit): Promise<Record<string, unknown> | null> {
  const records = report(await kit.tandem(["audit", "tail", "-n", "1", "--json"]), "tandem audit tail")["records"];
  const newest: unknown = Array.isArray(records) ? records[0] : undefined;
  return isRecord(newest) ? newest : null;
}

async function lookRefused(kit: Kit, fixture: Fixture, exit: number, rule?: string): Promise<void> {
  const before = await newestAudit(kit);
  const looked = await kit.tandem(["look", fixture.stableId, "--json"]);
  const after = await newestAudit(kit);
  check(looked.exit === exit, `tandem look ${fixture.stableId} exited ${looked.exit}, expected ${exit}`);
  const fresh = after !== null && after["hash"] !== before?.["hash"] && after["stable_id"] === fixture.stableId;
  check(fresh && after["decision"] === "refuse" && (rule === undefined || after["rule"] === rule), `the newest audit record is ${JSON.stringify(after)}`);
  kit.note(`tandem look ${fixture.stableId} exit ${looked.exit}; audit refuse record, rule ${String(after["rule"])}`);
}

export async function e5(kit: Kit): Promise<void> {
  const fixture = await launchFixture(kit.tools, `e5-${process.pid}`);
  await lookRefused(kit, fixture, EXIT.REFUSED);
}

async function visibleFixture(kit: Kit, id: string): Promise<Fixture> {
  const ran = await run([kit.tools.launch, "gtk4", "--id", id, "--visible"]);
  const stableId = report(ran, "launch.sh --visible")["stableId"];
  check(ran.exit === 0 && (typeof stableId === "string" || typeof stableId === "number"), `launch.sh --visible exited ${ran.exit}`);
  return { id, stableId: String(stableId) };
}

/** `tandem wait --event handed`, subscribed before o.tandem_give_id is called. */
async function handOver(kit: Kit, fixture: Fixture): Promise<void> {
  const waiting = start([TANDEM, "wait", "--event", "handed", "--stable-id", fixture.stableId, "--timeout", String(STEP_MS / 1000), "--json"]);
  const subscribed = waiting.stderrLine((line) => line.includes('"waiting":true'));
  const early = waiting.exited.then((ran): never => {
    throw new Failed(`tandem wait exited ${ran.exit} before it was waiting`);
  });
  await bounded(Promise.race([subscribed, early]), STEP_MS, "tandem wait subscribing");
  early.catch(() => undefined);
  await callOwner("tandem_give_id", fixture.stableId);
  const ran = await bounded(waiting.exited, STEP_MS, "tandem wait returning");
  check(ran.exit === 0, `tandem wait --event handed exited ${ran.exit}`);
  kit.note(`tandem wait --event handed returned ${ran.stdout.trim()}`);
}

async function lookImage(kit: Kit, fixture: Fixture): Promise<void> {
  const png = join(kit.temp(), `${fixture.id}.png`);
  const looked = await kit.tandem(["look", fixture.stableId, "--out", png, "--json"]);
  check(looked.exit === 0, `tandem look on the handed-over ${fixture.stableId} exited ${looked.exit}`);
  const bytes = readFileSync(png);
  check(isPng(bytes), "tandem look wrote no PNG");
  kit.note(`tandem look on handed-over ${fixture.stableId}: ${bytes.length}-byte PNG`);
}

async function takeBack(kit: Kit, fixture: Fixture): Promise<void> {
  await callOwner("tandem_take_id", fixture.stableId);
  const looked = await kit.tandem(["look", fixture.stableId, "--json"]);
  check(looked.exit === EXIT.REFUSED, `after o.tandem_take_id tandem look exited ${looked.exit}`);
  kit.note(`after o.tandem_take_id tandem look ${fixture.stableId} exits 4 again`);
}

/** C11: a launch.sh fixture handed over while hidden can be captured only
 * when hidden windows are fresh without the render_unfocused rule. */
function hiddenCapturable(): boolean {
  const capture = loadDecisionFile("capture");
  return isRecord(capture) && capture["hidden_fresh"] === true && capture["needs_render_unfocused"] === false;
}

export async function e6(kit: Kit): Promise<void> {
  const hidden = await launchFixture(kit.tools, `e6-${process.pid}`);
  if (hiddenCapturable()) {
    kit.note("C11 branch: hidden (capture.json hidden_fresh=true, needs_render_unfocused=false)");
    await handOver(kit, hidden);
    await lookImage(kit, hidden);
    await takeBack(kit, hidden);
    return;
  }
  kit.note("C11 branch: visible (the hidden fixture cannot be captured)");
  await handOver(kit, hidden);
  await lookRefused(kit, hidden, EXIT.UNSUPPORTED, "hidden_capture_unsupported");
  await callOwner("tandem_take_id", hidden.stableId);
  const visible = await visibleFixture(kit, `e6v-${process.pid}`);
  await handOver(kit, visible);
  await lookImage(kit, visible);
  await takeBack(kit, visible);
}
