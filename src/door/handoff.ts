import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { loadDecisionFile } from "../core/config.ts";
import type { TandemConfig } from "../core/config.ts";
import { DrawerError, OPEN_BOUND_MS, expandHome, launchSilently, shellCommand } from "../core/drawer.ts";
import { EXIT } from "../core/exit.ts";
import { DISPATCHING, appendJournal, digest } from "../core/journal.ts";
import type { JournalEvent, TargetRef } from "../core/journal.ts";
import { StoppedError, checkGate } from "../core/latch.ts";
import { acquireLock } from "../core/lock.ts";
import { ensureRuntimeDir, runtimeDir } from "../core/paths.ts";
import { realSchedule } from "../hypr/ipc.ts";
import type { IpcOptions, Schedule } from "../hypr/ipc.ts";
import type { Card } from "./context.ts";

// The hand-off: an utterance the instant rules cannot settle goes to the
// owner's drawer agent, typed into one labelled block of her drawer session.
//
// Tandem never creates that session (her drawer key seeds her agent only
// while the session does not exist), and types into no block but the one
// labelled `handoff.block_label`. Each message is one line, so nothing
// depends on how the agent's input box treats a pasted newline. A message
// is sent once: when the screen never shows its id, the hand-off is
// journaled `unknown` and left alone, because a second copy could make the
// agent act twice.
//
// `<runtime>/handoff-current.json` names the block last created or used.
// The stop effect reads it: the stop chord starts Tandem from the
// compositor, without the caller's environment and its label overrides.

export interface RexResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly pid: number;
}

/** One event of `rex events --json`. A session's event is unwrapped, so
 * `type` is `block_event`, `client_connected`, `block_closed` and so on;
 * a server event keeps its own type (`session_created`, `client_joined`). */
export interface RexEvent {
  readonly type: string;
  readonly session_id: string | null;
  readonly label: string | null;
  readonly block_id: string | null;
  readonly name: string | null;
  /** `process_changed`: 1 for the login shell, 2 once it handed over to the program. */
  readonly generation: number | null;
  /** The pid of the client that connected or joined. */
  readonly pid: number | null;
}

export interface RexStream {
  readonly pid: number;
  /** The first event so far or to come that `match` accepts; null when
   * `boundMs` passes or the stream ends first. */
  next(match: (event: RexEvent) => boolean, boundMs: number): Promise<RexEvent | null>;
  close(): void;
}

/** The `rex` CLI, as Tandem uses it. Tests pass a double. */
export interface Rex {
  /** RexError when rex cannot be run or `boundMs` passes. */
  call(args: readonly string[], boundMs?: number): Promise<RexResult>;
  events(args: readonly string[]): RexStream;
}

export type RexErrorCode = "rex_unavailable" | "rex_failed" | "rex_timeout" | "bad_reply";

export class RexError extends Error {
  readonly exitCode = EXIT.FAILURE;

  constructor(
    readonly code: RexErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "RexError";
  }
}

// The shell's "command not found", which is also what a missing rex looks like through a wrapper.
const NOT_FOUND = 127;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function parseRexEvent(line: string): RexEvent | null {
  let outer: unknown;
  try {
    outer = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(outer) || typeof outer["type"] !== "string") return null;
  const payload = record(outer["payload"]);
  if (outer["type"] === "session_event") {
    const inner = record(payload["event"]);
    const data = record(inner["payload"]);
    const type = str(inner["type"]);
    if (type === null) return null;
    return {
      type,
      session_id: str(payload["session_id"]),
      label: null,
      block_id: str(data["block_id"]),
      name: str(data["name"]),
      generation: num(record(data["payload"])["generation"]),
      pid: num(record(data["principal"])["pid"]),
    };
  }
  const session = record(payload["session"]);
  return {
    type: outer["type"],
    session_id: str(session["session_id"]) ?? str(payload["session_id"]),
    label: str(session["label"]),
    block_id: str(payload["block_id"]),
    name: null,
    generation: null,
    pid: num(record(record(payload["client"])["principal"])["pid"]),
  };
}

function spawnRex(args: readonly string[], stdout: "pipe" | "ignore"): Bun.Subprocess<"ignore", "pipe" | "ignore", "pipe" | "ignore"> {
  try {
    // The whole environment is handed over: Bun would otherwise start the
    // child with the environment this process began with.
    return Bun.spawn(["rex", ...args], { stdin: "ignore", stdout, stderr: stdout, env: { ...process.env } });
  } catch (e) {
    if (!(e instanceof Error)) throw e;
    throw new RexError("rex_unavailable", `rex could not be started: ${e.message}`);
  }
}

function followEvents(args: readonly string[], schedule: Schedule): RexStream {
  const proc = Bun.spawn(["rex", "events", ...args], { stdin: "ignore", stdout: "pipe", stderr: "ignore", env: { ...process.env } });
  const seen: RexEvent[] = [];
  const wake = new Set<() => void>();
  let ended = false;
  const pump = async (): Promise<void> => {
    const decoder = new TextDecoder();
    let pending = "";
    for await (const chunk of proc.stdout) {
      pending += decoder.decode(chunk, { stream: true });
      let cut = pending.indexOf("\n");
      while (cut >= 0) {
        const event = parseRexEvent(pending.slice(0, cut));
        pending = pending.slice(cut + 1);
        cut = pending.indexOf("\n");
        if (event !== null) seen.push(event);
      }
      for (const check of [...wake]) check();
    }
  };
  void pump()
    .catch((e: unknown) => {
      process.stderr.write(`rex events: the stream broke: ${e instanceof Error ? e.message : String(e)}\n`);
    })
    .finally(() => {
      ended = true;
      for (const check of [...wake]) check();
    });
  return {
    pid: proc.pid,
    next: (match, boundMs) =>
      new Promise((settle) => {
        let cancel = (): void => undefined;
        const finish = (found: RexEvent | null): void => {
          cancel();
          wake.delete(check);
          settle(found);
        };
        const check = (): void => {
          const found = seen.find(match);
          if (found !== undefined) finish(found);
          else if (ended) finish(null);
        };
        cancel = schedule(() => finish(null), boundMs);
        wake.add(check);
        check();
      }),
    close: () => proc.kill(),
  };
}

export function realRex(schedule: Schedule = realSchedule): Rex {
  return {
    async call(args, boundMs) {
      const proc = spawnRex(args, "pipe");
      let late = false;
      const cancel = boundMs === undefined ? () => undefined : schedule(() => {
        late = true;
        proc.kill();
      }, boundMs);
      const [stdout, stderr, status] = await Promise.all([
        new Response(proc.stdout as ReadableStream<Uint8Array>).text(),
        new Response(proc.stderr as ReadableStream<Uint8Array>).text(),
        proc.exited,
      ]);
      cancel();
      if (late) throw new RexError("rex_timeout", `rex ${args[0] ?? ""} gave no answer within ${boundMs} ms`);
      if (status === NOT_FOUND) throw new RexError("rex_unavailable", `rex is not installed: ${stderr.trim()}`);
      return { status, stdout, stderr, pid: proc.pid };
    },
    events: (args) => {
      try {
        return followEvents(args, schedule);
      } catch (e) {
        if (!(e instanceof Error)) throw e;
        throw new RexError("rex_unavailable", `rex could not be started: ${e.message}`);
      }
    },
  };
}

export async function rexJson(rex: Rex, args: readonly string[], boundMs?: number): Promise<unknown> {
  const result = await rex.call(args, boundMs);
  if (result.status !== 0) {
    throw new RexError("rex_failed", `rex ${args.slice(0, 2).join(" ")} exited ${result.status}: ${result.stderr.trim()}`);
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new RexError("bad_reply", `rex ${args.slice(0, 2).join(" ")} did not answer JSON`);
  }
}

export function blocksIn(reply: unknown): { readonly block_id: string; readonly label: string | null }[] {
  const blocks = record(reply)["blocks"];
  if (!Array.isArray(blocks)) throw new RexError("bad_reply", "rex block ls did not list blocks");
  return blocks.flatMap((entry: unknown) => {
    const id = str(record(entry)["block_id"]);
    return id === null ? [] : [{ block_id: id, label: str(record(entry)["label"]) }];
  });
}

/** The hand-off mechanics recorded in handoff.json by the hand-off spike. */
export interface Mechanics {
  /** How long typed text takes to show in `rex capture`: the real agent's
   * measurement when there is one, else the stand-in program's. */
  readonly echo_ms: number;
  /** How long the real agent took to answer its first turn; null when unmeasured. */
  readonly first_turn_ms: number | null;
  /** The exit status of `rex` when its block or session no longer exists. */
  readonly closed_block_exit: number;
  /** The field of a `rex client ls` client that equals its window's pid. */
  readonly client_pid_field: string;
  readonly shown_method: string;
  /** The key that interrupts the agent's turn; null means close the block. */
  readonly interrupt_key: string | null;
  readonly launcher_has_prompt: boolean;
}

/** The mechanics, or null when the spike has not run or found sending broken. */
export function loadMechanics(raw: unknown = loadDecisionFile("handoff")): Mechanics | null {
  const file = record(raw);
  const turn = record(file["real_turn"]);
  const shown = record(file["shown_view"]);
  const echo = num(turn["echo_ms"]) ?? num(file["standin_echo_ms"]);
  const closed = num(file["closed_block_exit"]);
  const field = str(file["client_pid_field"]);
  const method = str(shown["method"]);
  if (file["send_ok"] !== true || echo === null || closed === null || field === null || method === null) return null;
  return {
    echo_ms: echo,
    first_turn_ms: turn["available"] === true ? num(turn["first_turn_ms"]) : null,
    closed_block_exit: closed,
    client_pid_field: field,
    shown_method: method,
    interrupt_key: str(turn["interrupt_key"]),
    launcher_has_prompt: file["launcher_has_prompt"] === true,
  };
}

export interface HandoffRecord {
  readonly session_id: string;
  readonly block_id: string;
  readonly t_wall: string;
}

export function handoffRecordFile(): string {
  return join(runtimeDir(), "handoff-current.json");
}

/** The block last created or used; null when there is none or the file does not parse. */
export function readHandoffRecord(): HandoffRecord | null {
  let text: string;
  try {
    text = readFileSync(handoffRecordFile(), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const value = record(parsed);
  const session = str(value["session_id"]);
  const block = str(value["block_id"]);
  if (session === null || block === null) return null;
  return { session_id: session, block_id: block, t_wall: str(value["t_wall"]) ?? "" };
}

/** Replaced by rename, so a reader never sees a partial record. */
function writeHandoffRecord(session: string, block: string): void {
  const dir = ensureRuntimeDir();
  const temp = join(dir, `handoff-current.json.${process.pid}.tmp`);
  const value: HandoffRecord = { session_id: session, block_id: block, t_wall: new Date().toISOString() };
  writeFileSync(temp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  renameSync(temp, handoffRecordFile());
}

export const FIRST_MESSAGE_PREAMBLE = "Run `tandem skill` once and follow what it prints.";

const CONTROL = /[\u0000-\u001f\u007f]+/g;

/** `[tandem <id>] <text> [context] <compact JSON>`, one line. Every control
 * character of the text (a newline above all) becomes a space, so the
 * terminal receives no key but the text; the card is JSON, which escapes its own. */
export function messageLine(id: string, text: string, card: Card, first: boolean): string {
  const said = text.replace(CONTROL, " ");
  return `[tandem ${id}] ${first ? `${FIRST_MESSAGE_PREAMBLE} ` : ""}${said} [context] ${JSON.stringify(card)}`;
}

export function newUtteranceId(): string {
  return randomUUID().replaceAll("-", "").slice(0, 12);
}

export type Delivery = "delivered" | "unknown" | "not_applied";
export type BlockUse = "created" | "recreated" | "reused";

export interface HandoffReport {
  readonly outcome: Delivery;
  readonly utterance_id: string;
  readonly session_id?: string;
  readonly block_id?: string;
  readonly block?: BlockUse;
  /** Why it was not applied or is unknown. */
  readonly detail?: string;
}

export interface HandoffResult {
  readonly code: number;
  readonly report: HandoffReport;
}

export interface HandoffDeps {
  readonly rex: Rex;
  readonly config: Pick<TandemConfig, "handoff" | "drawer">;
  readonly mechanics: Mechanics;
  readonly schedule?: Schedule;
  /** Milliseconds of a monotonic clock. */
  readonly now?: () => number;
  readonly newId?: () => string;
  readonly ipc?: IpcOptions;
}

const LAUNCHER = "omarchy-agent";
const TOOL = "say";

/** How the first message reaches a new block: as `--prompt` only for the
 * Omarchy launcher, and only when the spike found that flag. */
export function firstMessageMode(config: Pick<TandemConfig, "handoff">, mechanics: Pick<Mechanics, "launcher_has_prompt">): "prompt-flag" | "stdin" {
  const program = config.handoff.command[0];
  const launcher = program !== undefined && basename(program) === LAUNCHER;
  return config.handoff.first_message === "prompt-flag" && launcher && mechanics.launcher_has_prompt ? "prompt-flag" : "stdin";
}

class Halt extends Error {
  constructor(
    readonly outcome: "not_applied" | "unknown",
    readonly reason: string,
    readonly code: number,
  ) {
    super(reason);
    this.name = "Halt";
  }
}

interface Placed {
  session?: string;
  block?: string;
  use?: BlockUse;
}

class Handoff {
  private readonly schedule: Schedule;
  private readonly now: () => number;
  private readonly placed: Placed = {};
  private dispatched = false;
  private stream: RexStream | null = null;

  constructor(
    private readonly deps: HandoffDeps,
    private readonly id: string,
    private readonly epoch: number,
  ) {
    this.schedule = deps.schedule ?? realSchedule;
    this.now = deps.now ?? (() => performance.now());
  }

  private get rex(): Rex {
    return this.deps.rex;
  }

  close(): void {
    this.stream?.close();
  }

  target(): TargetRef {
    const { session, block } = this.placed;
    if (session === undefined) return "handoff";
    return block === undefined ? { session_id: session } : { session_id: session, block_id: block };
  }

  report(outcome: Delivery, detail?: string): HandoffReport {
    const { session, block, use } = this.placed;
    return {
      outcome,
      utterance_id: this.id,
      ...(session === undefined ? {} : { session_id: session }),
      ...(block === undefined ? {} : { block_id: block }),
      ...(use === undefined ? {} : { block: use }),
      ...(detail === undefined ? {} : { detail }),
    };
  }

  /** Every unit that types, starts or seeds is preceded by a latch check. */
  private gate(): void {
    checkGate(this.epoch);
  }

  /** `not_applied` while nothing reached the block, `unknown` once something may have. */
  halt(reason: string, code: number = EXIT.FAILURE): Halt {
    return new Halt(this.dispatched ? "unknown" : "not_applied", reason, this.dispatched ? EXIT.UNKNOWN_EFFECT : code);
  }

  private async sessions(label: string): Promise<{ readonly found: string[]; readonly pid: number }> {
    const listed = await this.rex.call(["ls", "--json"]);
    if (listed.status !== 0) throw new RexError("rex_failed", `rex ls exited ${listed.status}: ${listed.stderr.trim()}`);
    let reply: unknown;
    try {
      reply = JSON.parse(listed.stdout);
    } catch {
      throw new RexError("bad_reply", "rex ls did not answer JSON");
    }
    const sessions = record(reply)["sessions"];
    if (!Array.isArray(sessions)) throw new RexError("bad_reply", "rex ls did not list sessions");
    const found = sessions.flatMap((entry: unknown) => {
      const id = str(record(entry)["session_id"]);
      return id !== null && record(entry)["label"] === label ? [id] : [];
    });
    return { found, pid: listed.pid };
  }

  /** The session labelled `handoff.session_label`, seeded under the drawer
   * rule when it does not exist; Tandem itself never creates it. */
  async session(): Promise<string> {
    const label = this.deps.config.handoff.session_label;
    const drawer = this.deps.config.drawer;
    const first = await this.sessions(label);
    if (first.found.length > 1) throw this.halt("session_ambiguous");
    const [only] = first.found;
    if (only !== undefined) return only;
    if (drawer.seed.length === 0) throw new DrawerError(drawer.workspace, `the Rex session ${JSON.stringify(label)} does not exist`);

    // Subscribed before the seed starts: the session's creation is the event awaited.
    const stream = this.rex.events(["--all", "--json"]);
    try {
      // A listing made after subscribing, whose arrival the stream reports,
      // proves the stream is live; it also catches a session made meanwhile.
      const again = await this.sessions(label);
      await stream.next((event) => event.type === "client_joined" && event.pid === again.pid, OPEN_BOUND_MS);
      const [raced] = again.found;
      if (raced !== undefined) return raced;
      this.gate();
      await launchSilently({ command: shellCommand(drawer.seed.map(expandHome)), workspace: drawer.workspace }, this.deps.ipc);
      const created = await stream.next((event) => event.type === "session_created" && event.label === label, OPEN_BOUND_MS);
      if (created?.session_id == null) throw this.halt("seed_timeout", EXIT.TIMEOUT);
      return created.session_id;
    } finally {
      stream.close();
    }
  }

  /** The labelled block of the session: the recorded one when it is among
   * several, null when there is none. */
  async block(session: string, prior: HandoffRecord | null): Promise<string | null> {
    const label = this.deps.config.handoff.block_label;
    const labelled = blocksIn(await rexJson(this.rex, ["block", "ls", "-s", session, "--json"])).filter((entry) => entry.label === label);
    if (prior !== null && labelled.some((entry) => entry.block_id === prior.block_id)) return prior.block_id;
    if (labelled.length > 1) throw this.halt("block_ambiguous");
    return labelled[0]?.block_id ?? null;
  }

  /** Follows the session's events; resolves once the stream reports its own arrival. */
  async follow(session: string): Promise<RexStream> {
    const stream = this.rex.events(["-s", session, "--json"]);
    this.stream = stream;
    const live = await stream.next((event) => event.type === "client_connected" && event.pid === stream.pid, OPEN_BOUND_MS);
    if (live === null) throw this.halt("events_not_live");
    return stream;
  }

  use(session: string, block: string, use: BlockUse): void {
    Object.assign(this.placed, { session, block, use });
    writeHandoffRecord(session, block);
    appendJournal({ kind: "handoff.block", ctl_epoch: this.epoch, action_id: this.id, tool: TOOL, target: this.target(), outcome: use });
  }

  /** Starts the labelled block; with `prompt` the message goes in as `--prompt`. */
  async start(session: string, use: BlockUse, prompt: string | null): Promise<string> {
    const { handoff } = this.deps.config;
    const argv = [
      "run", "-s", session, "--label", handoff.block_label, "--focus=false", "-c", expandHome(handoff.cwd), "--json",
      "--", "env", "TANDEM_CLIENT=handoff", ...handoff.command, ...(prompt === null ? [] : ["--prompt", prompt]),
    ];
    this.gate();
    if (prompt !== null) this.dispatched = true;
    const ids = record(await rexJson(this.rex, argv))["block_ids"];
    const block = Array.isArray(ids) ? str(ids[0]) : null;
    if (block === null) throw this.halt("bad_reply");
    this.use(session, block, use);
    return block;
  }

  async started(stream: RexStream, block: string): Promise<void> {
    const started = await stream.next(
      (event) => event.type === "block_event" && event.name === "process_changed" && event.block_id === block && (event.generation ?? 0) >= 2,
      OPEN_BOUND_MS,
    );
    if (started === null) throw this.halt("start_not_seen", EXIT.TIMEOUT);
  }

  async send(block: string, line: string): Promise<void> {
    this.gate();
    const typed = await this.rex.call(["send", "-b", block, line]);
    if (typed.status !== 0) {
      throw this.halt(typed.status === this.deps.mechanics.closed_block_exit ? "block_gone" : "send_failed");
    }
    this.dispatched = true;
    this.gate();
    const entered = await this.rex.call(["send-key", "-b", block, "enter"]);
    if (entered.status !== 0) throw this.halt("enter_failed");
  }

  /** Whether the screen shows the utterance id within `boundMs`. Rex sends
   * no event for terminal output, so the screen is the only witness. */
  async shown(block: string, boundMs: number): Promise<boolean> {
    const tag = `[tandem ${this.id}]`;
    const since = this.now();
    for (;;) {
      const shot = await this.rex.call(["capture", "-b", block, "--trim", "--unwrap"]);
      if (shot.status !== 0) return false;
      if (shot.stdout.includes(tag)) return true;
      if (this.now() - since >= boundMs) return false;
    }
  }
}

function terminalKind(outcome: Delivery): string {
  if (outcome === "delivered") return "action.applied";
  return outcome === "unknown" ? "action.unknown" : "action.not_applied";
}

/** Hands one utterance and its context card to the drawer agent. Journals
 * the C7 sequence; throws DrawerError (exit 7), BusyError (exit 8) and
 * StoppedError (exit 6) after journaling, and returns every other outcome. */
export async function handOff(text: string, card: Card, epoch: number, deps: HandoffDeps): Promise<HandoffResult> {
  const id = (deps.newId ?? newUtteranceId)();
  const lock = acquireLock("handoff", TOOL);
  const flow = new Handoff(deps, id, epoch);
  const event = (outcome: Delivery, reason?: string): JournalEvent => ({
    kind: terminalKind(outcome),
    ctl_epoch: epoch,
    action_id: id,
    tool: TOOL,
    target: flow.target(),
    outcome: reason ?? outcome,
  });
  try {
    const later = messageLine(id, text, card, false);
    appendJournal({ kind: DISPATCHING, ctl_epoch: epoch, action_id: id, tool: TOOL, target: "handoff", payload_sha256: digest(later).sha256 });
    try {
      const session = await flow.session();
      const prior = readHandoffRecord();
      const found = await flow.block(session, prior);
      const stream = await flow.follow(session);
      let block: string;
      let line = later;
      let bound = 3 * deps.mechanics.echo_ms;
      if (found !== null) {
        block = found;
        flow.use(session, block, "reused");
      } else {
        const use: BlockUse = prior?.session_id === session ? "recreated" : "created";
        const first = messageLine(id, text, card, true);
        if (firstMessageMode(deps.config, deps.mechanics) === "prompt-flag") {
          block = await flow.start(session, use, first);
          await flow.started(stream, block);
          // The launcher shows its prompt at the latest when its first turn begins.
          bound = deps.mechanics.first_turn_ms ?? bound;
          line = "";
        } else {
          block = await flow.start(session, use, null);
          await flow.started(stream, block);
          line = first;
        }
      }
      if (line !== "") await flow.send(block, line);
      const delivered = await flow.shown(block, bound);
      const outcome: Delivery = delivered ? "delivered" : "unknown";
      appendJournal(event(outcome));
      return { code: delivered ? EXIT.OK : EXIT.UNKNOWN_EFFECT, report: flow.report(outcome) };
    } catch (e) {
      if (e instanceof Halt) {
        appendJournal(event(e.outcome, e.reason));
        return { code: e.code, report: flow.report(e.outcome, e.reason) };
      }
      if (e instanceof RexError) {
        const halted = flow.halt(e.code);
        appendJournal(event(halted.outcome, halted.reason));
        process.stderr.write(`say: ${e.message}\n`);
        return { code: halted.code, report: flow.report(halted.outcome, halted.reason) };
      }
      const halted = flow.halt(e instanceof DrawerError ? e.code : e instanceof StoppedError ? "stopped" : "error");
      appendJournal(event(halted.outcome, halted.reason));
      throw e;
    }
  } finally {
    flow.close();
    lock.release();
  }
}
