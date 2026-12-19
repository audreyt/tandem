import { request } from "../core/approval.ts";
import { loadConfig, loadDecisionFile } from "../core/config.ts";
import type { TandemConfig } from "../core/config.ts";
import { EXIT } from "../core/exit.ts";
import { DISPATCHING, appendJournal, digest } from "../core/journal.ts";
import type { JournalEvent } from "../core/journal.ts";
import { StoppedError, checkGate, readLatch } from "../core/latch.ts";
import { acquireLock } from "../core/lock.ts";
import { isHandedOver, ownerEntry, readOwned } from "../core/ownership.ts";
import { snapshotFrom } from "../core/policy.ts";
import type { Origin, Ownership } from "../core/policy.ts";
import { StateError, updateState } from "../core/state.ts";
import type { TandemState } from "../core/state.ts";
import { mintRef, observeWorld } from "../core/target.ts";
import { createTiming } from "../core/timing.ts";
import type { Timing } from "../core/timing.ts";
import type { WindowRef } from "../core/target.ts";
import { installedThemes, loadCatalog } from "./catalog.ts";
import { cardFromFile, shapeOf, snapshot } from "./context.ts";
import type { Card, ContextShape, PinnedWindow } from "./context.ts";
import { handOff, loadMechanics, realRex } from "./handoff.ts";
import type { BlockUse, HandoffResult } from "./handoff.ts";
import { deciderFrom } from "./decider.ts";
import { decideWithDecider, instantLists, windowVerbIn } from "./instant.ts";
import type { Decision, DoorContext } from "./instant.ts";
import { loadPhrases, matchPhrase } from "./phrases.ts";
import type { WindowVerb } from "./verbs.ts";
import { loadHyprDecision } from "../hypr/decision.ts";
import { escapeLuaString, luaInteger, runInCompositor } from "../hypr/dispatch.ts";
import { HyprError, queryJson } from "../hypr/ipc.ts";
import { parseWindows } from "../hypr/windows.ts";
import type { HyprWindow } from "../hypr/windows.ts";

const TOOL_NAME = "say" as const;
const STOPPED_CAPTION = "已停止";
const HANDING_CAPTION = "正在交給代理";
export const HANDED_CAPTION = "已交給代理";
const NOT_HANDED_CAPTION = "無法交給代理";
const UNCONFIRMED_CAPTION = "無法確認已交給代理";

export interface SayRequest {
  readonly text: string;
  /** Stable id of the window the utterance is about; the active window when absent. */
  readonly target?: string;
  readonly origin: Origin;
  readonly dryRun: boolean;
  /** With a dry run, also print the whole context card of a hand-off. */
  readonly printContext?: boolean;
  /** The window and card taken when the utterance ended, when the caller
   * (`tandem listen`) took them before transcribing; `say` then pins and
   * reads nothing itself. */
  readonly release?: Release;
  /** Monotonic nanoseconds of the moment the utterance ended, when the
   * caller (`tandem listen`) took it at the key release; now when absent. */
  readonly intentNs?: bigint;
}

type Instant = Extract<Decision, { readonly kind: "instant" }>;
type Handoff = Extract<Decision, { readonly kind: "handoff" }>;

export type SayReport =
  | { readonly ok: false; readonly error: string; readonly code: number }
  | (Decision & {
      readonly ok: boolean;
      readonly dry_run: boolean;
      readonly outcome?: string;
      readonly exit_code?: number;
      readonly context_shape?: ContextShape;
      readonly context?: Card;
      readonly utterance_id?: string;
      readonly session_id?: string;
      readonly block_id?: string;
      readonly block?: BlockUse;
      readonly detail?: string;
    });

export interface SayResult {
  readonly code: number;
  readonly report: SayReport;
}

export interface Pinned {
  readonly ref: WindowRef;
  readonly window: HyprWindow;
  readonly ownership: Ownership;
}

/** What the owner was looking at when her utterance ended: the pinned
 * window (null when none is active) and the context card taken for it. */
export interface Release {
  readonly pinned: Pinned | null;
  readonly card: Card;
}

interface Done {
  readonly code: number;
  readonly outcome: "applied" | "failed" | "stale";
  readonly exit_code?: number;
}

function failure(error: string, code: number): SayResult {
  return { code, report: { ok: false, error, code } };
}

/** Shows a caption, and moves to `phase` when one is given. What `say`
 * reports does not depend on the state file, so a failure to write it is
 * only a diagnostic. */
async function show(text: string, done: boolean, phase?: TandemState["phase"]): Promise<void> {
  try {
    await updateState((state) => ({
      ...state,
      ...(phase === undefined ? {} : { phase }),
      caption: { text, ts: new Date().toISOString(), done },
    }));
  } catch (e) {
    if (!(e instanceof StateError)) throw e;
    console.error(`say: the caption was not shown: ${e.message}`);
  }
}

async function stopped(): Promise<SayResult> {
  await show(STOPPED_CAPTION, true);
  return failure("stopped", EXIT.STOPPED);
}

async function activeStableId(): Promise<string | undefined> {
  const reply = await queryJson("activewindow");
  if (typeof reply !== "object" || reply === null || Object.keys(reply).length === 0) return undefined;
  return parseWindows([reply])[0]?.stable_id;
}

/** A reference to the window the utterance is about, with its standing.
 * `stale` when that window is already gone; null when no window is active. */
async function pin(stableId: string | undefined): Promise<Pinned | "stale" | null> {
  const id = stableId ?? (await activeStableId());
  if (id === undefined) return null;
  const world = await observeWorld();
  const window = world.windows.find((candidate) => candidate.stable_id === id);
  const ref = window === undefined ? null : mintRef(window, world);
  if (window === undefined || ref === null) return "stale";
  const owned = ownerEntry(window, world, readOwned()) !== null;
  return { ref, window, ownership: owned ? "owned" : isHandedOver(window, loadHyprDecision()) ? "handed_over" : "none" };
}

/** The window the utterance is about, for a card. A compositor that cannot
 * be asked leaves the card without a window rather than stopping the hand-off. */
async function pinForCard(stableId: string | undefined): Promise<Pinned | "stale" | null> {
  try {
    return await pin(stableId);
  } catch (e) {
    if (!(e instanceof HyprError)) throw e;
    console.error(`say: the context card has no window: ${e.code}`);
    return null;
  }
}

function cardWindow(pinned: Pinned | null): PinnedWindow | null {
  return pinned === null ? null : { window: pinned.window, handed: pinned.ownership === "handed_over" };
}

/** The card for `pinned`, taken now: the fixture file when `context.file`
 * is set, else one read of the desktop. */
async function takeCard(pinned: Pinned | null, config: TandemConfig): Promise<Card> {
  if (config.context.file !== "") return cardFromFile(config.context.file);
  return snapshot(cardWindow(pinned), { rex: realRex(), config, mechanics: loadMechanics() });
}

/** Pins the window (`stableId`, or the active one) and takes its context
 * card at once, for a caller that has something slow to do before `say`.
 * `stale` when that window is already gone. */
export async function release(stableId: string | undefined): Promise<Release | "stale"> {
  const config = loadConfig();
  const pinned = await pinForCard(stableId);
  if (pinned === "stale") return "stale";
  return { pinned, card: await takeCard(pinned, config) };
}

function deliveryCaption(result: HandoffResult): string {
  if (result.report.outcome === "delivered") return HANDED_CAPTION;
  return result.report.outcome === "unknown" ? UNCONFIRMED_CAPTION : NOT_HANDED_CAPTION;
}

/** The hand-off path: the card is taken for the pinned window at once and
 * held until the message is built. A dry run shows only the card's shape
 * (and the card itself with --print-context), never its title or pane text. */
async function handOffUtterance(asked: SayRequest, decision: Handoff, config: TandemConfig, epoch: number): Promise<SayResult> {
  const mechanics = loadMechanics();
  const rex = realRex();
  let card: Card;
  if (asked.release !== undefined) card = asked.release.card;
  else if (config.context.file !== "") card = cardFromFile(config.context.file);
  else {
    const pinned = await pinForCard(asked.target);
    if (pinned === "stale") return failure("stale_target", EXIT.STALE_TARGET);
    card = await snapshot(cardWindow(pinned), { rex, config, mechanics });
  }
  const shown = {
    ok: true,
    dry_run: asked.dryRun,
    ...decision,
    context_shape: shapeOf(card),
    ...(asked.printContext === true ? { context: card } : {}),
  };
  if (asked.dryRun) return { code: EXIT.OK, report: shown };
  if (mechanics === null) {
    await show(NOT_HANDED_CAPTION, true, "idle");
    return failure("handoff_unmeasured", EXIT.UNSUPPORTED);
  }
  await show(HANDING_CAPTION, false, "busy");
  let result: HandoffResult;
  try {
    result = await handOff(asked.text, card, epoch, { rex, config, mechanics });
  } catch (e) {
    await show(NOT_HANDED_CAPTION, true, "idle");
    throw e;
  }
  await show(deliveryCaption(result), true, "idle");
  return { code: result.code, report: { ...shown, ...result.report, ok: result.code === EXIT.OK } };
}

const FULLSCREEN_ACTION: Readonly<Record<string, string>> = { on: "set", off: "unset", toggle: "toggle" };

// `target` is the window the assertion of runInCompositor found. A workspace
// change goes through Omarchy's own o.workspaces.focus, the function behind
// the owner's workspace keys, which knows the workspaces of each monitor.
function verbLua(verb: WindowVerb, arg: string | undefined): string {
  const window = `window = "address:" .. target.address`;
  switch (verb) {
    case "workspace":
      return `hl.dispatch(o.workspaces.focus(${luaInteger(Number(arg))}))`;
    case "fullscreen": {
      const action = FULLSCREEN_ACTION[arg ?? ""];
      if (action === undefined) throw new HyprError("invalid_lua", `no fullscreen action for ${JSON.stringify(arg)}`);
      return `hl.dispatch(hl.dsp.window.fullscreen({ mode = "fullscreen", action = ${escapeLuaString(action)}, ${window} }))`;
    }
    case "float":
      return `hl.dispatch(hl.dsp.window.float({ action = ${escapeLuaString(arg ?? "")}, ${window} }))`;
    case "close":
      return `hl.dispatch(hl.dsp.window.close({ ${window} }))`;
  }
}

async function start(argv: readonly string[]): Promise<Done> {
  let status: number;
  try {
    status = await Bun.spawn([...argv], { stdin: "ignore", stdout: "ignore", stderr: "inherit", env: { ...process.env } }).exited;
  } catch (e) {
    if (!(e instanceof Error)) throw e;
    console.error(`say: ${argv[0]} could not be started: ${e.message}`);
    return { code: EXIT.FAILURE, outcome: "failed" };
  }
  return { code: status === 0 ? EXIT.OK : EXIT.FAILURE, outcome: status === 0 ? "applied" : "failed", exit_code: status };
}

async function act(verb: WindowVerb, arg: string | undefined, ref: WindowRef | undefined): Promise<Done> {
  const result = await runInCompositor(verbLua(verb, arg), ref === undefined ? { result: false } : { result: false, target: ref });
  if (result.status === "ok") return { code: EXIT.OK, outcome: "applied" };
  if (result.status === "stale") return { code: EXIT.STALE_TARGET, outcome: "stale" };
  console.error(`say: the compositor did not ${verb}: ${result.message}`);
  return { code: EXIT.FAILURE, outcome: "failed" };
}

function clip(text: string, max: number): string {
  return [...text].slice(0, max).join("");
}

// What the owner is shown before she approves: the argv, and for a verb on
// a window that window's class and title, cut to stay under the approval
// limit. An argv over that limit is refused by the approval itself.
function payloadOf(decision: Instant, pinned: Pinned | null): string {
  const argv = JSON.stringify(decision.argv);
  if (decision.run === "command" || pinned === null) return argv;
  return [argv, clip(pinned.window.class, 100), clip(pinned.window.title, 200)].join("\n");
}

function journalTarget(decision: Instant): Pick<JournalEvent, "target"> {
  if (decision.run === "command") return decision.route === undefined ? {} : { target: decision.route };
  return { target: decision.target === undefined ? { verb: decision.verb } : { verb: decision.verb, stable_id: decision.target } };
}

async function perform(decision: Instant, pinned: Pinned | null, epoch: number, timing: Timing): Promise<SayResult> {
  const actionId = crypto.randomUUID();
  const payload = payloadOf(decision, pinned);
  const hashed = digest(payload).sha256;
  if (decision.confirm) {
    const answer = await request(
      { action_id: actionId, summary: decision.run === "command" ? "執行指令" : "視窗動作", payload_text: payload, payload_sha256: hashed },
      { owner: TOOL_NAME },
    );
    if (answer !== "approved") return { code: EXIT.REFUSED, report: { ok: false, dry_run: false, ...decision, outcome: answer } };
  }

  const event = { ctl_epoch: epoch, action_id: actionId, tool: TOOL_NAME, payload_sha256: hashed, ...journalTarget(decision) };
  appendJournal({ kind: DISPATCHING, ...event, timing: timing.record() });
  let done: Done;
  try {
    checkGate(epoch);
    timing.stamp("t_dispatch_call");
    done = decision.run === "command" ? await start(decision.argv) : await act(decision.verb, decision.argv[1], pinned?.ref);
  } catch (e) {
    timing.stamp("t_dispatch_return");
    const unknown = e instanceof HyprError && e.code === "unknown_effect";
    appendJournal({ kind: unknown ? "action.unknown" : "action.not_applied", ...event, outcome: e instanceof StoppedError ? "stopped" : "error", timing: timing.record() });
    throw e;
  }
  const returned = timing.stamp("t_dispatch_return");
  // The command's exit status, or the compositor's reply to the call that
  // acted, is where the effect is observed.
  if (done.outcome === "applied") timing.set("t_effect_observed", returned);
  appendJournal({ kind: done.outcome === "applied" ? "action.applied" : "action.not_applied", ...event, outcome: done.outcome, timing: timing.record() });
  return {
    code: done.code,
    report: {
      ok: done.code === EXIT.OK,
      dry_run: false,
      ...decision,
      outcome: done.outcome,
      ...(done.exit_code === undefined ? {} : { exit_code: done.exit_code }),
    },
  };
}

async function answer(asked: SayRequest, epoch: number): Promise<SayResult> {
  const timing = createTiming();
  if (asked.intentNs === undefined) timing.stamp("t_intent");
  else timing.set("t_intent", asked.intentNs);
  const config = loadConfig();
  const phrases = loadPhrases();
  // The window is pinned before anything slow, and only for an utterance
  // that is a verb on a window: no other utterance asks the compositor.
  const verb = matchPhrase(phrases, asked.text) === undefined ? windowVerbIn(asked.text) : undefined;
  const onWindow = verb?.on_window === true;
  const pinned = !onWindow ? null : asked.release !== undefined ? asked.release.pinned : await pin(asked.target);
  if (pinned === "stale") return failure("stale_target", EXIT.STALE_TARGET);

  const lock = pinned !== null && !asked.dryRun ? acquireLock(`window:${pinned.ref.stable_id}`, TOOL_NAME) : null;
  try {
    const ctx: DoorContext = {
      catalog: await loadCatalog(),
      phrases,
      themes: installedThemes(),
      policy: snapshotFrom({ ...config, instant: instantLists(config.instant) }, loadDecisionFile("binds"), []),
      origin: asked.origin,
      target:
        pinned === null
          ? { kind: "none" }
          : {
              kind: "window",
              stable_id: pinned.ref.stable_id,
              classes: [pinned.window.class, pinned.window.initial_class],
              ownership: pinned.ownership,
            },
    };
    const decision = await decideWithDecider(asked.text, ctx, deciderFrom(config.decider));
    timing.stamp("t_understood");
    if (decision.kind === "refused") return { code: EXIT.REFUSED, report: { ok: false, dry_run: asked.dryRun, ...decision } };
    if (decision.kind === "handoff") return await handOffUtterance(asked, decision, config, epoch);
    if (asked.dryRun) return { code: EXIT.OK, report: { ok: true, dry_run: asked.dryRun, ...decision } };
    return await perform(decision, pinned, epoch, timing);
  } finally {
    lock?.release();
  }
}

/** The whole flow for one utterance. The stop latch is read first: when it
 * is set nothing happens but the caption. `origin` is `microphone` only when
 * `tandem listen` recorded the utterance itself. */
export async function say(asked: SayRequest): Promise<SayResult> {
  const latch = readLatch();
  if (latch.stopped) return stopped();
  try {
    return await answer(asked, latch.epoch);
  } catch (e) {
    if (e instanceof StoppedError) return stopped();
    throw e;
  }
}
