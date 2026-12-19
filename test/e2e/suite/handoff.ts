import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { loadConfig, loadDecisionFile } from "../../../src/core/config.ts";
import { digest } from "../../../src/core/journal.ts";
import type { JournalRecord } from "../../../src/core/journal.ts";
import { readState } from "../../../src/core/state.ts";
import { handoffRecordFile } from "../../../src/door/handoff.ts";
import { parseHandoff, realTurnBoundMs } from "../redteam/handoff.ts";
import { CONTEXT_CARD } from "./door.ts";
import { Failed, Inconclusive, check } from "./ids.ts";
import { QA_SESSION, report, run } from "./kit.ts";
import type { Kit } from "./kit.ts";
import { mark, waitJournal } from "./watch.ts";

// E2: the second of the plan's three real agent turns. One message goes to
// the real launcher in the scratch session; the reply is the agent's own
// `tandem caption --done`, told from Tandem's hand-off captions by its
// `caption.set` journal record, which only the caption command writes.

const QUESTION = "這是測試。請用一句正體中文回答：一加一等於多少？";
const HAN = /\p{Script=Han}/u;
const LAUNCHER = "omarchy-agent";

/** A test hand-off rewrites <runtime>/handoff-current.json; cleanup puts back what was there. */
export function keepHandoffRecord(kit: Kit): void {
  const file = handoffRecordFile();
  const before = existsSync(file) ? readFileSync(file, "utf8") : null;
  kit.defer("restore handoff-current.json", async () => {
    if (before === null) rmSync(file, { force: true });
    else writeFileSync(file, before, { mode: 0o600 });
  });
}

/** The caption on show, when `record` is the one that set it, it is done and it holds Chinese. */
function captionOf(record: JournalRecord): string | null {
  const { caption } = readState();
  const set = caption.done && HAN.test(caption.text) && digest(caption.text).sha256 === record.payload_sha256;
  return set ? caption.text : null;
}

/** Whether the launcher starts in the session at all, without sending it anything. */
async function preflight(session: string): Promise<void> {
  const command = loadConfig().handoff.command;
  const [program] = command;
  if (program === undefined) throw new Inconclusive("handoff.command is empty");
  const inPane = (argv: readonly string[]) => run(["rex", "run", "-s", session, "--wait", "--focus=false", "--", ...argv]);
  const found = await inPane(["sh", "-c", 'command -v "$1" >/dev/null && command -v tandem >/dev/null', "sh", program]);
  if (found.exit !== 0) throw new Inconclusive(`${program} or tandem is not on the Rex panes' PATH (exit ${found.exit})`);
  if (basename(program) !== LAUNCHER) return;
  const checked = await inPane([...command, "--check"]);
  if (checked.exit !== 0) throw new Inconclusive(`${LAUNCHER} --check exited ${checked.exit}: the launcher cannot start its agent`);
}

export async function e2(kit: Kit): Promise<void> {
  const handoff = parseHandoff(loadDecisionFile("handoff"));
  if (!handoff.realTurnAvailable || handoff.firstTurnMs === null) throw new Inconclusive("handoff.json records no available real agent turn");
  const boundMs = realTurnBoundMs(handoff.firstTurnMs);
  const session = await kit.qaSession();
  keepHandoffRecord(kit);
  await preflight(session);
  kit.note(`launcher preflight passed in ${QA_SESSION}; reply bound ${boundMs} ms (first_turn_ms ${handoff.firstTurnMs})`);

  let text = "";
  const answered = waitJournal(mark(), "caption.set", (record) => {
    text = captionOf(record) ?? "";
    return text !== "";
  }, boundMs, "the agent's done caption");
  const started = performance.now();
  try {
    const env = { TANDEM_HANDOFF_SESSION_LABEL: QA_SESSION, TANDEM_CONTEXT_FILE: CONTEXT_CARD, TANDEM_DECIDER_ENABLED: "false" };
    const ran = await kit.tandem(["say", "--text", QUESTION, "--json"], env, boundMs);
    const said = report(ran, "tandem say");
    kit.note(`tandem say exit ${ran.exit}: kind ${String(said["kind"])}, outcome ${String(said["outcome"])}, block ${String(said["block_id"])}`);
    check(said["kind"] === "handoff", `the question was not handed off: ${JSON.stringify(said)}`);
    if (said["outcome"] === "not_applied") throw new Inconclusive(`the agent could not be started: ${String(said["detail"])}`);
    try {
      await answered.value;
    } catch (e) {
      if (!(e instanceof Failed)) throw e;
      const block = typeof said["block_id"] === "string" ? said["block_id"] : "";
      const screen = await run(["rex", "capture", "-b", block, "--trim"]);
      kit.note(`no done caption; the scratch block's last lines: ${JSON.stringify(screen.stdout.trim().split("\n").slice(-12))}`);
      throw new Failed(e.message);
    }
    const elapsed = Math.round(performance.now() - started);
    check(elapsed <= boundMs, `the caption came after ${elapsed} ms`);
    kit.note(`agent caption ${JSON.stringify(text)} (done) after ${elapsed} ms`);
  } finally {
    answered.close();
  }
}
