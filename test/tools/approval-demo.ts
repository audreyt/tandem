import { mkdtempSync, renameSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PAYLOAD_MAX_CHARS, approvalsDir, decisionFile, request } from "../../src/core/approval.ts";
import { EXIT } from "../../src/core/exit.ts";
import { digest, readJournal } from "../../src/core/journal.ts";
import { stop } from "../../src/core/latch.ts";
import { ensureRuntimeDir } from "../../src/core/paths.ts";
import { readState } from "../../src/core/state.ts";
import type { TandemState } from "../../src/core/state.ts";

// Plays one approval request and the owner's side of it:
//   bun run test/tools/approval-demo.ts <approve|deny|none|wrong-hash|stop|long>
// It requests, awaits `pending_approval` in state.json through a file watch,
// then answers the way the shell plugin does. stdout carries the outcome
// (`approved`, `denied`, `timeout`); stderr carries the refusal and the
// approval records of the journal. Exit 0 approved, 4 denied, timed out or
// payload too long, 6 stopped, 8 busy. The timeout is the configured one
// (TANDEM_APPROVAL_TIMEOUT_MS). Without TANDEM_RUNTIME_DIR and
// TANDEM_STATE_DIR it works in a scratch directory that it removes.

const MODES = ["approve", "deny", "none", "wrong-hash", "stop", "long"] as const;
type Mode = (typeof MODES)[number];
type Pending = NonNullable<TandemState["pending_approval"]>;

/** Puts `text` at decision.json the way the shell plugin writes it: a
 * complete file renamed into place. */
export function putDecision(text: string): void {
  const temp = join(approvalsDir(), `decision.json.${crypto.randomUUID()}.tmp`);
  writeFileSync(temp, text, { mode: 0o600 });
  renameSync(temp, decisionFile());
}

/** Watches state.json for the pending approval `id`. The watch is in place
 * before the first read, so the request may be started right after. */
export function watchPending(id: string): { readonly seen: Promise<Pending>; close(): void } {
  const watcher = watch(ensureRuntimeDir());
  const seen = new Promise<Pending>((resolve, reject) => {
    const check = (): void => {
      try {
        const pending = readState().pending_approval;
        if (pending?.id === id) resolve(pending);
      } catch (e) {
        reject(e);
      }
    };
    watcher.on("change", check);
    watcher.on("error", reject);
    check();
  });
  return { seen, close: () => watcher.close() };
}

function answer(mode: Mode, shown: Pending): void {
  const decision = { id: shown.id, decision: "approve", payload_sha256: shown.payload_sha256, epoch: shown.epoch };
  switch (mode) {
    case "approve":
      return putDecision(JSON.stringify(decision));
    case "deny":
      return putDecision(JSON.stringify({ ...decision, decision: "deny" }));
    case "wrong-hash":
      return putDecision(JSON.stringify({ ...decision, payload_sha256: digest("another payload").sha256 }));
    case "stop":
      return void stop();
    case "none":
    case "long":
      return;
  }
}

function exitCodeOf(e: unknown): number | null {
  if (!(e instanceof Error) || !("exitCode" in e)) return null;
  return typeof e.exitCode === "number" ? e.exitCode : null;
}

async function run(mode: Mode): Promise<number> {
  const payload = mode === "long" ? "x".repeat(PAYLOAD_MAX_CHARS + 1) : 'close org.tandem.fixture "tandem-fixture-demo"';
  const asked = {
    action_id: `demo-${crypto.randomUUID()}`,
    summary: "Close the demo fixture window",
    payload_text: payload,
    payload_sha256: digest(payload).sha256,
  };
  const pending = watchPending(asked.action_id);
  const answered = pending.seen.then((shown) => answer(mode, shown));
  try {
    const outcome = await request(asked, { owner: "approval-demo" });
    await answered;
    console.log(outcome);
    return outcome === "approved" ? EXIT.OK : EXIT.REFUSED;
  } catch (e) {
    const code = exitCodeOf(e);
    if (code === null || !(e instanceof Error)) throw e;
    console.error(e.message);
    return code;
  } finally {
    pending.close();
    const records = readJournal().filter((entry) => entry.kind.startsWith("approval."));
    console.error(`journal: ${records.map((entry) => [entry.kind, entry.outcome].filter(Boolean).join("=")).join(" ")}`);
  }
}

async function main(args: readonly string[]): Promise<number> {
  const mode = MODES.find((name) => name === (args[0] ?? "none"));
  if (mode === undefined || args.length > 1) {
    console.error(`usage: bun run test/tools/approval-demo.ts [${MODES.join("|")}]`);
    return EXIT.USAGE;
  }
  let scratch: string | null = null;
  for (const [name, leaf] of [["TANDEM_RUNTIME_DIR", "runtime"], ["TANDEM_STATE_DIR", "state"]] as const) {
    if ((process.env[name] ?? "") !== "") continue;
    scratch ??= mkdtempSync(join(tmpdir(), "tandem-approval-demo-"));
    process.env[name] = join(scratch, leaf);
  }
  try {
    return await run(mode);
  } finally {
    if (scratch !== null) rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
