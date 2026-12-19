// allow: SIZE_OK — one double: every program and socket the seat commands reach answers from the same seat state
import type { Socket, UnixSocketListener } from "bun";
import { writeFileSync } from "node:fs";
import type { ChildEnv, SeatHost } from "../../src/seat/nested.ts";
import type { SeatProcess, SeatSystem } from "../../src/seat/system.ts";
import { HOST_KEYBOARD, HOST_POINTER, VIRTUAL_KEYBOARD, VIRTUAL_POINTER } from "./fake-seat.ts";
import { manualTimers } from "./manual-timers.ts";
import type { ManualTimers } from "./manual-timers.ts";

// Doubles for what the seat commands reach outside the process: swaymsg,
// systemctl, wtype and grim (no program is ever started; a call to any other
// program throws), /proc, the timers, and two real Unix sockets: the seat
// input helper's control socket and sway's IPC socket for window events.
// Every call is recorded in order with the environment it was given (null
// for the lifecycle's own calls, which take the process environment).

export const OUTPUT = { width: 1280, height: 800 } as const;
export const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

export interface FakeWindow {
  readonly id: number;
  readonly pid: number;
  readonly app_id?: string | null;
  readonly class?: string;
  readonly title?: string;
  readonly rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  readonly visible?: boolean;
  readonly floating?: boolean;
  /** The tree's `focused` flag, which follows only the default seat. */
  readonly focused?: boolean;
}

export interface SpawnCall {
  readonly argv: readonly string[];
  readonly env: ChildEnv | null;
}

function finished(code: number, stdout = "", stderr = ""): SeatProcess {
  return {
    stdout: new Blob([stdout]).stream(),
    stderr: new Blob([stderr]).stream(),
    exited: Promise.resolve(code),
    kill: () => undefined,
  };
}

function node(window: FakeWindow): Record<string, unknown> {
  return {
    id: window.id,
    type: window.floating === true ? "floating_con" : "con",
    pid: window.pid,
    app_id: window.app_id ?? null,
    name: window.title ?? `window ${window.id}`,
    rect: window.rect,
    visible: window.visible ?? true,
    focused: window.focused ?? false,
    ...(window.class === undefined ? {} : { window_properties: { class: window.class } }),
    nodes: [],
    floating_nodes: [],
  };
}

export class FakeSeatHost implements SeatHost {
  readonly calls: SpawnCall[] = [];
  readonly timers: ManualTimers = manualTimers();
  scope: "active" | "inactive" = "active";
  windows: FakeWindow[] = [];
  /** The container each seat has focused, as `get_seats` reports it. */
  focus: Record<string, number | null> = { tandem: null, owner: null };
  /** Whether `[con_id=N] focus` gives seat `tandem` the focus. */
  ipcFocusLands = true;
  readonly ticks = new Map<number, string>();
  readonly environ = new Map<number, string>();
  wtypeCode = 0;
  grimCode = 0;
  private readonly hooks: ((call: SpawnCall) => void)[] = [];

  readonly system: SeatSystem = {
    spawn: (argv) => this.handle(argv, null),
    launch: (argv) => {
      throw new Error(`the seat commands launched a program: ${argv.join(" ")}`);
    },
    signal: (pid) => {
      throw new Error(`the seat commands signalled pid ${pid}`);
    },
    readText: (path) => this.readText(path),
    schedule: this.timers.schedule,
  };

  spawn(argv: readonly string[], env: ChildEnv): SeatProcess {
    return this.handle(argv, env);
  }

  /** Runs `hook` after each call is recorded, before it answers. */
  onCall(hook: (call: SpawnCall) => void): void {
    this.hooks.push(hook);
  }

  programs(name: string): SpawnCall[] {
    return this.calls.filter((call) => call.argv[0] === name);
  }

  /** The commands swaymsg was asked to run (not its queries). */
  swayCommands(): string[] {
    return this.programs("swaymsg").flatMap((call) => (call.argv[4] === "--" ? [call.argv[5] ?? ""] : []));
  }

  tree(): unknown {
    const tiled = this.windows.filter((window) => window.floating !== true).map(node);
    const floating = this.windows.filter((window) => window.floating === true).map(node);
    const workspace = { id: 3, type: "workspace", nodes: tiled, floating_nodes: floating };
    return { id: 1, type: "root", nodes: [{ id: 2, type: "output", nodes: [workspace], floating_nodes: [] }], floating_nodes: [] };
  }

  seats(): unknown {
    return [
      { name: "owner", focus: this.focus["owner"], devices: [HOST_KEYBOARD, HOST_POINTER] },
      { name: "tandem", focus: this.focus["tandem"], devices: [VIRTUAL_KEYBOARD, VIRTUAL_POINTER] },
      { name: "seat0", focus: 0, devices: [] },
    ];
  }

  private handle(argv: readonly string[], env: ChildEnv | null): SeatProcess {
    const call: SpawnCall = { argv: [...argv], env };
    this.calls.push(call);
    for (const hook of this.hooks) hook(call);
    const [program, ...args] = argv;
    switch (program) {
      case "systemctl":
        return finished(this.scope === "active" ? 0 : 3, `${this.scope}\n`);
      case "swaymsg":
        return this.swaymsg(args);
      case "wtype":
        return finished(this.wtypeCode, "", this.wtypeCode === 0 ? "" : "wtype failed\n");
      case "grim":
        if (this.grimCode === 0) writeFileSync(args.at(-1) ?? "", PNG);
        return finished(this.grimCode);
      default:
        throw new Error(`the seat commands ran a program no double plays: ${argv.join(" ")}`);
    }
  }

  private swaymsg(args: readonly string[]): SeatProcess {
    const [, , , kind, what = ""] = args;
    if (kind === "-t") {
      const replies: Readonly<Record<string, () => unknown>> = {
        get_outputs: () => [{ name: "WL-1", active: true, current_mode: { ...OUTPUT, refresh: 60_000 } }],
        get_seats: () => this.seats(),
        get_tree: () => this.tree(),
      };
      const reply = replies[what];
      if (reply === undefined) throw new Error(`the swaymsg double does not answer ${what}`);
      return finished(0, JSON.stringify(reply()));
    }
    const focus = /^\[con_id=(\d+)\] focus$/.exec(what);
    if (focus !== null) {
      if (this.ipcFocusLands) this.focus["tandem"] = Number(focus[1]);
      return finished(0, '[{"success":true}]');
    }
    if (what.startsWith("exec ")) return finished(0, '[{"success":true}]');
    throw new Error(`the swaymsg double does not play: ${args.join(" ")}`);
  }

  private readText(path: string): string | null {
    const match = /^\/proc\/(\d+)\/(stat|environ)$/.exec(path);
    if (match === null) return null;
    const pid = Number(match[1]);
    if (match[2] === "environ") return this.environ.get(pid) ?? null;
    const ticks = this.ticks.get(pid);
    // Field 22, the start time, comes 20 fields after the closing parenthesis.
    return ticks === undefined ? null : `${pid} (fake app) S ${Array(18).fill("0").join(" ")} ${ticks} 0 0\n`;
  }
}

export class FakeHelper {
  readonly requests: unknown[] = [];
  /** Runs for each request before it is answered. */
  onRequest: (request: unknown) => void = () => undefined;
  private readonly lines = new Map<Socket<undefined>, string>();

  private constructor(private readonly server: UnixSocketListener<undefined>) {}

  static start(path: string): FakeHelper {
    const helper: { current?: FakeHelper } = {};
    const server = Bun.listen<undefined>({
      unix: path,
      socket: {
        data: (socket, data) => helper.current?.receive(socket, data.toString("utf8")),
        close: (socket) => {
          helper.current?.lines.delete(socket);
        },
      },
    });
    helper.current = new FakeHelper(server);
    return helper.current;
  }

  private receive(socket: Socket<undefined>, text: string): void {
    const pending = (this.lines.get(socket) ?? "") + text;
    const lines = pending.split("\n");
    this.lines.set(socket, lines.pop() ?? "");
    for (const line of lines) {
      const request: unknown = JSON.parse(line);
      this.requests.push(request);
      this.onRequest(request);
      socket.write(`${JSON.stringify({ ok: true, seat: "tandem", ...OUTPUT, pressed: [], keyboard: true })}\n`);
    }
  }

  stop(): void {
    this.server.stop(true);
  }
}

const IPC_MAGIC = Buffer.from("i3-ipc", "ascii");
const IPC_SUBSCRIBE = 2;
const IPC_WINDOW_EVENT = 0x80000003;

function ipcMessage(type: number, payload: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  return Buffer.concat([IPC_MAGIC, Buffer.from(new Uint32Array([body.length, type]).buffer), body]);
}

/** sway's IPC socket, as far as a window subscription uses it. */
export class FakeSwayIpc {
  readonly subscriptions: string[] = [];
  private readonly subscribers = new Set<Socket<undefined>>();

  private constructor(private readonly server: UnixSocketListener<undefined>) {}

  static start(path: string): FakeSwayIpc {
    const ipc: { current?: FakeSwayIpc } = {};
    const server = Bun.listen<undefined>({
      unix: path,
      socket: {
        data: (socket, data) => ipc.current?.receive(socket, data),
        close: (socket) => {
          ipc.current?.subscribers.delete(socket);
        },
      },
    });
    ipc.current = new FakeSwayIpc(server);
    return ipc.current;
  }

  private receive(socket: Socket<undefined>, data: Buffer): void {
    const header = IPC_MAGIC.length + 8;
    const [length = 0, type = 0] = new Uint32Array(new Uint8Array(data.subarray(IPC_MAGIC.length, header)).buffer);
    if (type !== IPC_SUBSCRIBE) throw new Error(`the sway IPC double does not play message type ${type}`);
    this.subscriptions.push(data.subarray(header, header + length).toString("utf8"));
    this.subscribers.add(socket);
    socket.write(ipcMessage(IPC_SUBSCRIBE, { success: true }));
  }

  emit(event: unknown): void {
    for (const socket of this.subscribers) socket.write(ipcMessage(IPC_WINDOW_EVENT, event));
  }

  stop(): void {
    this.server.stop(true);
  }
}
