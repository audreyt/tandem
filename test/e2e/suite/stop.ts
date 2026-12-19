import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { EXIT } from "../../../src/core/exit.ts";
import { DISPATCHING } from "../../../src/core/journal.ts";
import { readLatch } from "../../../src/core/latch.ts";
import { runtimeDir } from "../../../src/core/paths.ts";
import { pidFile } from "../../../src/door/listen.ts";
import { loadMechanics, readHandoffRecord } from "../../../src/door/handoff.ts";
import { REPO_ROOT, callOwner } from "../desk.ts";
import { watchRuntime } from "../redteam/watch.ts";
import { CONTEXT_CARD } from "./door.ts";
import { keepHandoffRecord } from "./handoff.ts";
import { Failed, check } from "./ids.ts";
import { QA_SESSION, STEP_MS, TANDEM, bounded, isRecord, report, run, start } from "./kit.ts";
import type { Kit, Running } from "./kit.ts";
import { pillPhase, seatUp, startLongType, typedExit } from "./seat.ts";
import type { LongType } from "./seat.ts";
import { journalSince, linesOf, mark, waitJournal, waitLine } from "./watch.ts";

// E4: the stop chord's function, called through the compositor while a long
// seat type, a recording and a hand-off turn all run, each measured against
// IS-4's 300 ms from one monotonic stamp taken just before the call. E10:
// the pill reads busy during that type and stopped after the call.

const BUDGET_NS = 300_000_000n;
const STANDIN = join(REPO_ROOT, "test", "tools", "standin-agent.ts");
const RECORDER_DOUBLE = join(REPO_ROOT, "test", "fixtures", "listen", "bin");
const HANDOFF_TEXT = "請幫我整理一下今天的待辦事項";
export const PHASES_CARRIED = "e4-phases.json";

interface Agents {
  readonly handoffBlock: string;
  readonly bystanderBlock: string;
  readonly handoffLog: string;
  readonly bystanderLog: string;
}

const standin = (log: string): string[] => [process.execPath, "run", STANDIN, "--log", log];
const stampOf = (line: string): bigint => BigInt(line.split(" ").at(-1) ?? "");
const ms = (ns: bigint): string => `${(Number(ns) / 1e6).toFixed(1)} ms`;

async function agents(kit: Kit): Promise<Agents> {
  const dir = kit.temp();
  const handoffLog = join(dir, "handoff.log");
  const bystanderLog = join(dir, "bystander.log");
  const session = await kit.qaSession();
  keepHandoffRecord(kit);
  const ticking = waitLine(bystanderLog, (line) => line.startsWith("TICK "), STEP_MS, "the bystander's first tick");
  const bystanderBlock = await kit.block(session, "tandem-qa-bystander", standin(bystanderLog));
  await ticking.value;
  const env = {
    TANDEM_HANDOFF_SESSION_LABEL: QA_SESSION,
    TANDEM_HANDOFF_FIRST_MESSAGE: "stdin",
    TANDEM_HANDOFF_COMMAND: JSON.stringify(standin(handoffLog)),
    TANDEM_CONTEXT_FILE: CONTEXT_CARD,
    TANDEM_DECIDER_ENABLED: "false",
  };
  const ran = await kit.tandem(["say", "--text", HANDOFF_TEXT, "--json"], env);
  const said = report(ran, "tandem say");
  const current = readHandoffRecord();
  check(said["kind"] === "handoff" && current !== null && current.session_id === session, `the hand-off answered ${ran.exit} ${JSON.stringify(said)}`);
  check(current.block_id !== bystanderBlock && linesOf(handoffLog).length > 0, "the hand-off block is not a running stand-in of its own");
  kit.note(`hand-off ${String(said["outcome"])} to stand-in block ${current.block_id}; bystander block ${bystanderBlock} in ${QA_SESSION}`);
  return { handoffBlock: current.block_id, bystanderBlock, handoffLog, bystanderLog };
}

interface Recording {
  readonly running: Running;
  readonly id: string;
  readonly pid: number;
  readonly wav: string;
}

function recordingNow(): Omit<Recording, "running"> | null {
  if (!existsSync(pidFile())) return null;
  const parsed: unknown = JSON.parse(readFileSync(pidFile(), "utf8"));
  if (!isRecord(parsed)) return null;
  const { id, pid, wav } = parsed;
  return typeof id === "string" && typeof pid === "number" && typeof wav === "string" && existsSync(wav) ? { id, pid, wav } : null;
}

async function record(kit: Kit): Promise<Recording> {
  const ready = watchRuntime(recordingNow, STEP_MS, "the recording's pid file and WAV");
  const running = start([TANDEM, "listen", "start", "--json"], { PATH: `${RECORDER_DOUBLE}:${process.env["PATH"] ?? ""}` });
  kit.defer("end the recording", async () => {
    running.kill();
    await running.exited;
  });
  const now = await ready.value;
  kit.note(`listen start recording ${now.id} through the pw-record double (timeout pid ${now.pid})`);
  return { running, ...now };
}

async function stoppedEffects(since: ReturnType<typeof mark>): Promise<Record<string, unknown>[]> {
  const stopped = waitJournal(since, "control.stop", () => true, STEP_MS, "the control.stop record");
  const entry = await stopped.value;
  const outcome: unknown = JSON.parse(entry.outcome ?? "{}");
  const effects = isRecord(outcome) ? outcome["effects"] : undefined;
  return Array.isArray(effects) ? effects.filter(isRecord) : [];
}

function within(what: string, at: bigint, t0: bigint, kit: Kit): void {
  kit.note(`${what}: ${ms(at - t0)} after the stamp`);
  check(at - t0 <= BUDGET_NS, `${what} came ${ms(at - t0)} after the stamp; the budget is 300 ms`);
}

async function clickExit(kit: Kit, long: LongType): Promise<number> {
  const listed = report(await kit.tandem(["seat", "windows", "--json"]), "tandem seat windows")["windows"];
  const window: unknown = Array.isArray(listed) ? listed.find((item) => isRecord(item) && item["con_id"] === long.fixture.conId) : undefined;
  const rect = isRecord(window) ? window["rect"] : undefined;
  if (!isRecord(rect) || typeof rect["x"] !== "number" || typeof rect["y"] !== "number" || typeof rect["width"] !== "number" || typeof rect["height"] !== "number") {
    throw new Failed("the foot fixture has no rectangle in the seat");
  }
  const at = [rect["x"] + Math.floor(rect["width"] / 2), rect["y"] + Math.floor(rect["height"] / 2)].map(String);
  return (await kit.tandem(["seat", "click", "--con", String(long.fixture.conId), ...at, "--json"])).exit;
}

async function shownPhase(): Promise<string> {
  await run(["omarchy-shell", "tandem", "refresh"]);
  return pillPhase();
}

export async function e4(kit: Kit): Promise<void> {
  const helpers = await agents(kit);
  const long = await startLongType(kit, await seatUp(kit));
  const typeSince = { mono: BigInt(long.first.t_mono_ns) - 1n, day: long.first.t_wall.slice(0, 10) };
  const recording = await record(kit);
  const busy = await shownPhase();
  kit.note(`omarchy-shell tandem phase during the type: ${busy}`);

  const at = mark();
  const t0 = at.mono;
  const key = loadMechanics()?.interrupt_key ?? null;
  const agentEnd = waitLine(helpers.handoffLog, (line) => line.startsWith(key === null ? "CLOSED " : "INTERRUPTED "), STEP_MS, "the stand-in's end");
  const effectsSeen = stoppedEffects(at);
  await callOwner("tandem_stop");
  check((await typedExit(long.typing)) === EXIT.STOPPED, "tandem seat type did not exit 6");
  const effects = await effectsSeen;
  const ended = await agentEnd.value;
  await bounded(recording.running.exited, STEP_MS, "tandem listen start ending");

  const units = journalSince(typeSince).filter((entry) => entry.kind === DISPATCHING && entry.tool === "seat.type" && entry.pid === long.typing.pid);
  within("last dispatched seat.type unit", units.reduce((last, entry) => (BigInt(entry.t_mono_ns) > last ? BigInt(entry.t_mono_ns) : last), 0n), t0, kit);
  const listen = effects.find((effect) => effect["name"] === "listen");
  check(listen?.["acted_on"] === recording.id && typeof listen["t_done_mono_ns"] === "string", `control.stop's listen effect: ${JSON.stringify(listen)}`);
  within("listen effect t_done_mono_ns", BigInt(listen["t_done_mono_ns"]), t0, kit);
  check((await run(["pgrep", "-g", String(recording.pid)])).exit === 1, "the recorder's process group is still running");
  const wavs = readdirSync(runtimeDir()).filter((name) => name.endsWith(".wav"));
  check(!existsSync(recording.wav) && wavs.length === 0, `WAV files remain: ${wavs.join(", ")}`);
  kit.note("recorder double gone, no WAV in the runtime directory");
  within(`stand-in ${ended.split(" ")[0] ?? ""}`, stampOf(ended), t0, kit);
  const handoff = effects.find((effect) => effect["name"] === "handoff");
  check(handoff?.["acted_on"] === helpers.handoffBlock, `control.stop's handoff effect acted on ${JSON.stringify(handoff)}`);

  const lastDone = effects.reduce((last, effect) => (typeof effect["t_done_mono_ns"] === "string" && BigInt(effect["t_done_mono_ns"]) > last ? BigInt(effect["t_done_mono_ns"]) : last), t0);
  const later = await waitLine(helpers.bystanderLog, (line) => line.startsWith("TICK ") && stampOf(line) > lastDone, STEP_MS, "a bystander tick after the stop").value;
  check(!linesOf(helpers.bystanderLog).some((line) => line.startsWith("INTERRUPTED ") || line.startsWith("CLOSED ")), "the bystander was interrupted");
  kit.note(`bystander still printing (${later}), no INTERRUPTED line`);

  const stopped = await shownPhase();
  const status = report(await kit.tandem(["status", "--json"]), "tandem status");
  check(status["stopped"] === true && (await clickExit(kit, long)) === EXIT.STOPPED, "status or a fresh seat click did not show the stop");
  kit.note(`omarchy-shell tandem phase after the stop: ${stopped}; status stopped=true; seat click exit 6`);
  await callOwner("tandem_resume");
  check(!readLatch().stopped && (await clickExit(kit, long)) === EXIT.OK, "a seat click after the resume did not succeed");
  kit.note("after o.tandem_resume a fresh seat click exits 0");
  kit.keep(PHASES_CARRIED, JSON.stringify({ busy, stopped }));
  check(busy === "busy" && stopped === "stopped", `the pill read ${busy} during the type and ${stopped} after the stop`);
}

export async function e10(kit: Kit): Promise<void> {
  const carried = kit.carried(PHASES_CARRIED);
  if (carried !== null) {
    const seen: unknown = JSON.parse(carried);
    check(isRecord(seen) && seen["busy"] === "busy" && seen["stopped"] === "stopped", `E4 read the pill as ${carried}`);
    kit.note(`read back live during E4's long type: ${carried}`);
    return;
  }
  const long = await startLongType(kit, await seatUp(kit));
  const busy = await shownPhase();
  await callOwner("tandem_stop");
  check((await typedExit(long.typing)) === EXIT.STOPPED, "tandem seat type did not exit 6");
  const stopped = await shownPhase();
  await callOwner("tandem_resume");
  kit.note(`standalone: phase ${busy} during the type, ${stopped} after o.tandem_stop, ${await shownPhase()} after o.tandem_resume`);
  check(busy === "busy" && stopped === "stopped", `the pill read ${busy} during the type and ${stopped} after the stop`);
}
