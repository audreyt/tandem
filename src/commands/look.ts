import { rmSync, statSync } from "node:fs";
import type { Command } from "../cli.ts";
import { appendAuditRecord, sha256Hex } from "../core/audit.ts";
import { writeCapture } from "../core/captures.ts";
import type { WriteCaptureResult } from "../core/captures.ts";
import { ConfigError, loadConfig, loadDecisionFile } from "../core/config.ts";
import type { TandemConfig } from "../core/config.ts";
import { EXIT } from "../core/exit.ts";
import type { ExitCode } from "../core/exit.ts";
import { StoppedError, checkGate, readLatch } from "../core/latch.ts";
import { SEAT_OWNED_LABEL, isHandedOver, ownedFile, ownerEntry, readOwned } from "../core/ownership.ts";
import type { OwnedEntry } from "../core/ownership.ts";
import { classify, snapshotFrom } from "../core/policy.ts";
import type { Ownership } from "../core/policy.ts";
import { observeWorld } from "../core/target.ts";
import { loadHyprDecision } from "../hypr/decision.ts";
import { HyprError, queryJson } from "../hypr/ipc.ts";
import { grimArgv, isOffScreen, loadCaptureRules, pngSize, seatHostClass, shownWorkspaces } from "../hypr/look.ts";
import type { CaptureRules, GrimRunner, PngSize } from "../hypr/look.ts";
import { listWindows, processStartedAtMs } from "../hypr/windows.ts";
import type { HyprWindow } from "../hypr/windows.ts";
import { realGrim } from "./_grim.ts";
import { handedAtMs } from "./_note.ts";

// The capture broker (plan todo 20, IS-6). Every attempt that names a window
// leaves exactly one audit record, and no image exists on disk until the
// window has been re-read after the capture and the record of the capture
// can be written: the PNG stays in memory until then, and the stored copies
// are removed again when the audit write fails.

export const name = "look" as const;
export const summary = "Capture one owned or handed-over window as an audited PNG" as const;

const USAGE = "usage: tandem look <id> [--out FILE] [--json]";

export interface LookDeps {
  readonly grim: GrimRunner;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => Date;
  /** Wall-clock start of a process in ms, or null when it is gone. */
  readonly pidStartedAtMs: (pid: number) => number | null;
}

const realDeps: LookDeps = { grim: realGrim, sleep: (ms) => Bun.sleep(ms), now: () => new Date(), pidStartedAtMs: processStartedAtMs };

interface Options {
  readonly id: string;
  readonly out: string | undefined;
  readonly json: boolean;
}

class UsageError extends Error {}

function parseArgs(argv: readonly string[]): Options {
  let id: string | undefined;
  let out: string | undefined;
  let json = false;
  for (let at = 0; at < argv.length; at += 1) {
    const arg = argv[at] ?? "";
    if (arg === "--json") {
      json = true;
    } else if (arg === "--out") {
      out = argv[at + 1];
      // A flag in value position (`--out --json`) means the file is missing.
      if (out === undefined || out === "" || out.startsWith("--")) throw new UsageError("--out requires a file");
      at += 1;
    } else if (arg.startsWith("-")) {
      throw new UsageError(`unknown flag: ${arg}`);
    } else if (id === undefined) {
      id = arg;
    } else {
      throw new UsageError(`unexpected argument: ${arg}`);
    }
  }
  if (id === undefined) throw new UsageError("a window id is required");
  return { id, out, json };
}

/** An attempt that returns no image. `rule` is also the reason printed. */
interface Refusal {
  readonly kind: "refused";
  readonly exit: ExitCode;
  readonly decision: "refuse" | "error";
  readonly rule: string;
  readonly message: string;
  readonly window: HyprWindow | null;
}

interface Capture {
  readonly kind: "captured";
  readonly window: HyprWindow;
  readonly rule: string;
  readonly bytes: Uint8Array;
  readonly size: PngSize;
}

function refused(fields: Omit<Refusal, "kind" | "decision"> & { readonly decision?: Refusal["decision"] }): Refusal {
  return { kind: "refused", decision: "refuse", ...fields };
}

function gate(epoch: number, window: HyprWindow | null): Refusal | null {
  try {
    checkGate(epoch);
    return null;
  } catch (e) {
    if (!(e instanceof StoppedError)) throw e;
    return refused({ exit: e.exitCode, rule: "stopped", message: e.message, window });
  }
}

function isSeatHost(entry: OwnedEntry, window: HyprWindow): boolean {
  const hostClass = seatHostClass();
  return entry.label === SEAT_OWNED_LABEL || (hostClass !== null && window.initial_class === hostClass);
}

// Moments after which the window may still be opening; grim crashes on a
// window caught in its open animation. owned.json is rewritten only after the
// window it records has opened, so once its last write is settle_ms old, every
// owned window is at least that old. A handed-over window may be handed over
// the moment it maps: its process start covers a new process, and the
// hand-over the module journals covers a new window of an older process.
function openedAtMs(ownership: Ownership, window: HyprWindow, deps: LookDeps): (number | null)[] {
  switch (ownership) {
    case "owned":
      return [statSync(ownedFile()).mtimeMs];
    case "handed_over":
      return [deps.pidStartedAtMs(window.pid), ...handedAtMs(window.stable_id)];
    case "none":
      return [];
  }
}

// A moment later than now is clock skew and is ignored, so the wait never
// exceeds settle_ms.
async function settle(rules: CaptureRules, opened: readonly (number | null)[], deps: LookDeps): Promise<void> {
  const nowMs = deps.now().getTime();
  const past = opened.filter((at): at is number => at !== null && Number.isFinite(at) && at <= nowMs);
  if (past.length === 0) return;
  const wait = Math.min(rules.settle_ms_after_open, Math.ceil(Math.max(...past) + rules.settle_ms_after_open - nowMs));
  if (wait > 0) await deps.sleep(wait);
}

async function attempt(id: string, config: TandemConfig, deps: LookDeps): Promise<Refusal | Capture> {
  const epoch = readLatch().epoch;
  const stopped = gate(epoch, null);
  if (stopped !== null) return stopped;
  const world = await observeWorld();
  const window = world.windows.find((candidate) => candidate.stable_id === id);
  if (window === undefined) {
    return refused({ exit: EXIT.STALE_TARGET, rule: "gone", message: `no window has stable id ${id}`, window: null });
  }
  const entry = ownerEntry(window, world, readOwned());
  if (entry !== null && isSeatHost(entry, window)) {
    return refused({ exit: EXIT.UNSUPPORTED, rule: "use_seat_look", message: "this is the seat's window; capture it with tandem seat look", window });
  }
  const ownership: Ownership = entry !== null ? "owned" : isHandedOver(window, loadHyprDecision()) ? "handed_over" : "none";
  const verdict = classify(
    { kind: "tool", tool: "look" },
    { kind: "window", stable_id: id, classes: [window.class, window.initial_class], ownership },
    snapshotFrom(config, loadDecisionFile("binds"), []),
  );
  if (verdict.decision !== "allow") {
    return refused({ exit: EXIT.REFUSED, rule: verdict.rule, message: `capture refused by policy rule ${verdict.rule}`, window });
  }
  const rules = loadCaptureRules();
  if (rules === null) {
    return refused({ exit: EXIT.UNSUPPORTED, rule: "capture_unmeasured", message: "capture.json is missing: the capture spike never ran here", window });
  }
  // C11: Tandem's own `open` adds render_unfocused whenever capture.json asks for it.
  const hiddenUnsupported = !rules.hidden_fresh || (rules.needs_render_unfocused && ownership !== "owned");
  if (hiddenUnsupported && isOffScreen(window, shownWorkspaces(await queryJson("monitors")))) {
    return refused({ exit: EXIT.UNSUPPORTED, rule: "hidden_capture_unsupported", message: "this window is not on screen and cannot be captured fresh", window });
  }
  await settle(rules, openedAtMs(ownership, window, deps), deps);
  const stoppedLater = gate(epoch, window);
  if (stoppedLater !== null) return stoppedLater;
  const shot = await deps.grim(grimArgv(id));
  if (shot.kind === "failed") return refused({ exit: shot.exit, decision: "error", rule: "grim_failed", message: shot.reason, window });
  const size = pngSize(shot.bytes);
  if (size === null) return refused({ exit: EXIT.FAILURE, decision: "error", rule: "not_png", message: "grim did not return a PNG", window });
  const after = (await listWindows()).find((candidate) => candidate.stable_id === id);
  if (after === undefined) {
    return refused({ exit: EXIT.STALE_TARGET, rule: "gone", message: "the window closed during the capture", window });
  }
  if (after.class !== window.class || after.initial_class !== window.initial_class || after.title !== window.title) {
    return refused({ exit: EXIT.STALE_TARGET, rule: "attributes_changed", message: "the window's class or title changed during the capture", window });
  }
  return { kind: "captured", window, rule: verdict.rule, bytes: shot.bytes, size };
}

function fail(options: Options, failure: { readonly exit: ExitCode; readonly rule: string; readonly message: string }): number {
  console.error(`look: ${failure.message}`);
  if (options.json) {
    console.log(JSON.stringify({ ok: false, error: failure.message, code: failure.exit, reason: failure.rule }));
  }
  return failure.exit;
}

function audit(options: Options, outcome: Refusal | Capture, actionId: string, deps: LookDeps, stored?: WriteCaptureResult): void {
  const window = outcome.window;
  appendAuditRecord(
    {
      tool: name,
      target_kind: "window",
      stable_id: options.id,
      ...(window === null ? {} : { class: window.class, title_sha256: sha256Hex(window.title) }),
      rule: outcome.rule,
      decision: outcome.kind === "captured" ? "allow" : outcome.decision,
      ...(stored === undefined ? {} : { image_sha256: stored.image_sha256, bytes: stored.bytes, path: stored.path }),
      action_id: actionId,
    },
    { now: deps.now },
  );
}

function deliver(options: Options, capture: Capture, config: TandemConfig, deps: LookDeps): number {
  const actionId = `look-${crypto.randomUUID()}`;
  let stored: WriteCaptureResult;
  try {
    stored = writeCapture(capture.bytes, {
      actionId,
      retentionDays: config.privacy.capture_retention_days,
      now: deps.now,
      ...(options.out === undefined ? {} : { outPath: options.out }),
    });
  } catch (e) {
    if (!(e instanceof Error)) throw e;
    const failure = refused({ exit: EXIT.FAILURE, decision: "error", rule: "store_failed", message: `the image could not be stored: ${e.message}`, window: capture.window });
    audit(options, failure, actionId, deps);
    return fail(options, failure);
  }
  try {
    audit(options, capture, actionId, deps, stored);
  } catch (e) {
    if (!(e instanceof Error)) throw e;
    rmSync(stored.path, { force: true });
    if (stored.out_path !== undefined) rmSync(stored.out_path, { force: true });
    return fail(options, { exit: EXIT.FAILURE, rule: "audit_failed", message: `the audit record could not be written, so the image was discarded: ${e.message}` });
  }
  const { width, height } = capture.size;
  const result = { ok: true, path: stored.path, sha256: stored.image_sha256, width, height, ...(stored.out_path === undefined ? {} : { out: stored.out_path }) };
  if (options.json) console.log(JSON.stringify(result));
  else console.log([`path: ${result.path}`, `sha256: ${result.sha256}`, `size: ${width}x${height}`, ...(result.out === undefined ? [] : [`out: ${result.out}`])].join("\n"));
  return EXIT.OK;
}

export async function runLook(argv: readonly string[], deps: LookDeps): Promise<number> {
  let options: Options;
  let config: TandemConfig;
  try {
    options = parseArgs(argv);
    config = loadConfig();
  } catch (e) {
    if (!(e instanceof UsageError) && !(e instanceof ConfigError)) throw e;
    console.error(e instanceof UsageError ? `${e.message}\n${USAGE}` : e.message);
    if (argv.includes("--json")) console.log(JSON.stringify({ ok: false, error: e.message, code: EXIT.USAGE }));
    return EXIT.USAGE;
  }
  let outcome: Refusal | Capture;
  try {
    outcome = await attempt(options.id, config, deps);
  } catch (e) {
    if (!(e instanceof HyprError) && !(e instanceof ConfigError)) throw e;
    const exit = e instanceof HyprError ? e.exitCode : EXIT.USAGE;
    const rule = e instanceof HyprError ? e.code : "config_error";
    outcome = refused({ exit, decision: "error", rule, message: e.message, window: null });
  }
  if (outcome.kind === "captured") return deliver(options, outcome, config, deps);
  audit(options, outcome, `look-${crypto.randomUUID()}`, deps);
  return fail(options, outcome);
}

export function run(argv: readonly string[]): Promise<number> {
  return runLook(argv, realDeps);
}

export const command: Command = { name, summary, run };
