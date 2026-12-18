import type { Socket } from "node:net";
import { EVENT_KINDS, loadHyprDecision } from "./decision.ts";
import type { EVENT_FIELDS, EventGrammar, EventKind } from "./decision.ts";
import { escapeLuaString, targetlessExpression } from "./dispatch.ts";
import { HyprError, connectEvents, dispatch, realSchedule, resolveInstance } from "./ipc.ts";
import type { IpcOptions, Schedule } from "./ipc.ts";

// The compositor's event stream: one `NAME>>DATA` line per event. Lines the
// recorded grammar knows become typed events; every other well-formed line
// is kept as `other`. A waiter sees only events that arrive after it was
// registered, so the order is always: register, then trigger, then await.

type KnownEvent = {
  [K in EventKind]: { readonly kind: K; readonly line: string } & {
    readonly [F in (typeof EVENT_FIELDS)[K][number]]: string;
  };
}[EventKind];

export type HyprEvent =
  | KnownEvent
  | { readonly kind: "other"; readonly line: string; readonly name: string; readonly data: string };

export type EventFilter = (event: HyprEvent) => boolean;

function known(kind: EventKind, line: string, groups: Readonly<Record<string, string | undefined>>): KnownEvent {
  // The decision file was checked to declare every group; one that took no
  // part in the match is an empty field.
  const field = (name: string): string => groups[name] ?? "";
  switch (kind) {
    case "open":
      return {
        kind,
        line,
        address: field("address"),
        workspace_address: field("workspace_address"),
        class: field("class"),
        title: field("title"),
      };
    case "close":
      return { kind, line, address: field("address") };
    case "title":
      return { kind, line, address: field("address"), title: field("title") };
    case "move":
      return {
        kind,
        line,
        address: field("address"),
        workspace_address: field("workspace_address"),
        workspace: field("workspace"),
      };
    case "active":
      return { kind, line, address: field("address") };
    case "layer_open":
      return { kind, line, namespace: field("namespace") };
  }
}

/** One line of the stream as an event, or null when it is not an event line. */
export function parseEventLine(line: string, grammar: EventGrammar): HyprEvent | null {
  const split = line.indexOf(">>");
  if (split <= 0) return null;
  for (const kind of EVENT_KINDS) {
    const groups = grammar[kind].exec(line)?.groups;
    if (groups !== undefined) return known(kind, line, groups);
  }
  return { kind: "other", line, name: line.slice(0, split), data: line.slice(split + 2) };
}

/** The complete lines of `partial + chunk`, and the tail that is still unfinished. */
export function takeLines(partial: string, chunk: string): { readonly lines: string[]; readonly partial: string } {
  const lines = (partial + chunk).split("\n");
  const rest = lines.pop() ?? "";
  return { lines, partial: rest };
}

interface Waiter {
  readonly filter: EventFilter;
  readonly settle: (outcome: HyprEvent | HyprError) => void;
}

// A marker is read back within milliseconds; after this long it was never sent.
const SYNC_BOUND_MS = 5000;

export class EventStream {
  private readonly waiters = new Set<Waiter>();
  private partial = "";
  private ended: HyprError | null = null;

  private constructor(
    private readonly socket: Socket,
    private readonly grammar: EventGrammar,
    private readonly schedule: Schedule,
  ) {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.feed(chunk));
    socket.on("error", (e) => this.end(new HyprError("io", `the event stream failed: ${e.message}`)));
    socket.on("close", () => this.end(new HyprError("io", "the event stream ended")));
  }

  /** Opens a subscription and returns once it is live: a marker event is
   * dispatched and read back, so no event caused after this resolves can
   * be missed. */
  static async connect(options: IpcOptions = {}): Promise<EventStream> {
    const instance = options.instance ?? resolveInstance();
    const schedule = options.schedule ?? realSchedule;
    const grammar = loadHyprDecision().event_grammar;
    const stream = new EventStream(await connectEvents(instance), grammar, schedule);
    const marker = `tandem-sync-${process.pid}-${crypto.randomUUID()}`;
    try {
      const echoed = stream.waitFor((event) => event.line === `custom>>${marker}`, SYNC_BOUND_MS);
      const sent = dispatch(targetlessExpression(`hl.dsp.event(${escapeLuaString(marker)})`), { instance, schedule });
      await Promise.all([
        echoed,
        sent.then((reply) => {
          if (!reply.ok) throw new HyprError("dispatch_rejected", `the sync marker was rejected: ${reply.error}`);
        }),
      ]);
    } catch (e) {
      stream.close();
      throw e;
    }
    return stream;
  }

  /** The first event from now on that `filter` accepts. The waiter is
   * registered before this returns, so the caller may trigger right away.
   * Rejects with `timeout` (exit 3), `aborted`, or the reason the stream ended. */
  waitFor(filter: EventFilter, timeoutMs: number, signal?: AbortSignal): Promise<HyprEvent> {
    return new Promise((resolve, reject) => {
      if (this.ended !== null) return void reject(this.ended);
      if (signal?.aborted === true) return void reject(new HyprError("aborted", "the wait was aborted"));
      const abort = (): void => waiter.settle(new HyprError("aborted", "the wait was aborted"));
      const cancel = this.schedule(
        () => waiter.settle(new HyprError("timeout", `no matching compositor event within ${timeoutMs} ms`)),
        timeoutMs,
      );
      const waiter: Waiter = {
        filter,
        settle: (outcome) => {
          this.waiters.delete(waiter);
          cancel();
          signal?.removeEventListener("abort", abort);
          if (outcome instanceof HyprError) reject(outcome);
          else resolve(outcome);
        },
      };
      this.waiters.add(waiter);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  close(): void {
    this.socket.destroy();
    this.end(new HyprError("closed", "the event stream was closed"));
  }

  private feed(chunk: string): void {
    const taken = takeLines(this.partial, chunk);
    this.partial = taken.partial;
    for (const line of taken.lines) {
      const event = parseEventLine(line, this.grammar);
      if (event === null) continue;
      for (const waiter of [...this.waiters]) {
        if (waiter.filter(event)) waiter.settle(event);
      }
    }
  }

  private end(reason: HyprError): void {
    if (this.ended !== null) return;
    this.ended = reason;
    for (const waiter of [...this.waiters]) waiter.settle(reason);
  }
}

/** A wait whose subscription is already live. */
export interface Waiting {
  readonly event: Promise<HyprEvent>;
}

/** A single wait on a connection of its own. The subscription is live and
 * the waiter registered when this resolves; the connection is closed when
 * `event` settles, by a match, the timeout or an abort. */
export async function waitFor(
  filter: EventFilter,
  timeoutMs: number,
  options: IpcOptions & { readonly signal?: AbortSignal } = {},
): Promise<Waiting> {
  const stream = await EventStream.connect(options);
  return { event: stream.waitFor(filter, timeoutMs, options.signal).finally(() => stream.close()) };
}
