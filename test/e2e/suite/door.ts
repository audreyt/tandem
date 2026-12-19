import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listWindows } from "../../../src/hypr/windows.ts";
import { REPO_ROOT, callOwner, launchFixture } from "../desk.ts";
import { Failed, check } from "./ids.ts";
import { STEP_MS, isRecord, report } from "./kit.ts";
import type { Env, Kit } from "./kit.ts";
import { linesOf } from "./watch.ts";

// E1: the three live checks of todo 28. E7: the front door with no fleet, in
// both decider states.

export const CONTEXT_CARD = join(REPO_ROOT, "test", "fixtures", "context", "card.json");
const CATALOGUE = join(REPO_ROOT, "test", "fixtures", "omarchy-commands.json");
const SHIMS = join(REPO_ROOT, "test", "shims", "bin");
const INSTANT = "把音量調小一點";
const INSTANT_ARGV = ["omarchy", "audio", "output", "volume", "lower"];
const UNSETTLED = "幫我把這份文件的重點整理成三句話";
const UNREACHABLE = "http://127.0.0.1:9/v1/systemone";
// `tandem doctor` asks bsk, which answers after about 5 s when no browser is up.
const DOCTOR_MS = 2 * STEP_MS;

async function say(kit: Kit, args: readonly string[], env: Env = {}): Promise<{ readonly exit: number; readonly said: Record<string, unknown> }> {
  const ran = await kit.tandem(["say", ...args, "--json"], env);
  return { exit: ran.exit, said: report(ran, "tandem say") };
}

async function ownerPhrase(kit: Kit): Promise<void> {
  const dir = kit.temp();
  const touched = join(dir, "phrase.touched");
  const phrases = join(dir, "phrases.toml");
  writeFileSync(phrases, `[[phrase]]\nsay = ["測試口令"]\nrun = ["touch", ${JSON.stringify(touched)}]\n`);
  const { exit, said } = await say(kit, ["--text", "測試口令"], { TANDEM_PHRASES: phrases });
  check(exit === 0 && said["via"] === "phrase" && said["outcome"] === "applied", `the phrase answered ${exit} ${JSON.stringify(said)}`);
  check(existsSync(touched), "the phrase's command left no file");
  kit.note(`(1) owner phrase ran its command: ${JSON.stringify(said["argv"])}, file created`);
}

async function catalogueArgv(kit: Kit): Promise<void> {
  const dir = kit.temp();
  const script = join(dir, "script.json");
  const log = join(dir, "calls.jsonl");
  writeFileSync(script, JSON.stringify([{ match: ["omarchy", "commands", "--json"], stdout: await Bun.file(CATALOGUE).text() }, { match: ["omarchy"] }]));
  const env = { PATH: `${SHIMS}:${process.env["PATH"] ?? ""}`, TANDEM_SHIM_SCRIPT: script, TANDEM_SHIM_LOG: log, TANDEM_STATE_DIR: join(dir, "state") };
  const { exit, said } = await say(kit, ["--text", INSTANT], env);
  check(exit === 0 && said["outcome"] === "applied", `the catalogue command answered ${exit} ${JSON.stringify(said)}`);
  const spawned = linesOf(log).flatMap((line) => {
    const call: unknown = JSON.parse(line);
    const argv = isRecord(call) ? call["argv"] : undefined;
    return Array.isArray(argv) && argv[0] !== "commands" ? [["omarchy", ...argv]] : [];
  });
  check(JSON.stringify(spawned) === JSON.stringify([INSTANT_ARGV]), `the omarchy double ran ${JSON.stringify(spawned)}`);
  kit.note(`(2) catalogue path spawned exactly ${JSON.stringify(spawned[0])} against the omarchy double`);
}

async function floating(stableId: string): Promise<boolean> {
  const window = (await listWindows()).find((candidate) => candidate.stable_id === stableId);
  if (window === undefined) throw new Failed(`window ${stableId} is gone`);
  return window.floating;
}

async function windowVerb(kit: Kit): Promise<void> {
  const fixture = await launchFixture(kit.tools, `e1-verb-${process.pid}`);
  check(await floating(fixture.stableId), "the fixture did not open floating");
  await callOwner("tandem_give_id", fixture.stableId);
  const { exit, said } = await say(kit, ["--text", "取消浮動", "--target", fixture.stableId]);
  check(exit === 0 && said["outcome"] === "applied" && said["confirm"] === false, `the window verb answered ${exit} ${JSON.stringify(said)}`);
  check(!(await floating(fixture.stableId)), "the handed-over fixture is still floating");
  kit.note(`(3) 取消浮動 on handed-over fixture ${fixture.stableId}: floating true -> false`);
}

export async function e1(kit: Kit): Promise<void> {
  await ownerPhrase(kit);
  await catalogueArgv(kit);
  await windowVerb(kit);
}

async function deciderState(kit: Kit, env: Env, expected: "down" | "disabled"): Promise<void> {
  const instant = await say(kit, ["--text", INSTANT, "--dry-run"], env);
  check(instant.said["kind"] === "instant" && instant.said["via"] === "exact", `${INSTANT} answered ${JSON.stringify(instant.said)}`);
  const doctor = report(await kit.tandem(["doctor", "--json"], env, DOCTOR_MS), "tandem doctor");
  const checks = Array.isArray(doctor["checks"]) ? doctor["checks"] : [];
  const decider: unknown = checks.find((item) => isRecord(item) && item["name"] === "decider");
  check(isRecord(decider) && decider["status"] === expected, `doctor reported the decider as ${JSON.stringify(decider)}`);
  if (expected === "down") check(typeof decider["fix"] === "string" && decider["fix"] !== "", "doctor gave no fix line for the decider");
  const unsettled = await say(kit, ["--text", UNSETTLED, "--dry-run"], { ...env, TANDEM_CONTEXT_FILE: CONTEXT_CARD });
  check(unsettled.said["kind"] === "handoff", `${UNSETTLED} answered ${JSON.stringify(unsettled.said)}`);
  kit.note(`decider ${expected}: instant via exact; doctor ${JSON.stringify(decider)}; unsettled -> handoff (${String(unsettled.said["reason"])})`);
}

export async function e7(kit: Kit): Promise<void> {
  await deciderState(kit, { TANDEM_DECIDER_ENABLED: "true", TANDEM_DECIDER_ENDPOINTS: UNREACHABLE }, "down");
  await deciderState(kit, { TANDEM_DECIDER_ENABLED: "false" }, "disabled");
}
