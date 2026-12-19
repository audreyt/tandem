import { RexError } from "../../src/door/handoff.ts";
import type { Rex, RexEvent, RexResult, RexStream } from "../../src/door/handoff.ts";
import type { Schedule } from "../../src/hypr/ipc.ts";

// A Rex server in memory for tests, answering the calls Tandem makes in the
// shapes the real `rex` prints (recorded on the reference machine): sessions
// with windows (tabs) and labelled blocks, clients with the sessions they are
// attached to and the view each has on show, and a screen per block. A block
// started with `rex run` plays the hand-off stand-in: what is typed shows on
// its screen, and enter makes it print `GOT:<line>`. Every call is recorded.
// Nothing here waits on a clock: each capture moves `clock` on by
// `captureMs`, and a bounded wait for an event ends through `schedule`.

export interface FakeBlock {
  readonly block_id: string;
  readonly label: string;
  readonly window_id: string;
  readonly screen: string[];
  /** The command line `rex run` started, when it started one. */
  readonly argv: readonly string[];
  input: string;
}

export interface FakeWindow {
  readonly window_id: string;
  readonly label: string;
  focused_block_id: string;
}

export interface FakeSession {
  readonly session_id: string;
  readonly label: string;
  active_window_id: string;
  readonly windows: FakeWindow[];
  readonly blocks: FakeBlock[];
}

export interface FakeClient {
  readonly client_id: string;
  readonly pid: number;
  readonly session_ids: string[];
  shown: { session_id: string; tab_id: string; pane_id: string } | null;
}

export interface FakeRexOptions {
  /** Bounds of event waits; by default a wait ends at once when nothing matches yet. */
  readonly schedule?: Schedule;
}

const immediately: Schedule = (callback) => {
  let live = true;
  queueMicrotask(() => {
    if (live) callback();
  });
  return () => {
    live = false;
  };
};

function ok(stdout: unknown, pid: number): RexResult {
  return { status: 0, stdout: typeof stdout === "string" ? stdout : `${JSON.stringify(stdout)}\n`, stderr: "", pid };
}

function after(args: readonly string[], flag: string): string | undefined {
  const at = args.indexOf(flag);
  return at < 0 ? undefined : args[at + 1];
}

interface Stream {
  readonly session: string | null;
  readonly seen: RexEvent[];
  readonly wake: Set<() => void>;
  closed: boolean;
}

export class FakeRex implements Rex {
  readonly calls: string[][] = [];
  readonly sessions: FakeSession[] = [];
  readonly clients: FakeClient[] = [];
  /** Whether a block shows what is typed and answers enter. */
  responsive = true;
  /** Whether a started program reports that it replaced the login shell. */
  reportsStart = true;
  /** `rex` is not installed. */
  unavailable = false;
  clock = 0;
  captureMs = 40;
  /** Called with every call before it is answered. */
  onCall: (args: readonly string[]) => void = () => undefined;

  private readonly schedule: Schedule;
  private readonly streams: Stream[] = [];
  private serial = 0;

  constructor(options: FakeRexOptions = {}) {
    this.schedule = options.schedule ?? immediately;
  }

  readonly now = (): number => this.clock;

  private id(kind: string): string {
    this.serial += 1;
    return `${kind}:00000000-0000-0000-0000-${String(this.serial).padStart(12, "0")}`;
  }

  private pid(): number {
    this.serial += 1;
    return 50_000 + this.serial;
  }

  /** A session with one tab whose block is a shell, as `rex new` makes it. */
  addSession(label: string): FakeSession {
    const window = this.id("window");
    const block = this.id("block");
    const session: FakeSession = {
      session_id: this.id("session"),
      label,
      active_window_id: window,
      windows: [{ window_id: window, label: `Window ${window.slice(-8)}`, focused_block_id: block }],
      blocks: [{ block_id: block, label: "shell", window_id: window, screen: [], argv: [], input: "" }],
    };
    this.sessions.push(session);
    this.emit(null, { type: "session_created", session_id: session.session_id, label });
    return session;
  }

  /** A new tab in `session` whose block shows `lines`. */
  addTab(session: FakeSession, lines: readonly string[], label = "shell"): { window: FakeWindow; block: FakeBlock } {
    const window: FakeWindow = { window_id: this.id("window"), label: `Window ${this.serial}`, focused_block_id: "" };
    const block: FakeBlock = { block_id: this.id("block"), label, window_id: window.window_id, screen: [...lines], argv: [], input: "" };
    window.focused_block_id = block.block_id;
    session.windows.push(window);
    session.blocks.push(block);
    return { window, block };
  }

  addClient(pid: number, shown: FakeClient["shown"], sessionIds: readonly string[]): FakeClient {
    const client: FakeClient = { client_id: this.id("client"), pid, session_ids: [...sessionIds], shown };
    this.clients.push(client);
    return client;
  }

  session(label: string): FakeSession | undefined {
    return this.sessions.find((session) => session.label === label);
  }

  blocksLabelled(label: string): FakeBlock[] {
    return this.sessions.flatMap((session) => session.blocks.filter((block) => block.label === label));
  }

  /** The calls whose first words are `prefix`. */
  callsOf(...prefix: string[]): string[][] {
    return this.calls.filter((call) => prefix.every((word, at) => call[at] === word));
  }

  private findBlock(id: string | undefined): { session: FakeSession; block: FakeBlock } | undefined {
    for (const session of this.sessions) {
      const block = session.blocks.find((entry) => entry.block_id === id);
      if (block !== undefined) return { session, block };
    }
    return undefined;
  }

  closeBlock(id: string): void {
    const found = this.findBlock(id);
    if (found === undefined) return;
    found.session.blocks.splice(found.session.blocks.indexOf(found.block), 1);
    this.emit(found.session.session_id, { type: "block_closed", block_id: id });
  }

  private emit(session: string | null, event: Partial<RexEvent> & { readonly type: string }): void {
    const full: RexEvent = { session_id: session, label: null, block_id: null, name: null, generation: null, pid: null, ...event };
    for (const stream of this.streams) {
      if (stream.closed) continue;
      // A session's stream carries that session's events; the server stream carries all.
      if (stream.session !== null && stream.session !== session) continue;
      stream.seen.push(full);
      for (const check of [...stream.wake]) check();
    }
  }

  private missing(what: string, pid: number): RexResult {
    return { status: 3, stdout: "", stderr: `Error: ${what} not found\n`, pid };
  }

  async call(args: readonly string[]): Promise<RexResult> {
    this.calls.push([...args]);
    if (this.unavailable) throw new RexError("rex_unavailable", "rex is not installed");
    this.onCall(args);
    const pid = this.pid();
    this.emit(null, { type: "client_joined", pid });
    const [verb, sub] = args;
    if (verb === "ls") return ok({ sessions: this.sessions.map(({ session_id, label }) => ({ session_id, label })) }, pid);
    if (verb === "block" && sub === "ls") {
      const session = this.sessions.find((entry) => entry.session_id === after(args, "-s"));
      if (session === undefined) return this.missing("session target", pid);
      return ok({ blocks: session.blocks.map(({ block_id, label, window_id }) => ({ block_id, label, window_id, placement: "placed" })) }, pid);
    }
    if (verb === "window" && sub === "ls") {
      const session = this.sessions.find((entry) => entry.session_id === after(args, "-s"));
      if (session === undefined) return this.missing("session target", pid);
      const windows = session.windows.map((window) => ({ ...window, layers: [] }));
      return ok({ session_id: session.session_id, label: session.label, active_window_id: session.active_window_id, windows }, pid);
    }
    if (verb === "client" && sub === "ls") {
      const clients = this.clients.map((client) => ({
        client_id: client.client_id,
        info: { kind: "gui", name: "rexy" },
        principal: { kind: "peer", pid: client.pid },
        session_ids: client.session_ids,
      }));
      return ok({ clients }, pid);
    }
    if (verb === "api" && sub === "call" && args[2] === "client.perform") {
      const request = JSON.parse(args[3] ?? "{}") as { client_id?: string; action?: string };
      const client = this.clients.find((entry) => entry.client_id === request.client_id);
      if (client === undefined || request.action !== "client.view.shown") return this.missing("client", pid);
      return ok({ result: client.shown }, pid);
    }
    if (verb === "run") return this.run(args, pid);
    if (verb === "send" || verb === "send-key") {
      const found = this.findBlock(after(args, "-b"));
      if (found === undefined) return this.missing("block target", pid);
      if (verb === "send") this.type(found.block, args[args.length - 1] ?? "");
      else if (args[args.length - 1] === "enter") this.enter(found.block);
      return ok("", pid);
    }
    if (verb === "capture") {
      this.clock += this.captureMs;
      const found = this.findBlock(after(args, "-b"));
      if (found === undefined) return this.missing("block target", pid);
      return ok(`${found.block.screen.join("\n")}\n`, pid);
    }
    if (verb === "block" && sub === "close") {
      const id = args[args.length - 1];
      if (this.findBlock(id) === undefined) return this.missing("block target", pid);
      this.closeBlock(id ?? "");
      return ok("", pid);
    }
    return { status: 2, stdout: "", stderr: `fake rex: no answer for ${args.join(" ")}\n`, pid };
  }

  private run(args: readonly string[], pid: number): RexResult {
    const session = this.sessions.find((entry) => entry.session_id === after(args, "-s"));
    if (session === undefined) return this.missing("session target", pid);
    const argv = args.slice(args.indexOf("--") + 1);
    const { window, block } = this.addTab(session, [], after(args, "--label") ?? "");
    Object.assign(block, { argv });
    this.emit(session.session_id, { type: "block_created", block_id: block.block_id });
    this.emit(session.session_id, { type: "block_event", name: "process_changed", block_id: block.block_id, generation: 1 });
    if (this.reportsStart) this.emit(session.session_id, { type: "block_event", name: "process_changed", block_id: block.block_id, generation: 2 });
    const prompt = after(argv, "--prompt");
    if (prompt !== undefined && this.responsive) block.screen.push(prompt);
    return ok({ window_id: window.window_id, block_ids: [block.block_id], revision: 2 }, pid);
  }

  private type(block: FakeBlock, text: string): void {
    block.input += text;
    if (this.responsive) block.screen.push(block.input);
  }

  private enter(block: FakeBlock): void {
    if (this.responsive) block.screen.push(`GOT:${block.input}`);
    block.input = "";
  }

  events(args: readonly string[]): RexStream {
    const pid = this.pid();
    const stream: Stream = { session: after(args, "-s") ?? null, seen: [], wake: new Set(), closed: false };
    this.streams.push(stream);
    this.calls.push(["events", ...args]);
    // A session's stream first reports its own arrival, as the real one does.
    if (stream.session !== null) this.emit(stream.session, { type: "client_connected", pid });
    return {
      pid,
      next: (match, boundMs) =>
        new Promise((settle) => {
          let cancel = (): void => undefined;
          const finish = (found: RexEvent | null): void => {
            cancel();
            stream.wake.delete(check);
            settle(found);
          };
          const check = (): void => {
            const found = stream.seen.find(match);
            if (found !== undefined) finish(found);
          };
          stream.wake.add(check);
          check();
          if (stream.wake.has(check)) cancel = this.schedule(() => finish(null), boundMs);
        }),
      close: () => {
        stream.closed = true;
      },
    };
  }
}
