import type { Command } from "../cli.ts";
import { ApprovalRequestError, request as requestApproval } from "../core/approval.ts";
import { ConfigError, loadConfig, loadDecisionFile } from "../core/config.ts";
import { EXIT } from "../core/exit.ts";
import type { ExitCode } from "../core/exit.ts";
import { DISPATCHING, appendJournal, digest, readJournal } from "../core/journal.ts";
import type { JournalRecord } from "../core/journal.ts";
import { StoppedError, checkGate, readLatch } from "../core/latch.ts";
import type { Latch } from "../core/latch.ts";
import { BusyError, acquireLock } from "../core/lock.ts";
import { isHandedOver, ownerEntry, readOwned } from "../core/ownership.ts";
import { classify, snapshotFrom } from "../core/policy.ts";
import type { Ownership } from "../core/policy.ts";
import { mintRef, observeWorld } from "../core/target.ts";
import type { WindowRef } from "../core/target.ts";
import { loadHyprDecision } from "../hypr/decision.ts";
import { runInCompositor } from "../hypr/dispatch.ts";
import type { CompositorResult } from "../hypr/dispatch.ts";
import { HyprError } from "../hypr/ipc.ts";
import { QUIET_REFUSALS, SENT, characterStroke, chordName, keyLua, loadKeySupport, parseChord, supports } from "../hypr/key.ts";
import type { KeyLuaOptions, KeyStroke, KeyUnit } from "../hypr/key.ts";
import type { HyprWindow } from "../hypr/windows.ts";
import { wasNotSent } from "./_attempt.ts";
import { UsageError, takeValue } from "./_window.ts";

export const name = "key" as const;
export const summary = "Send one chord or typed text to an owned or handed-over window" as const;

const USAGE = 'usage: tandem key <stable_id> <chord> [--json] | tandem key <stable_id> --text "<string>" [--json]';
export const TEXT_MAX = 200;

type KeyRequest =
  | { readonly stableId: string; readonly mode: "chord"; readonly chord: string; readonly stroke: KeyStroke }
  | { readonly stableId: string; readonly mode: "text"; readonly text: string };

export interface KeyOutcome {
  readonly exit: ExitCode;
  readonly error: string | null;
  readonly sent: number;
}

function parseArgs(argv: readonly string[]): { readonly request: KeyRequest; readonly json: boolean } {
  let json = false;
  let text: string | undefined;
  const words: string[] = [];
  const rest = [...argv];
  for (let arg = rest.shift(); arg !== undefined; arg = rest.shift()) {
    if (arg === "--json") json = true;
    else if (arg === "--text") {
      if (text !== undefined) throw new UsageError("--text given twice");
      text = takeValue(rest, arg);
    } else if (arg.startsWith("-")) throw new UsageError(`unknown flag: ${arg}`);
    else words.push(arg);
  }
  const [stableId, chord, ...extra] = words;
  if (stableId === undefined) throw new UsageError("a window stable_id is required");
  if (extra.length > 0) throw new UsageError(`unexpected argument: ${extra[0]}`);
  if (text !== undefined) {
    if (chord !== undefined) throw new UsageError("give a chord or --text, not both");
    const length = [...text].length;
    if (length === 0) throw new UsageError("--text is empty");
    if (length > TEXT_MAX) throw new UsageError(`--text is ${length} characters; the limit is ${TEXT_MAX}`);
    return { request: { stableId, mode: "text", text }, json };
  }
  if (chord === undefined) throw new UsageError("a chord or --text is required");
  const stroke = parseChord(chord);
  if (stroke === null) throw new UsageError(`not a chord: ${chord}`);
  return { request: { stableId, mode: "chord", chord, stroke }, json };
}

function keyUnits(request: KeyRequest): KeyUnit[] | null {
  if (request.mode === "chord") return [{ kind: "shortcut", stroke: request.stroke }];
  const units: KeyUnit[] = [];
  for (const character of request.text) {
    const stroke = characterStroke(character);
    if (stroke === null) return null;
    units.push({ kind: "character", stroke });
  }
  return units;
}

/** Handed-over windows of this instance that already received a key: each
 * such key was sent only after the owner approved the first one. */
function keyedWindows(instance: string, records: readonly JournalRecord[]): string[] {
  return records.flatMap((record) => {
    const target = record.target;
    const keyed =
      record.kind === "action.applied" && record.tool === "key" && typeof target === "object" &&
      target["instance"] === instance && target["ownership"] === "handed_over";
    return keyed ? [String(target["stable_id"])] : [];
  });
}

function ownershipOf(window: HyprWindow, world: Parameters<typeof ownerEntry>[1]): Ownership {
  if (ownerEntry(window, world, readOwned()) !== null) return "owned";
  return isHandedOver(window, loadHyprDecision()) ? "handed_over" : "none";
}

class KeyAttempt {
  private readonly taskId = crypto.randomUUID();
  private readonly latch: Latch = readLatch();
  private readonly payloadSha256: string;
  private target: Readonly<Record<string, string | number>> | undefined;
  private sent = 0;

  constructor(private readonly request: KeyRequest) {
    this.payloadSha256 = digest(request.mode === "chord" ? request.chord : request.text).sha256;
  }

  private record(kind: string, outcome: string | null, actionId: string | null = null): void {
    appendJournal({
      kind,
      ctl_epoch: this.latch.epoch,
      task_id: this.taskId,
      tool: "key",
      payload_sha256: this.payloadSha256,
      ...(outcome === null ? {} : { outcome }),
      ...(actionId === null ? {} : { action_id: actionId }),
      ...(this.target === undefined ? {} : { target: this.target }),
    });
  }

  refuse(exit: ExitCode, error: string): KeyOutcome {
    this.record("action.refused", error);
    return { exit, error, sent: this.sent };
  }

  async run(): Promise<KeyOutcome> {
    if (this.latch.stopped) return this.refuse(EXIT.STOPPED, "stopped");
    const support = loadKeySupport();
    if (support.focus_swap_visible === "unmeasured") return this.refuse(EXIT.UNSUPPORTED, "host_keys_unavailable");
    const units = keyUnits(this.request);
    if (units === null) return this.refuse(EXIT.UNSUPPORTED, "unsupported_character");
    const config = loadConfig();
    const world = await observeWorld();
    const window = world.windows.find((candidate) => candidate.stable_id === this.request.stableId);
    const ref = window === undefined ? null : mintRef(window, world);
    if (window === undefined || ref === null) return this.refuse(EXIT.STALE_TARGET, "stale_target");
    const ownership = ownershipOf(window, world);
    this.target = { instance: ref.instance, stable_id: ref.stable_id, pid: ref.fingerprint.pid, initial_class: window.initial_class, ownership };

    const lock = acquireLock(`window:${ref.stable_id}`, "tandem key");
    try {
      const verdict = classify(
        { kind: "key", chords: units.map((unit) => chordName(unit.stroke)) },
        { kind: "window", stable_id: ref.stable_id, classes: [window.class, window.initial_class], ownership },
        snapshotFrom(config, loadDecisionFile("binds"), keyedWindows(ref.instance, readJournal())),
      );
      if (verdict.decision === "deny") return this.refuse(EXIT.REFUSED, verdict.rule);
      if (!supports(support, window.initial_class, this.request.mode === "chord" ? "shortcut" : "text")) {
        return this.refuse(EXIT.UNSUPPORTED, "unsupported_toolkit");
      }
      if (verdict.decision === "confirm") {
        const outcome = await this.approve(window);
        if (outcome !== "approved") return this.refuse(EXIT.REFUSED, outcome === "denied" ? "denied" : "approval_timeout");
      }
      const options: KeyLuaOptions = {
        quietS: support.focus_swap_visible ? config.key.quiet_s : null,
        markSending: loadHyprDecision().key_event.fires_for_synthetic,
      };
      for (const unit of units) {
        const failed = await this.sendOne(unit, ref, options);
        if (failed !== null) return failed;
      }
      return { exit: EXIT.OK, error: null, sent: this.sent };
    } finally {
      lock.release();
    }
  }

  private approve(window: HyprWindow): ReturnType<typeof requestApproval> {
    const where = `${window.initial_class} ${window.stable_id}`;
    const payload = this.request.mode === "chord" ? `key ${this.request.chord} to ${where}` : `type into ${where}: ${this.request.text}`;
    return requestApproval(
      { action_id: this.taskId, summary: "Tandem wants to send keys", payload_text: payload, payload_sha256: digest(payload).sha256 },
      { owner: "tandem key" },
    );
  }

  /** C7 for one key: journal, latch, one compositor call, terminal record.
   * Returns null when the key was sent, the outcome to end with otherwise. */
  private async sendOne(unit: KeyUnit, ref: WindowRef, options: KeyLuaOptions): Promise<KeyOutcome | null> {
    const actionId = crypto.randomUUID();
    this.record(DISPATCHING, null, actionId);
    const end = (kind: string, exit: ExitCode, error: string): KeyOutcome => {
      this.record(kind, error, actionId);
      return { exit, error, sent: this.sent };
    };
    try {
      checkGate(this.latch.epoch);
    } catch (e) {
      if (!(e instanceof StoppedError)) throw e;
      return end("action.not_applied", EXIT.STOPPED, "stopped");
    }
    let result: CompositorResult;
    try {
      result = await runInCompositor(keyLua(unit, options), { result: true, target: ref });
    } catch (e) {
      if (!(e instanceof HyprError)) throw e;
      return end(wasNotSent(e) ? "action.not_applied" : "action.unknown", e.exitCode, e.code);
    }
    switch (result.status) {
      case "stale":
        return end("action.not_applied", EXIT.STALE_TARGET, "stale_target");
      case "error":
        return end("action.unknown", EXIT.UNKNOWN_EFFECT, "unknown_effect");
      case "ok": {
        if (result.value === SENT) {
          this.sent += 1;
          this.record("action.applied", SENT, actionId);
          return null;
        }
        const refusal = QUIET_REFUSALS.find((token) => token === result.value);
        if (refusal === undefined) return end("action.unknown", EXIT.UNKNOWN_EFFECT, "unknown_effect");
        return end("action.not_applied", refusal === "owner_typing" ? EXIT.BUSY : EXIT.UNSUPPORTED, refusal);
      }
    }
  }
}

function knownFailure(e: unknown): { readonly exit: ExitCode; readonly error: string } | null {
  if (e instanceof BusyError) return { exit: e.exitCode, error: "busy" };
  if (e instanceof StoppedError) return { exit: e.exitCode, error: "stopped" };
  if (e instanceof ApprovalRequestError) return { exit: e.exitCode, error: e.code };
  if (e instanceof HyprError) return { exit: e.exitCode, error: e.code };
  if (e instanceof ConfigError) return { exit: EXIT.USAGE, error: "invalid_config" };
  return null;
}

export async function sendKeys(request: KeyRequest): Promise<KeyOutcome> {
  const attempt = new KeyAttempt(request);
  try {
    return await attempt.run();
  } catch (e) {
    const known = knownFailure(e);
    if (known === null) throw e;
    if (e instanceof Error) console.error(e.message);
    return attempt.refuse(known.exit, known.error);
  }
}

export async function run(argv: readonly string[]): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    console.error(`${e.message}\n${USAGE}`);
    if (argv.includes("--json")) console.log(JSON.stringify({ ok: false, error: "usage", code: EXIT.USAGE }));
    return EXIT.USAGE;
  }
  const { request, json } = parsed;
  const outcome = await sendKeys(request);
  if (outcome.error === null) {
    if (json) console.log(JSON.stringify({ ok: true, stable_id: request.stableId, mode: request.mode, sent: outcome.sent }));
    else console.log(`key: sent ${outcome.sent} key(s) to ${request.stableId}`);
  } else {
    console.error(`key: ${outcome.error}`);
    if (json) console.log(JSON.stringify({ ok: false, error: outcome.error, code: outcome.exit, sent: outcome.sent }));
  }
  return outcome.exit;
}

export const command: Command = { name, summary, run };
