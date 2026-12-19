// allow: SIZE_OK — one double: every program it plays answers from the same seat state
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { seatPaths } from "../../src/seat/status.ts";
import type { SeatProcess, SeatSystem } from "../../src/seat/system.ts";
import { fixtureClients } from "./fake-hypr.ts";
import type { FakeHypr } from "./fake-hypr.ts";
import { manualTimers } from "./manual-timers.ts";
import type { ManualTimers } from "./manual-timers.ts";

// A fake of everything the seat does outside the process: doubles for sway
// (through its launch), swaymsg, systemctl and inotifywait, the signals it
// sends and the kernel files it reads. No program is ever started; a call to
// a program no double plays throws. Every call is recorded in order, and
// time is manual: no bound fires unless the test fires it.
//
//   const seat = new FakeSeat();
//   seat.attach(hypr);            // sway "starts" when the compositor is told to launch it
//   await seatUp({ workspace }, seat.system);
//
// The public fields are what the doubles answer; a test changes them to set
// up a fault.

export const SWAY_PID = 424_241;
export const HELPER_PID = 424_242;
export const HOST_STABLE_ID = "5ea7";
const HOST_ADDRESS = "5ea7c0de";
const CGROUP = "/user.slice/user-1000.slice/user@1000.service/app.slice/tandem-seat.scope";
const HELPER_SCRIPT = join(import.meta.dir, "..", "..", "helpers", "seat_input.py");

export const HOST_POINTER = { identifier: "0:0:wayland-pointer-Hyprland", type: "pointer" } as const;
export const HOST_KEYBOARD = { identifier: "0:0:wayland-keyboard-Hyprland", type: "keyboard" } as const;
export const VIRTUAL_POINTER = { identifier: "0:0:wlr_virtual_pointer_v1", type: "pointer" } as const;
export const VIRTUAL_KEYBOARD = { identifier: "0:0:wlr_virtual_keyboard_v1", type: "keyboard" } as const;

type Device = { readonly identifier: string; readonly type: string };

/** A get_seats reply shaped like the one the spike recorded, with `tandem`
 * holding the given devices and every host-backed device under `owner`. */
export function seatsReply(tandem: readonly Device[], others: Readonly<Record<string, readonly Device[]>> = {}): unknown[] {
  const seats = { tandem, owner: [HOST_KEYBOARD, HOST_POINTER], seat0: [], ...others };
  return Object.entries(seats).map(([name, devices]) => ({ name, capabilities: devices.length > 0 ? 3 : 0, focus: 4, devices }));
}

interface Channel {
  readonly stream: ReadableStream<Uint8Array>;
  write(text: string): void;
  end(): void;
}

function channel(): Channel {
  const held: { controller?: ReadableStreamDefaultController<Uint8Array> } = {};
  let open = true;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      held.controller = controller;
    },
    // A reader that has what it wanted stops reading, as one does with a pipe.
    cancel() {
      open = false;
    },
  });
  return {
    stream,
    write: (text) => {
      if (open) held.controller?.enqueue(new TextEncoder().encode(text));
    },
    end: () => {
      if (open) held.controller?.close();
      open = false;
    },
  };
}

function finished(code: number, stdout = "", stderr = ""): SeatProcess {
  const out = channel();
  const err = channel();
  out.write(stdout);
  err.write(stderr);
  out.end();
  err.end();
  return { stdout: out.stream, stderr: err.stream, exited: Promise.resolve(code), kill: () => undefined };
}

interface Watcher {
  readonly events: readonly string[];
  readonly out: Channel;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class FakeSeat {
  /** Everything asked of the system, in order: each argv, and
   * `["signal", pid, name]` for each signal. */
  readonly calls: string[][] = [];
  readonly timers: ManualTimers = manualTimers();

  scope: "active" | "inactive" = "inactive";
  /** The state `systemctl stop` leaves the scope in. */
  stopLeaves: "active" | "inactive" = "inactive";
  swayAnswers = false;
  /** The display sway records; null when it never writes one. */
  display: string | null = "wayland-7";
  seats: readonly unknown[] = seatsReply([]);
  /** What get_seats answers once the helper has attached. */
  seatsWithHelper: readonly unknown[] = seatsReply([VIRTUAL_KEYBOARD, VIRTUAL_POINTER]);
  outputs: unknown = [{ name: "WL-1", active: true, current_mode: { width: 1264, height: 790, refresh: 60_000 } }];
  tree: unknown = {
    id: 1,
    nodes: [{ id: 2, nodes: [{ id: 3, nodes: [{ id: 4, pid: 501, nodes: [], floating_nodes: [] }], floating_nodes: [{ id: 5, pid: 502 }] }] }],
  };
  /** What sway's `exec` of the helper leads to. `manual`: nothing, until the
   * test calls helperStarts(). */
  helper: "attaches" | "serves_without_devices" | "never_starts" | "manual" = "attaches";
  helperHeedsSigterm = true;
  helperRunning = false;
  /** `manual`: the host window opens only when the test calls openHostWindow(). */
  hostWindow: "opens" | "manual" = "opens";
  /** Where the host window opens when that is not where its rule sends it. */
  hostWorkspace: string | null = null;
  /** The windows the compositor holds besides the seat's host window. */
  clients: readonly unknown[] = [];

  readonly system: SeatSystem = {
    spawn: (argv) => this.spawn(argv),
    launch: (argv) => {
      this.record(argv);
      this.swayStarts();
    },
    signal: (pid, name) => {
      this.record(["signal", String(pid), name]);
      if (pid === HELPER_PID && this.helperRunning && this.helperHeedsSigterm) this.helperStops();
    },
    readText: (path) => this.readText(path),
    schedule: this.timers.schedule,
  };

  private hypr: FakeHypr | null = null;
  private ruleWorkspace = "";
  private readonly watchers = new Set<Watcher>();
  private readonly conditions = new Set<() => void>();

  /** Makes sway start when `hypr` is told to launch it, as the wayland
   * backend does, and gives the compositor its host window. */
  attach(hypr: FakeHypr): void {
    this.hypr = hypr;
    hypr.onDispatch((sent) => {
      for (const action of sent.actions) {
        const [command, rules] = action.args;
        if (action.name !== "exec_cmd" || typeof command !== "string" || !command.includes("systemd-run")) continue;
        const workspace = isRecord(rules) ? rules["workspace"] : undefined;
        this.ruleWorkspace = typeof workspace === "string" ? workspace.replace(/ silent$/, "") : "";
        this.swayStarts();
        if (this.hostWindow === "opens") this.openHostWindow();
      }
    });
  }

  openHostWindow(): void {
    const workspace = this.hostWorkspace ?? this.ruleWorkspace;
    const host = {
      ...fixtureClients()[0],
      address: `0x${HOST_ADDRESS}`,
      stableId: HOST_STABLE_ID,
      pid: process.pid,
      class: "wlroots",
      initialClass: "wlroots",
      title: "wlroots - WL-1",
      workspace: { address: workspace, type: "special", name: workspace },
      tags: [],
    };
    this.hypr?.setClients([...this.clients, host]);
    this.hypr?.emit(`openwindow>>${HOST_ADDRESS},${workspace},wlroots,wlroots - WL-1`);
  }

  /** The helper binds its control socket; with `attached` its devices are on the seat. */
  helperStarts(attached = true): void {
    this.helperRunning = true;
    if (attached) this.seats = this.seatsWithHelper;
    writeFileSync(seatPaths().inputSock, "");
    this.notify("create", "input.sock");
  }

  /** Resolves once `condition` holds; checked now and after every recorded call. */
  when(condition: () => boolean): Promise<void> {
    return new Promise((resolve) => {
      const check = (): void => {
        if (!condition()) return;
        this.conditions.delete(check);
        resolve();
      };
      this.conditions.add(check);
      check();
    });
  }

  /** The command sway was asked to `exec`, or undefined. */
  helperExec(): string | undefined {
    return this.calls.map((call) => call.at(-1) ?? "").find((last) => last.startsWith("exec "));
  }

  private record(call: readonly string[]): void {
    this.calls.push([...call]);
    for (const check of [...this.conditions]) check();
  }

  private notify(event: string, file: string): void {
    for (const watcher of this.watchers) {
      if (watcher.events.includes(event)) watcher.out.write(`${file}\n`);
    }
  }

  // The pid sway records is this test process, so the host window's
  // fingerprint is a real one.
  private swayStarts(): void {
    // systemd-run refuses a unit name that is still in use, so nothing starts.
    if (this.scope === "active") return;
    const paths = seatPaths();
    this.scope = "active";
    this.swayAnswers = true;
    mkdirSync(paths.dir, { recursive: true });
    writeFileSync(paths.swayPid, `${process.pid}\n`);
    writeFileSync(paths.swaySock, "");
    if (this.display === null) return;
    writeFileSync(paths.display, `${this.display}\n`);
    this.notify("moved_to", "display");
  }

  private helperStops(): void {
    this.helperRunning = false;
    rmSync(seatPaths().inputSock, { force: true });
    this.notify("delete", "input.sock");
  }

  private spawn(argv: readonly string[]): SeatProcess {
    this.record(argv);
    const [program, ...args] = argv;
    switch (program) {
      case "inotifywait":
        return this.watch(args);
      case "systemctl":
        return this.systemctl(args);
      case "swaymsg":
        return this.swaymsg(args);
      default:
        throw new Error(`the seat ran a program no double plays: ${argv.join(" ")}`);
    }
  }

  private watch(args: readonly string[]): SeatProcess {
    const events = args.flatMap((arg, at) => (args[at - 1] === "-e" ? [arg] : []));
    const watcher: Watcher = { events, out: channel() };
    const err = channel();
    err.write("Setting up watches.\nWatches established.\n");
    this.watchers.add(watcher);
    let ended = (_code: number): void => undefined;
    const exited = new Promise<number>((resolve) => {
      ended = resolve;
    });
    return {
      stdout: watcher.out.stream,
      stderr: err.stream,
      exited,
      kill: () => {
        this.watchers.delete(watcher);
        watcher.out.end();
        err.end();
        ended(143);
      },
    };
  }

  private systemctl(args: readonly string[]): SeatProcess {
    switch (args[1]) {
      case "is-active":
        return finished(this.scope === "active" ? 0 : 3, `${this.scope}\n`);
      case "show":
        return finished(0, `${this.scope === "active" ? CGROUP : ""}\n`);
      case "stop":
        this.scope = this.stopLeaves;
        if (this.scope === "inactive") {
          this.swayAnswers = false;
          this.helperRunning = false;
        }
        return finished(0);
      default:
        throw new Error(`the systemctl double does not play: ${args.join(" ")}`);
    }
  }

  private swaymsg(args: readonly string[]): SeatProcess {
    if (!this.swayAnswers) return finished(1, "", "Unable to connect to the sway socket\n");
    const [, , ...request] = args;
    if (request.join(" ") === "-- exit") {
      this.swayAnswers = false;
      return finished(0);
    }
    const [, kind = "", what = ""] = request;
    if (kind === "-t") {
      const replies: Readonly<Record<string, unknown>> = { get_outputs: this.outputs, get_seats: this.seats, get_tree: this.tree };
      return finished(0, JSON.stringify(replies[what]));
    }
    if (!what.startsWith("exec ")) throw new Error(`the swaymsg double does not play: ${args.join(" ")}`);
    if (this.helper === "attaches") this.helperStarts();
    if (this.helper === "serves_without_devices") this.helperStarts(false);
    return finished(0, '[{"success":true}]');
  }

  private readText(path: string): string | null {
    if (path === `/sys/fs/cgroup${CGROUP}/cgroup.procs`) {
      return [SWAY_PID, ...(this.helperRunning ? [HELPER_PID] : [])].map((pid) => `${pid}\n`).join("");
    }
    if (path === `/proc/${SWAY_PID}/cmdline`) return "sway\0-c\0seat/sway.config\0";
    if (path === `/proc/${HELPER_PID}/cmdline` && this.helperRunning) {
      return `${["python3", "-I", HELPER_SCRIPT, "--display", "wayland-7"].join("\0")}\0`;
    }
    return null;
  }
}
