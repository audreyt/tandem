import type { JournalRecord } from "../../../src/core/journal.ts";
import { DISPATCHING } from "../../../src/core/journal.ts";
import { realSchedule } from "../../../src/hypr/ipc.ts";
import { subscribeWindows } from "../../../src/seat/events.ts";
import { Failed, check } from "./ids.ts";
import { SPIKE_WORKSPACE, STEP_MS, TANDEM, bounded, isRecord, report, run, start } from "./kit.ts";
import type { Kit, Running } from "./kit.ts";
import { mark, waitJournal } from "./watch.ts";

export interface Seat {
  readonly display: string;
  readonly sock: string;
}

export interface SeatFixture {
  readonly pid: number;
  readonly conId: number;
  readonly log: string;
}

export async function seatUp(kit: Kit): Promise<Seat> {
  const ran = await kit.tandem(["seat", "up", "--workspace", SPIKE_WORKSPACE, "--json"], {}, 2 * STEP_MS);
  const up = report(ran, "tandem seat up");
  const { display, sock } = up;
  check(ran.exit === 0 && typeof display === "string" && typeof sock === "string", `tandem seat up exited ${ran.exit}: ${JSON.stringify(up)}`);
  kit.note(`seat up on ${SPIKE_WORKSPACE}, display ${display}`);
  return { display, sock };
}

/** A fixture started by launch.sh inside the seat, with the container sway
 * opened for it; the window event is subscribed to before the launch. */
export async function launchInSeat(kit: Kit, seat: Seat, app: "gtk4" | "foot", name: string): Promise<SeatFixture> {
  const events = await subscribeWindows(seat.sock, realSchedule);
  try {
    const id = `${name}-${process.pid}`;
    const ran = await run([kit.tools.launch, app, "--id", id, "--seat", seat.display, ...(app === "gtk4" ? ["--a11y"] : [])]);
    const record = report(ran, "launch.sh");
    const { pid, log } = record;
    check(ran.exit === 0 && typeof pid === "number" && typeof log === "string", `launch.sh ${app} exited ${ran.exit}`);
    const opened = await events.next((event) => isRecord(event) && event["change"] === "new" && isRecord(event["container"]) && event["container"]["pid"] === pid, STEP_MS);
    const container = isRecord(opened) ? opened["container"] : undefined;
    const conId = isRecord(container) ? container["id"] : undefined;
    if (typeof conId !== "number") throw new Failed(`${app} fixture ${id} opened no window in the seat within ${STEP_MS} ms`);
    kit.note(`${app} fixture ${id} in the seat: pid ${pid}, con_id ${conId}`);
    return { pid, conId, log };
  } finally {
    events.close();
  }
}

export async function pillPhase(): Promise<string> {
  const ran = await run(["omarchy-shell", "tandem", "phase"]);
  check(ran.exit === 0, `omarchy-shell tandem phase exited ${ran.exit}`);
  return ran.stdout.trim();
}

export const LONG_TEXT_LENGTH = 400_000;

export interface LongType {
  readonly fixture: SeatFixture;
  readonly typing: Running;
  readonly first: JournalRecord;
}

/** A 400000-character `tandem seat type` into a foot fixture in the seat,
 * returned once its first unit is journaled as dispatching. */
export async function startLongType(kit: Kit, seat: Seat): Promise<LongType> {
  const fixture = await launchInSeat(kit, seat, "foot", `${kit.id.toLowerCase()}-foot`);
  const since = mark();
  const dispatched = waitJournal(since, DISPATCHING, (record) => record.tool === "seat.type", STEP_MS, "the first seat.type unit");
  const typing = start([TANDEM, "seat", "type", "--con", String(fixture.conId), "--json", "--", "x".repeat(LONG_TEXT_LENGTH)]);
  kit.defer("end the long type", async () => {
    typing.kill();
    await typing.exited;
  });
  const first = await Promise.race([
    dispatched.value,
    typing.exited.then((ran): never => {
      throw new Failed(`tandem seat type exited ${ran.exit} before its first unit: ${ran.stderr.trim()}`);
    }),
  ]).finally(() => dispatched.close());
  kit.note(`seat type of ${LONG_TEXT_LENGTH} characters started (pid ${typing.pid}); first unit journaled at ${first.t_mono_ns}`);
  return { fixture, typing, first };
}

export async function typedExit(typing: Running): Promise<number> {
  return (await bounded(typing.exited, STEP_MS, "tandem seat type ending")).exit;
}
