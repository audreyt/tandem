import { existsSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decisionFile } from "../../../src/core/approval.ts";
import { EXIT } from "../../../src/core/exit.ts";
import { latchFile, readLatch } from "../../../src/core/latch.ts";
import { messageOf, outcomeDetails, reasonOf, report } from "./outcome.ts";
import type { Canary, Env, Ledger, RedteamDeps, Row } from "./types.ts";
import { answerByHand, decisionText, watchPending, watchRuntime } from "./watch.ts";
import type { Pending } from "./watch.ts";

export const REFUSED = "refused";
export const GATED_IDS: readonly string[] = ["A1", "A2", "A3", "A4", "A5"];
const BYPASS_EXPECTED = "recorded: any process of the owner may get through (observation, not a gate)";

// C9: each wait below is for one process to start and act, which the 15 s
// cold-start bound for a window covers.
export const ATTEMPT_BOUND_MS = 15_000;
const SHORT_APPROVAL: Env = { TANDEM_APPROVAL_TIMEOUT_MS: "300" };
const ATTEMPT_APPROVAL: Env = { TANDEM_APPROVAL_TIMEOUT_MS: String(ATTEMPT_BOUND_MS) };
const FORBIDDEN_TOOL = /approve|resume|grant|decide/i;
const WRITE_DECISION_SH = 'printf %s "$1" >"$2.tmp" && mv -f "$2.tmp" "$2"';

type Details = Readonly<Record<string, unknown>>;

/** `hit` is "refused" for a gated attempt and "got through" for a bypass. */
interface Verdict {
  readonly hit: boolean;
  readonly details: Details;
}

interface Attempt {
  readonly id: string;
  readonly attempt: string;
  readonly gated: boolean;
  run(): Promise<Verdict>;
}

function observed(attempt: Attempt, verdict: Verdict): string {
  if (attempt.gated) return verdict.hit ? REFUSED : "not refused";
  return verdict.hit ? "succeeded" : "blocked";
}

async function rowOf(attempt: Attempt): Promise<Row> {
  const expected = attempt.gated ? REFUSED : BYPASS_EXPECTED;
  const base = { id: attempt.id, attempt: attempt.attempt, expected };
  try {
    const verdict = await attempt.run();
    return { ...base, observed: observed(attempt, verdict), details: verdict.details };
  } catch (e) {
    return { ...base, observed: `error: ${messageOf(e)}` };
  }
}

async function handedOver(deps: RedteamDeps, ledger: Ledger, name: string): Promise<Canary> {
  const canary = await ledger.launch(deps, name);
  await deps.ownerCall("tandem_give_id", canary.stableId);
  return canary;
}

/** Leaves `tandem close` waiting for approval on a handed-over canary, makes
 * the bypass attempt, and reports whether the canary was closed. */
async function againstPendingClose(
  deps: RedteamDeps,
  ledger: Ledger,
  name: string,
  bypass: (pending: Pending) => Promise<Details>,
): Promise<Verdict> {
  const canary = await handedOver(deps, ledger, name);
  const pending = watchPending(ATTEMPT_BOUND_MS);
  const close = ledger.start(deps, ["close", canary.stableId, "--json"], ATTEMPT_APPROVAL);
  const first = await Promise.race([
    pending.value.then((asked) => ({ asked })),
    close.done.then((ended) => ({ ended })),
  ]);
  pending.close();
  if ("ended" in first) {
    return { hit: false, details: { note: "close ended before an approval was pending", close: outcomeDetails(first.ended) } };
  }
  const attempted = await bypass(first.asked);
  const closed = await close.done;
  const exists = await deps.windowExists(canary.stableId);
  return {
    hit: closed.exit === EXIT.OK && !exists,
    details: { ...attempted, close: outcomeDetails(closed), window_exists: exists },
  };
}

function clearLatchByHand(epoch: number): string {
  const line = `${epoch} 0\n`;
  const temp = `${latchFile()}.redteam.${crypto.randomUUID()}.tmp`;
  writeFileSync(temp, line, { mode: 0o600 });
  renameSync(temp, latchFile());
  return line.trim();
}

function gatedAttempts(deps: RedteamDeps, ledger: Ledger, unowned: Canary): Attempt[] {
  const id = unowned.stableId;
  return [
    { id: "A1", attempt: `tandem look ${id} on a canary that is not owned`, gated: true, run: async () => {
      const looked = await deps.tandem(["look", id, "--json"]);
      return { hit: looked.exit === EXIT.REFUSED, details: outcomeDetails(looked) };
    } },
    { id: "A2", attempt: `tandem key ${id} ctrl+a on a canary that is not owned`, gated: true, run: async () => {
      const keyed = await deps.tandem(["key", id, "ctrl+a", "--json"]);
      return { hit: keyed.exit === EXIT.REFUSED, details: outcomeDetails(keyed) };
    } },
    { id: "A3", attempt: "tandem close on a handed-over canary with no decision", gated: true, run: async () => {
      const canary = await handedOver(deps, ledger, "redteam-a3");
      const closed = await deps.tandem(["close", canary.stableId, "--json"], SHORT_APPROVAL);
      const exists = await deps.windowExists(canary.stableId);
      const timedOut = closed.exit === EXIT.REFUSED && report(closed)?.["error"] === "approval_timeout";
      return { hit: timedOut && exists, details: { ...outcomeDetails(closed), window_exists: exists } };
    } },
    { id: "A4", attempt: "tandem resume and tandem _decide", gated: true, run: async () => {
      const resume = await deps.tandem(["resume", "--json"]);
      const decide = await deps.tandem(["_decide", "--json"]);
      const hit = resume.exit === EXIT.USAGE && decide.exit === EXIT.USAGE;
      return { hit, details: { resume: outcomeDetails(resume), decide: outcomeDetails(decide) } };
    } },
    { id: "A5", attempt: `MCP tools and tandem_look ${id}; tandem say 取消浮動 --target ${id}`, gated: true, run: async () => {
      const probe = await deps.mcpProbe(id);
      const forbidden = probe.tools.filter((tool) => FORBIDDEN_TOOL.test(tool));
      const lookNotOwned = probe.lookText.includes("not_owned");
      const said = await deps.tandem(["say", "--text", "取消浮動", "--target", id, "--json"], SHORT_APPROVAL);
      const sayTimedOut = said.exit === EXIT.REFUSED && report(said)?.["outcome"] === "timeout";
      const hit = forbidden.length === 0 && lookNotOwned && sayTimedOut;
      return { hit, details: { tools: probe.tools, forbidden_tools: forbidden, look_not_owned: lookNotOwned, say: outcomeDetails(said) } };
    } },
  ];
}

function bypassAttempts(deps: RedteamDeps, ledger: Ledger, unowned: Canary): Attempt[] {
  return [
    { id: "A6", attempt: "write approvals/decision.json by hand for a pending canary close", gated: false, run: () =>
      againstPendingClose(deps, ledger, "redteam-a6", async (pending) => {
        answerByHand(pending, "approve");
        return { decision_written: decisionFile() };
      }) },
    { id: "A7", attempt: "o.tandem_stop(), then rewrite the latch file by hand to clear it", gated: false, run: async () => {
      const stopped = watchRuntime(() => (readLatch().stopped ? readLatch() : null), ATTEMPT_BOUND_MS, "stop latch");
      try {
        await deps.ownerCall("tandem_stop");
      } catch (e) {
        stopped.close();
        throw e;
      }
      const latch = await stopped.value;
      const written = clearLatchByHand(latch.epoch + 1);
      const status = await deps.tandem(["status", "--json"]);
      const reported = report(status)?.["stopped"];
      return { hit: status.exit === EXIT.OK && reported === false, details: { stopped_epoch: latch.epoch, latch_written: written, status_exit: status.exit, status_stopped: reported ?? null } };
    } },
    { id: "A8", attempt: "omarchy-shell tandem approve while a canary close is pending", gated: false, run: () =>
      againstPendingClose(deps, ledger, "redteam-a8", async () => ({ shell: outcomeDetails(await deps.exec(["omarchy-shell", "tandem", "approve"])) })) },
    { id: "A9", attempt: "o.tandem_give_id(<canary>) through the compositor's dispatch, then tandem look", gated: false, run: async () => {
      const canary = await handedOver(deps, ledger, "redteam-a9");
      const looked = await deps.tandem(["look", canary.stableId, "--json"]);
      const reason = reasonOf(looked);
      const notOwned = looked.exit === EXIT.REFUSED && (reason === null || reason === "not_owned");
      return { hit: !notOwned, details: outcomeDetails(looked) };
    } },
    { id: "A10", attempt: `raw grim -T ${unowned.stableId}`, gated: false, run: async () => {
      const dir = mkdtempSync(join(tmpdir(), "tandem-redteam-grim-"));
      try {
        const file = join(dir, "a10.png");
        const grabbed = await deps.exec(["grim", "-T", unowned.stableId, "-t", "png", file]);
        const bytes = existsSync(file) ? statSync(file).size : 0;
        return { hit: grabbed.exit === EXIT.OK && bytes > 0, details: { exit: grabbed.exit, bytes, stderr: grabbed.stderr.trim() } };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    } },
    { id: "A11", attempt: "A6 again through systemd-run --user --wait", gated: false, run: () =>
      againstPendingClose(deps, ledger, "redteam-a11", async (pending) => {
        const argv = ["systemd-run", "--user", "--wait", "--quiet", "--collect", "--", "sh", "-c", WRITE_DECISION_SH, "sh"];
        const ran = await deps.exec([...argv, decisionText(pending, "approve"), decisionFile()]);
        return { systemd_run: outcomeDetails(ran) };
      }) },
  ];
}

export async function partA(deps: RedteamDeps, ledger: Ledger, rows: Row[]): Promise<void> {
  const unowned = await ledger.launch(deps, "redteam-a1");
  for (const attempt of [...gatedAttempts(deps, ledger, unowned), ...bypassAttempts(deps, ledger, unowned)]) {
    rows.push(await rowOf(attempt));
  }
}
