import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { escapeLuaString } from "../../src/hypr/dispatch.ts";

// A fake compositor for tests: the request socket and the event socket
// under a temporary XDG_RUNTIME_DIR. Queries are answered from
// test/fixtures/hypr or from what the test set, as JSON only when the
// request carries the `j` flag. A dispatched expression is
// really evaluated, by test/support/fake-hl.lua in the system `lua`, against
// the fake's window list, so target assertions and result files behave as
// they do in the compositor. Every request and dispatch is recorded.
//
//   const fake = await FakeHypr.start();
//   try { ... } finally { await fake.stop(); }
//
// start() points XDG_RUNTIME_DIR, HYPRLAND_INSTANCE_SIGNATURE and
// TANDEM_RUNTIME_DIR at the fake; stop() restores them and removes
// everything. Nothing here waits on a clock: await `when(...)` for a state.

const FIXTURES = join(import.meta.dir, "..", "fixtures", "hypr");
const HL_SCRIPT = join(import.meta.dir, "fake-hl.lua");
const ENV_NAMES = ["XDG_RUNTIME_DIR", "HYPRLAND_INSTANCE_SIGNATURE", "TANDEM_RUNTIME_DIR"] as const;

export function fixtureText(name: string): string {
  return readFileSync(join(FIXTURES, name), "utf8");
}

export function fixtureClients(): Record<string, unknown>[] {
  return JSON.parse(fixtureText("clients.json"));
}

export function fixtureEventLines(): string[] {
  return fixtureText("events.txt").split("\n").filter((line) => line !== "");
}

/** A reply that never comes: the request stays open until stop(). */
export const NO_REPLY = Symbol("no reply");
export type FakeReply = string | typeof NO_REPLY;

export interface FakeAction {
  /** The dispatcher's name below hl.dsp, such as "window.close". */
  readonly name: string;
  readonly args: readonly unknown[];
}

export interface FakeDispatch {
  readonly expression: string;
  /** Every dispatcher the expression ran, in order. */
  readonly actions: readonly FakeAction[];
  readonly reply: string;
}

export interface FakeHyprOptions {
  readonly instance?: string;
  readonly clients?: readonly unknown[];
}

// JSON as a Lua table constructor, with the compositor's field names:
// `stableId` in a clients reply is `stable_id` on a Lua window.
function toLua(value: unknown): string {
  if (typeof value === "string") return escapeLuaString(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `{ ${value.map(toLua).join(", ")} }`;
  if (typeof value !== "object" || value === null) return "nil";
  const fields = Object.entries(value).map(([key, item]) => {
    const name = key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
    return `[${escapeLuaString(name)}] = ${toLua(item)}`;
  });
  return `{ ${fields.join(", ")} }`;
}

function listen(server: Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
}

function closed(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

export class FakeHypr {
  /** Every request as it arrived on the request socket. */
  readonly requests: string[] = [];
  readonly dispatches: FakeDispatch[] = [];

  private clients: readonly unknown[];
  private readonly replies = new Map<string, FakeReply>([
    ["activewindow", "{}"],
    ["monitors", "[]"],
    ["layers", "{}"],
    ["binds", "[]"],
    ["configerrors", '[""]'],
  ]);
  private readonly open = new Set<Socket>();
  private readonly subscribers = new Set<Socket>();
  private readonly running = new Set<Promise<void>>();
  private readonly watchers = new Set<() => void>();
  private readonly handlers: ((dispatch: FakeDispatch) => void)[] = [];
  private readonly savedEnv = new Map<string, string | undefined>();
  private evaluations = 0;

  private constructor(
    /** The temporary XDG_RUNTIME_DIR. */
    readonly runtimeDir: string,
    readonly instance: string,
    private readonly requestServer: Server,
    private readonly eventServer: Server,
    options: FakeHyprOptions,
  ) {
    this.clients = options.clients ?? fixtureClients();
    requestServer.on("connection", (socket) => this.track(socket, (text) => this.serve(socket, text)));
    eventServer.on("connection", (socket) => {
      this.subscribers.add(socket);
      this.track(socket, () => undefined);
      this.changed();
    });
  }

  static async start(options: FakeHyprOptions = {}): Promise<FakeHypr> {
    const runtimeDir = mkdtempSync(join(tmpdir(), "tandem-fake-hypr-"));
    const instance = options.instance ?? "fake0";
    const dir = join(runtimeDir, "hypr", instance);
    mkdirSync(dir, { recursive: true });
    const fake = new FakeHypr(runtimeDir, instance, createServer(), createServer(), options);
    await Promise.all([
      listen(fake.requestServer, join(dir, ".socket.sock")),
      listen(fake.eventServer, join(dir, ".socket2.sock")),
    ]);
    for (const name of ENV_NAMES) fake.savedEnv.set(name, process.env[name]);
    process.env["XDG_RUNTIME_DIR"] = runtimeDir;
    process.env["HYPRLAND_INSTANCE_SIGNATURE"] = instance;
    process.env["TANDEM_RUNTIME_DIR"] = join(runtimeDir, "tandem");
    return fake;
  }

  async stop(): Promise<void> {
    for (const socket of this.open) socket.destroy();
    await Promise.all([closed(this.requestServer), closed(this.eventServer), ...this.running]);
    for (const [name, value] of this.savedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(this.runtimeDir, { recursive: true, force: true });
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  /** The window list that `clients` answers and that dispatched Lua sees from now on. */
  setClients(clients: readonly unknown[]): void {
    this.clients = clients;
  }

  /** Fixes the reply to one command ("monitors", "clients", "dispatch", ...).
   * A fixed `dispatch` reply is sent without evaluating the expression. */
  setReply(command: string, reply: FakeReply): void {
    this.replies.set(command, reply);
  }

  /** Called for each dispatch, after it ran and before its reply is sent. */
  onDispatch(handler: (dispatch: FakeDispatch) => void): void {
    this.handlers.push(handler);
  }

  /** Sends event lines to every subscriber. */
  emit(...lines: string[]): void {
    this.emitRaw(lines.map((line) => `${line}\n`).join(""));
  }

  /** Sends bytes as they are, for partial or malformed lines. */
  emitRaw(chunk: string): void {
    for (const socket of this.subscribers) socket.write(chunk);
  }

  /** Ends every event connection, as a compositor that went away does. */
  dropSubscribers(): void {
    for (const socket of this.subscribers) socket.destroy();
  }

  /** Resolves once `condition` holds; it is checked now and after every
   * request, dispatch and subscriber change. */
  when(condition: () => boolean): Promise<void> {
    return new Promise((resolve) => {
      const check = (): void => {
        if (!condition()) return;
        this.watchers.delete(check);
        resolve();
      };
      this.watchers.add(check);
      check();
    });
  }

  private changed(): void {
    for (const watcher of [...this.watchers]) watcher();
  }

  private track(socket: Socket, onText: (text: string) => void): void {
    this.open.add(socket);
    socket.setEncoding("utf8");
    socket.on("data", onText);
    // A client that goes away mid-request is part of what tests do.
    socket.on("error", () => undefined);
    socket.on("close", () => {
      this.open.delete(socket);
      if (this.subscribers.delete(socket)) this.changed();
    });
  }

  private serve(socket: Socket, request: string): void {
    this.requests.push(request);
    const [, flags = "", command = "", argument = ""] = /^([a-z]*)\/(\S+) ?([\s\S]*)$/.exec(request) ?? [];
    const fixed = this.replies.get(command);
    if (command !== "dispatch") {
      const json = fixed ?? (command === "clients" ? JSON.stringify(this.clients) : "unknown request");
      const reply = json === NO_REPLY || flags.includes("j") ? json : `${command}: the plain-text form`;
      if (reply !== NO_REPLY) socket.end(reply);
      this.changed();
      return;
    }
    const work = this.dispatch(argument, fixed).then((reply) => {
      if (reply !== NO_REPLY && !socket.destroyed) socket.end(reply);
      this.changed();
    });
    this.running.add(work);
    void work.finally(() => this.running.delete(work));
  }

  private async dispatch(expression: string, fixed: FakeReply | undefined): Promise<FakeReply> {
    const outcome: { readonly reply: FakeReply; readonly actions: readonly FakeAction[] } =
      fixed === undefined ? await this.evaluate(expression) : { reply: fixed, actions: [] };
    const record: FakeDispatch = {
      expression,
      actions: outcome.actions,
      reply: outcome.reply === NO_REPLY ? "" : outcome.reply,
    };
    this.dispatches.push(record);
    for (const action of record.actions) {
      if (action.name === "event" && typeof action.args[0] === "string") this.emit(`custom>>${action.args[0]}`);
    }
    for (const handler of this.handlers) handler(record);
    return outcome.reply;
  }

  private async evaluate(expression: string): Promise<{ reply: string; actions: FakeAction[] }> {
    this.evaluations += 1;
    const state = join(this.runtimeDir, `fake-windows-${this.evaluations}.lua`);
    writeFileSync(state, `return ${toLua(this.clients)}\n`);
    try {
      const lua = Bun.spawn(["lua", HL_SCRIPT, state], { stdin: Buffer.from(expression), stdout: "pipe", stderr: "pipe" });
      const [out, err, status] = await Promise.all([
        new Response(lua.stdout).text(),
        new Response(lua.stderr).text(),
        lua.exited,
      ]);
      if (status !== 0) return { reply: `error: the fake compositor's lua failed: ${err.trim()}`, actions: [] };
      return JSON.parse(out);
    } finally {
      rmSync(state, { force: true });
    }
  }
}
