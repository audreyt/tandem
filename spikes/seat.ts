// allow: SIZE_OK — plan todo 6 names this single spike file as the only deliverable code file
//
// Spike: a second seat on a nested sway session.
//
//   bun run spikes/seat.ts
//
// The run re-executes itself with --live under test/live/guard.sh. The live
// half measures and stages its findings under spikes/tmp; this half publishes
// them only after the guard printed GUARD PASS, so a guard verdict of
// inconclusive (11) or fail (12) never leaves a decision file behind.
//
// What sway 1.12 does, and why the trials are shaped the way they are:
// - sway always creates `seat0` first and makes it a fallback seat unless a
//   fallback setting is configured for it, so the config pins it to false.
// - IPC commands run on `seat0`. `[con_id=N] focus` therefore moves seat0's
//   focus; each seat's focus is read from get_seats, never from get_tree.
// - `seat <name> cursor move|set` moves a cursor without changing keyboard
//   focus; only a button press does. It is used only to stand in for the owner.
// - A window that maps takes the focus of every seat.
// - wtype types on the wl_seat advertised last, so the order of the seat
//   declarations decides where typed text goes.
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, watch, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EXIT } from "../src/core/exit.ts";
import { ensureDir, ensureRuntimeDir } from "../src/core/paths.ts";

const TRIALS = 30;
// Once a phase has failed the variant is lost; later phases only classify.
const PROBE_TRIALS = 3;
// C9: a window may take this long to open (chromium's cold start).
const OPEN_BOUND_MS = 15_000;
// The plan's bound for a capture to turn fresh; an input effect gets the same.
const EFFECT_BOUND_MS = 2_000;
// One swaymsg, hyprctl, grim or wtype call.
const CALL_BOUND_MS = 5_000;
// The helper allows 10 s for the keymap and 5 s for the compositor.
const HELPER_READY_BOUND_MS = 15_000;
const IDLE_WINDOW_MS = 2_000;
const TEXT = "héllo 你好";
const UNIT = "tandem-spike-seat";
const SPIKE_WORKSPACE = "special:tandem-spike";
const HOST_SIZE = { width: 1280, height: 800 } as const;
const HEADLESS_MODE = { width: 1280, height: 800 } as const;
const OWNER_NUDGE = "seat owner cursor move 37 11";
const WL_SEAT_CAPABILITY_POINTER = 1;
const TOOLS = ["sway", "swaymsg", "wtype", "grim", "inotifywait", "xkbcli", "systemd-run", "systemctl", "hyprctl", "python3", "tail", "getconf"] as const;

type Backend = "wayland" | "headless";
type SeatName = "tandem" | "owner";
type FocusMethod = "ipc" | "cursor";
type KeyboardFailure = "reached_other" | "incomplete";
type Verdict = "PASS" | "DEGRADED" | "BLOCKED";
type Rect = { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
type Point = { readonly x: number; readonly y: number };
type Variant = {
  readonly backend: Backend;
  readonly seatOrder: readonly SeatName[];
  readonly helperKeyboard: boolean;
  readonly renderUnfocused: boolean;
};
type ConfigSpec = { readonly backend: Backend; readonly seatOrder: readonly SeatName[]; readonly hostIds: readonly string[] };
type Ran = { readonly code: number | null; readonly stdout: string; readonly stderr: string; readonly timedOut: boolean };
type Hypr = { readonly args: readonly string[]; readonly instance: string };
type HostWindow = { readonly address: string; readonly class: string; readonly title: string; readonly workspace: string; readonly rect: Rect };
type Output = { readonly name: string; readonly rect: Rect; readonly scale: number; readonly width: number; readonly height: number };
type Device = { readonly identifier: string; readonly type: string };
type Seat = { readonly name: string; readonly capabilities: number; readonly focus: number; readonly devices: readonly Device[] };
type LogEvent = Readonly<Record<string, unknown>>;
type Con = { readonly id: number; readonly rect: Rect; readonly windowRect: Rect };
type Fixture = { readonly id: string; readonly pid: number; readonly log: string };
type Placed = Fixture & { readonly con: Con; readonly button: Rect; readonly entry: Rect };
type Session = { readonly pid: number; readonly display: string; readonly host: HostWindow | null };
type Helper = {
  readonly pid: number;
  ask(request: Readonly<Record<string, unknown>>): Promise<void>;
  stop(): Promise<number | null>;
};
type Phase = { readonly run: number; readonly passed: number; readonly failure: string | null };
type Idle = { readonly swayRssKb: number; readonly helperRssKb: number; readonly swayCpuPct: number; readonly helperCpuPct: number };
type VariantRun = {
  readonly variant: Variant;
  readonly configPath: string;
  readonly configSha256: string | null;
  readonly failure: string | null;
  readonly host: HostWindow | null;
  readonly output: Output | null;
  readonly hostIds: readonly string[];
  readonly inputsRaw: string | null;
  readonly seatsRaw: string | null;
  readonly seatProblems: readonly string[] | null;
  readonly focusMethod: FocusMethod | null;
  readonly pointer: Phase | null;
  readonly keyboard: Phase | null;
  readonly keyboardFailure: KeyboardFailure | null;
  readonly capture: Phase | null;
  readonly captureDelaysMs: readonly number[];
  readonly idle: Idle | null;
  readonly passed: boolean;
};
type Attempt = { readonly backend: Backend; readonly rejection: string | null; readonly runs: readonly VariantRun[]; readonly accepted: VariantRun | null };
type MeasuredOn = {
  readonly hyprland: string | null;
  readonly omarchy: string | null;
  readonly sway: string | null;
  readonly rex: string | null;
  readonly date: string;
};

class StepFailure extends Error {}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const isFault = Object.keys(process.env).some((key) => key.startsWith("TANDEM_SPIKE_"));
const faultDir = join(repoRoot, "spikes", "tmp", "fault");
const workDir = isFault ? join(faultDir, "seat-run") : join(repoRoot, "spikes", "tmp", "seat-run");
const stagedDir = join(workDir, "staged");
const livePidFile = join(workDir, "live.pid");
const fixtureDir = join(repoRoot, "spikes", "tmp", "fixtures");
const shippedConfig = join(repoRoot, "seat", "sway.config");
const decisionFile = isFault ? join(faultDir, "seat.json") : join(repoRoot, "config", "defaults", "seat.json");
const reportFile = isFault ? join(faultDir, "seat.md") : join(repoRoot, "spikes", "results", "seat.md");
const launchScript = join(repoRoot, "test", "fixtures", "launch.sh");
const killScript = join(repoRoot, "test", "fixtures", "kill.sh");

// Tandem's runtime seat directory, as the shipped seat will use it.
function seatPaths(): { dir: string; display: string; swaySock: string; inputSock: string } {
  const dir = ensureDir(join(ensureRuntimeDir(), "seat"));
  return { dir, display: join(dir, "display"), swaySock: join(dir, "sway.sock"), inputSock: join(dir, "input.sock") };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function list(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function shellQuote(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

function sha256(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function within<T>(promise: Promise<T>, boundMs: number): Promise<T | undefined> {
  return new Promise((done) => {
    const timer = setTimeout(() => done(undefined), boundMs);
    void promise.then((value) => {
      clearTimeout(timer);
      done(value);
    });
  });
}

async function run(argv: readonly string[], options: { env?: Record<string, string | undefined>; boundMs?: number } = {}): Promise<Ran> {
  const proc = Bun.spawn([...argv], {
    cwd: repoRoot,
    env: options.env ?? process.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: options.boundMs ?? CALL_BOUND_MS,
    killSignal: "SIGKILL",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, stdout, stderr, timedOut: proc.signalCode !== null };
}

// Text from a stream up to and including `marker`; undefined when the stream
// ends or the bound passes first.
async function readUntil(stream: ReadableStream<Uint8Array>, marker: string, boundMs: number): Promise<string | undefined> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const timer = setTimeout(() => void reader.cancel(), boundMs);
  let text = "";
  try {
    while (!text.includes(marker)) {
      const { done, value } = await reader.read();
      if (done) return undefined;
      text += decoder.decode(value, { stream: true });
    }
    return text.slice(0, text.indexOf(marker) + marker.length);
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}

async function eachLine(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of stream) {
    pending += decoder.decode(chunk, { stream: true });
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) onLine(line);
  }
}

// Sends a signal; false when the process is already gone.
function signal(pid: number, name: NodeJS.Signals): boolean {
  try {
    process.kill(pid, name);
    return true;
  } catch (error) {
    if (isRecord(error) && error["code"] === "ESRCH") return false;
    throw error;
  }
}

// ---------------------------------------------------------------- cleanup

const cleanups: Array<() => Promise<void>> = [];
const liveFixtures = new Set<string>();

function defer(step: () => Promise<void>): void {
  cleanups.push(step);
}

// Runs the deferred steps newest first, down to `mark`. A step that fails is
// reported and the rest still run: nothing may be left behind.
async function unwind(mark: number): Promise<void> {
  while (cleanups.length > mark) {
    const step = cleanups.pop();
    if (step === undefined) return;
    try {
      await step();
    } catch (error) {
      console.error(`seat spike: a cleanup step failed: ${message(error)}`);
    }
  }
}

async function stopScope(): Promise<void> {
  await run(["systemctl", "--user", "stop", `${UNIT}.scope`], { boundMs: OPEN_BOUND_MS });
}

async function killFixture(id: string): Promise<void> {
  await run([killScript, "--id", id], { boundMs: OPEN_BOUND_MS });
  liveFixtures.delete(id);
}

// Ends everything a seat run can leave behind. The orchestrator runs it after
// the guard returned, which is also when the host window records may go: the
// guard reads them once the guarded command has ended.
async function sweep(): Promise<void> {
  await stopScope();
  if (existsSync(fixtureDir)) {
    for (const name of readdirSync(fixtureDir)) {
      if (name.startsWith("seat-") && name.endsWith(".json")) await killFixture(basename(name, ".json"));
    }
  }
  const paths = seatPaths();
  for (const path of [paths.display, `${paths.display}.tmp`, paths.swaySock, paths.inputSock]) rmSync(path, { force: true });
}

// ---------------------------------------------------------------- watching

type DirWatch = { next(path: string, boundMs: number): Promise<boolean>; close(): void };

// inotifywait on whole directories, established before the caller triggers
// anything, so a file that appears afterwards cannot be missed.
async function watchDirs(dirs: readonly string[]): Promise<DirWatch> {
  const proc = Bun.spawn(["inotifywait", "-m", "-e", "close_write", "-e", "moved_to", "--format", "%w\t%f", ...dirs], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  if ((await readUntil(proc.stderr, "Watches established", CALL_BOUND_MS)) === undefined) {
    proc.kill();
    throw new StepFailure("inotifywait could not watch the seat directories");
  }
  const seen = new Set<string>();
  const waiting = new Set<() => void>();
  void eachLine(proc.stdout, (line) => {
    const [dir = "", file = ""] = line.split("\t");
    seen.add(join(dir, file));
    for (const wake of [...waiting]) wake();
  });
  return {
    next: (path, boundMs) =>
      new Promise((done) => {
        const timer = setTimeout(() => {
          waiting.delete(check);
          done(false);
        }, boundMs);
        const check = (): void => {
          if (!seen.has(path)) return;
          clearTimeout(timer);
          waiting.delete(check);
          done(true);
        };
        waiting.add(check);
        check();
      }),
    close: () => proc.kill(),
  };
}

function logSize(path: string): number {
  return statSync(path).size;
}

// The complete JSON lines a fixture logged from byte offset `from`.
function logEvents(path: string, from: number): readonly LogEvent[] {
  const text = readFileSync(path).subarray(from).toString("utf8");
  const events: LogEvent[] = [];
  for (const line of text.slice(0, text.lastIndexOf("\n") + 1).split("\n")) {
    if (line === "") continue;
    const parsed: unknown = JSON.parse(line);
    if (isRecord(parsed)) events.push(parsed);
  }
  return events;
}

// Waits for a fixture log to show what `pick` looks for: subscribed first,
// then checked, then bounded.
function awaitLog<T>(path: string, from: number, pick: (events: readonly LogEvent[]) => T | undefined, boundMs: number): Promise<T | undefined> {
  return new Promise((done) => {
    let settled = false;
    const finish = (value: T | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      watcher.close();
      done(value);
    };
    const check = (): void => {
      const found = pick(logEvents(path, from));
      if (found !== undefined) finish(found);
    };
    const watcher = watch(path, check);
    const timer = setTimeout(() => finish(undefined), boundMs);
    check();
  });
}

// ---------------------------------------------------------------- hyprland

async function findHypr(): Promise<Hypr | null> {
  const ran = await run(["hyprctl", "-i", "0", "instances", "-j"]);
  if (ran.code !== 0) return null;
  const instances = list(JSON.parse(ran.stdout) as unknown).flatMap((entry) => {
    const name = isRecord(entry) ? entry["instance"] : undefined;
    return typeof name === "string" ? [name] : [];
  });
  const first = instances[0];
  if (first === undefined) return null;
  // C5: plain hyprctl only while the inherited signature names a live instance.
  const inherited = process.env["HYPRLAND_INSTANCE_SIGNATURE"];
  return inherited !== undefined && instances.includes(inherited) ? { args: [], instance: inherited } : { args: ["-i", "0"], instance: first };
}

function hyprctl(hypr: Hypr, args: readonly string[]): Promise<Ran> {
  return run(["hyprctl", ...hypr.args, ...args]);
}

// C5's config-error check: the non-empty entries of `hyprctl -j configerrors`.
async function configErrors(hypr: Hypr): Promise<readonly string[]> {
  const ran = await hyprctl(hypr, ["-j", "configerrors"]);
  if (ran.code !== 0) throw new StepFailure(`hyprctl configerrors failed: ${ran.stderr.trim()}`);
  return list(JSON.parse(ran.stdout) as unknown).flatMap((entry) => (typeof entry === "string" && entry !== "" ? [entry] : []));
}

type OpenEvents = { count(): number; beyond(count: number, boundMs: number): Promise<boolean>; close(): void };

// Counts the compositor's openwindow events from the moment it connects.
function openEvents(hypr: Hypr): Promise<OpenEvents> {
  const runtime = process.env["XDG_RUNTIME_DIR"] ?? "";
  return new Promise((ready, refuse) => {
    const socket = createConnection(join(runtime, "hypr", hypr.instance, ".socket2.sock"));
    const waiting = new Set<() => void>();
    let opened = 0;
    let pending = "";
    socket.setEncoding("utf8");
    socket.on("error", (error) => refuse(new StepFailure(`cannot read the compositor's event stream: ${error.message}`)));
    socket.on("data", (chunk: string) => {
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      opened += lines.filter((line) => line.startsWith("openwindow>>")).length;
      for (const wake of [...waiting]) wake();
    });
    socket.on("connect", () =>
      ready({
        count: () => opened,
        beyond: (count, boundMs) =>
          new Promise((done) => {
            const timer = setTimeout(() => {
              waiting.delete(check);
              done(false);
            }, boundMs);
            const check = (): void => {
              if (opened <= count) return;
              clearTimeout(timer);
              waiting.delete(check);
              done(true);
            };
            waiting.add(check);
            check();
          }),
        close: () => socket.destroy(),
      }),
    );
  });
}

function pair(value: unknown): readonly [number, number] | undefined {
  const [first, second] = list(value);
  return typeof first === "number" && typeof second === "number" ? [first, second] : undefined;
}

async function hostWindowOf(hypr: Hypr, pid: number): Promise<HostWindow | undefined> {
  const ran = await hyprctl(hypr, ["-j", "clients"]);
  if (ran.code !== 0) throw new StepFailure(`hyprctl clients failed: ${ran.stderr.trim()}`);
  for (const client of list(JSON.parse(ran.stdout) as unknown)) {
    if (!isRecord(client) || client["pid"] !== pid) continue;
    const at = pair(client["at"]);
    const size = pair(client["size"]);
    const workspace = isRecord(client["workspace"]) ? client["workspace"]["name"] : undefined;
    const { address, class: windowClass, title } = client;
    if (at === undefined || size === undefined || typeof workspace !== "string" || typeof address !== "string") continue;
    return {
      address,
      class: typeof windowClass === "string" ? windowClass : "",
      title: typeof title === "string" ? title : "",
      workspace,
      rect: { x: at[0], y: at[1], width: size[0], height: size[1] },
    };
  }
  return undefined;
}

// ---------------------------------------------------------------- sway

// The seat configuration for one backend and one order of seat declarations.
// The file this writes for the passing run is shipped byte for byte.
export function renderSwayConfig(spec: ConfigSpec): string {
  const seats: Record<SeatName, readonly string[]> = {
    tandem: ["# Tandem's own virtual devices land on the fallback seat.", "seat tandem fallback true"],
    owner: [
      "# Every host-backed input device belongs to the owner, by identifier.",
      "seat owner fallback false",
      ...spec.hostIds.map((id) => `seat owner attach ${id}`),
    ],
  };
  const lines = [
    "# Tandem seat: the nested sway session an agent works in, on a seat of its own.",
    "# Written by spikes/seat.ts from the run it measured. config/defaults/seat.json",
    "# records this file's sha256 as config_sha256, so do not edit it by hand.",
    "# No bar is declared, so sway starts none.",
    "",
    "default_border none",
    "output * bg #202020 solid_color",
    ...(spec.backend === "headless" ? [`output * mode ${HEADLESS_MODE.width}x${HEADLESS_MODE.height} scale 1`] : []),
    "xwayland enable",
    "focus_follows_mouse yes",
    "# An application inside the seat cannot take keyboard focus by asking for it.",
    "focus_on_window_activation none",
    "",
    "# The order of these declarations is measured: wtype types on the wl_seat",
    "# advertised last.",
    ...spec.seatOrder.flatMap((name) => seats[name]),
    "# sway always creates seat0 and would make it a second fallback seat.",
    "seat seat0 fallback false",
    "",
    "# Tells Tandem which display is the seat. TANDEM_RUNTIME_DIR overrides the",
    "# runtime directory, as it does in src/core/paths.ts.",
    `exec sh -c 'd="$TANDEM_RUNTIME_DIR" && test -n "$d" || d="$XDG_RUNTIME_DIR/tandem" && mkdir -p "$d/seat" && echo "$WAYLAND_DISPLAY" > "$d/seat/display.tmp" && mv "$d/seat/display.tmp" "$d/seat/display"'`,
  ];
  return `${lines.join("\n")}\n`;
}

function swayArgs(extra: readonly string[]): readonly string[] {
  return ["swaymsg", "-s", seatPaths().swaySock, "-r", ...extra];
}

async function swayQuery(type: string): Promise<string> {
  const ran = await run(swayArgs(["-t", type]));
  if (ran.code !== 0) throw new StepFailure(`swaymsg -t ${type} failed: ${(ran.stderr || ran.stdout).trim()}`);
  return ran.stdout;
}

async function swayCommand(command: string): Promise<void> {
  const ran = await run(swayArgs(["--", command]));
  const replies = ran.code === 0 ? list(JSON.parse(ran.stdout) as unknown) : [];
  if (replies.length === 0 || !replies.every((reply) => isRecord(reply) && reply["success"] === true)) {
    throw new StepFailure(`sway refused \`${command}\`: ${(ran.stderr || ran.stdout).trim()}`);
  }
}

function parseRect(value: unknown): Rect {
  if (isRecord(value)) {
    const { x, y, width, height } = value;
    if (typeof x === "number" && typeof y === "number" && typeof width === "number" && typeof height === "number") {
      return { x, y, width, height };
    }
  }
  throw new StepFailure("sway reported a rectangle this spike cannot read");
}

function parseDevices(value: unknown): readonly Device[] {
  return list(value).flatMap((entry) => {
    if (!isRecord(entry)) return [];
    const { identifier, type } = entry;
    return typeof identifier === "string" && typeof type === "string" ? [{ identifier, type }] : [];
  });
}

function parseSeats(raw: string): readonly Seat[] {
  return list(JSON.parse(raw) as unknown).flatMap((entry) => {
    if (!isRecord(entry)) return [];
    const { name, capabilities, focus } = entry;
    if (typeof name !== "string" || typeof capabilities !== "number" || typeof focus !== "number") return [];
    return [{ name, capabilities, focus, devices: parseDevices(entry["devices"]) }];
  });
}

async function seatsNow(): Promise<readonly Seat[]> {
  return parseSeats(await swayQuery("get_seats"));
}

async function activeOutput(): Promise<Output> {
  const outputs = list(JSON.parse(await swayQuery("get_outputs")) as unknown).filter((entry) => isRecord(entry) && entry["active"] === true);
  const [only] = outputs;
  if (outputs.length !== 1 || !isRecord(only)) throw new StepFailure(`the seat has ${outputs.length} active outputs, expected one`);
  const mode = only["current_mode"];
  const { name, scale } = only;
  if (!isRecord(mode) || typeof name !== "string" || typeof scale !== "number") throw new StepFailure("sway reported an output this spike cannot read");
  const { width, height } = mode;
  if (typeof width !== "number" || typeof height !== "number") throw new StepFailure("sway reported an output without a mode");
  return { name, scale, width, height, rect: parseRect(only["rect"]) };
}

const IPC_MAGIC = "i3-ipc";
const IPC_HEADER_BYTES = IPC_MAGIC.length + 8;
const IPC_SUBSCRIBE = 2;

// Subscribes to sway's window events on its IPC socket and resolves once sway
// has accepted the subscription. swaymsg prints nothing for a subscription
// that was accepted, so only the socket shows when events have begun to flow.
// The header carries the payload length and the message type in the host's
// byte order.
function windowEvents(onEvent: () => void): Promise<{ close(): void }> {
  return new Promise((ready, refuse) => {
    const socket = createConnection(seatPaths().swaySock);
    const timer = setTimeout(() => socket.destroy(new Error("sway did not answer")), CALL_BOUND_MS);
    let pending = Buffer.alloc(0);
    let subscribed = false;
    socket.on("error", (error) => {
      clearTimeout(timer);
      refuse(new StepFailure(`sway refused the window subscription: ${error.message}`));
    });
    socket.on("connect", () => {
      const payload = Buffer.from('["window"]');
      socket.write(Buffer.concat([Buffer.from(IPC_MAGIC), Buffer.from(new Uint32Array([payload.length, IPC_SUBSCRIBE]).buffer), payload]));
    });
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= IPC_HEADER_BYTES) {
        const [length = 0, type = 0] = new Uint32Array(new Uint8Array(pending.subarray(IPC_MAGIC.length, IPC_HEADER_BYTES)).buffer);
        if (pending.length < IPC_HEADER_BYTES + length) return;
        const body = pending.subarray(IPC_HEADER_BYTES, IPC_HEADER_BYTES + length).toString("utf8");
        pending = pending.subarray(IPC_HEADER_BYTES + length);
        if (subscribed) {
          onEvent();
          continue;
        }
        clearTimeout(timer);
        const reply: unknown = JSON.parse(body);
        if (type !== IPC_SUBSCRIBE || !isRecord(reply) || reply["success"] !== true) {
          socket.destroy();
          refuse(new StepFailure(`sway refused the window subscription: ${body}`));
          return;
        }
        subscribed = true;
        ready({ close: () => socket.destroy() });
      }
    });
  });
}

function findCon(node: unknown, pid: number): Con | undefined {
  if (!isRecord(node)) return undefined;
  if (node["pid"] === pid && typeof node["id"] === "number") {
    return { id: node["id"], rect: parseRect(node["rect"]), windowRect: parseRect(node["window_rect"]) };
  }
  for (const child of [...list(node["nodes"]), ...list(node["floating_nodes"])]) {
    const found = findCon(child, pid);
    if (found !== undefined) return found;
  }
  return undefined;
}

// Starts sway in its scope unit and waits for the display file it writes.
// The wayland backend is launched by Hyprland with the rule the shipped seat
// will use, so its window opens hidden and without focus.
async function startSway(variant: Variant, configPath: string, tag: string, hypr: Hypr | null): Promise<Session> {
  const paths = seatPaths();
  const pidFile = join(workDir, `sway-${tag}.pid`);
  const logFile = join(workDir, `sway-${tag}.log`);
  // sway honours SWAYSOCK only while that path does not exist.
  for (const stale of [paths.display, paths.swaySock, paths.inputSock, pidFile, logFile]) rmSync(stale, { force: true });
  const env = [`WLR_BACKENDS=${variant.backend}`, `SWAYSOCK=${paths.swaySock}`, `PATH=${process.env["PATH"] ?? ""}`];
  const runtimeOverride = process.env["TANDEM_RUNTIME_DIR"];
  if (runtimeOverride !== undefined && runtimeOverride !== "") env.push(`TANDEM_RUNTIME_DIR=${runtimeOverride}`);
  // Every step execs in place, so the recorded pid is sway's own pid and the
  // pid of the window Hyprland opens for it.
  const inner = `echo $$ >${shellQuote(pidFile)}; exec systemd-run --user --scope --unit=${UNIT} --collect --quiet env ${env.map(shellQuote).join(" ")} sway -c ${shellQuote(configPath)} >${shellQuote(logFile)} 2>&1 </dev/null`;

  const dirs = await watchDirs([paths.dir, workDir]);
  defer(async () => dirs.close());
  const events = variant.backend === "wayland" && hypr !== null ? await openEvents(hypr) : null;
  if (events !== null) defer(async () => events.close());
  defer(stopScope);

  let hyprSaid = "";
  if (variant.backend === "wayland") {
    if (hypr === null) throw new StepFailure("no Hyprland instance answered");
    const rules = [
      `workspace = "${SPIKE_WORKSPACE} silent"`,
      "float = true",
      "no_initial_focus = true",
      `size = { ${HOST_SIZE.width}, ${HOST_SIZE.height} }`,
      ...(variant.renderUnfocused ? ["render_unfocused = true"] : []),
    ];
    const launched = await hyprctl(hypr, ["dispatch", `hl.dsp.exec_cmd(${JSON.stringify(`setsid bash -c ${shellQuote(inner)}`)}, { ${rules.join(", ")} })`]);
    if (launched.code !== 0) throw new StepFailure(`Hyprland refused the launch: ${(launched.stderr || launched.stdout).trim()}`);
    hyprSaid = ` (hyprctl answered: ${launched.stdout.trim()})`;
  } else {
    Bun.spawn(["setsid", "bash", "-c", inner], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref();
  }

  if (!(await dirs.next(pidFile, OPEN_BOUND_MS))) throw new StepFailure(`the sway launcher never recorded its pid${hyprSaid}`);
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  if (!Number.isInteger(pid) || pid <= 1) throw new StepFailure("the sway launcher recorded no usable pid");
  const gone = Bun.spawn(["tail", `--pid=${pid}`, "-s", "0.05", "-f", "/dev/null"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  defer(async () => gone.kill());
  const outcome = await Promise.race([dirs.next(paths.display, OPEN_BOUND_MS), gone.exited.then(() => "exited" as const)]);
  if (outcome !== true) {
    const log = existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n").slice(-12).join("\n") : "";
    const why = outcome === "exited" ? "sway exited before it wrote its display" : `sway wrote no display within ${OPEN_BOUND_MS / 1000} s`;
    throw new StepFailure(`sway did not start (${why}):\n${log === "" ? "(sway printed nothing)" : log}`);
  }
  const display = readFileSync(paths.display, "utf8").trim();
  if (!/^[A-Za-z0-9._-]+$/.test(display) || display === process.env["WAYLAND_DISPLAY"]) {
    throw new StepFailure(`sway recorded an unusable display name: ${JSON.stringify(display)}`);
  }
  if (events === null || hypr === null) return { pid, display, host: null };

  const deadline = Date.now() + OPEN_BOUND_MS;
  for (;;) {
    const seen = events.count();
    const host = await hostWindowOf(hypr, pid);
    if (host !== undefined) {
      // The guard watches the addresses recorded here; kill.sh can end this
      // sway through the same record.
      const started = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").pop()?.split(" ")[19] ?? "";
      mkdirSync(fixtureDir, { recursive: true });
      writeFileSync(
        join(fixtureDir, `seat-host-${tag}.json`),
        `${JSON.stringify({ id: `seat-host-${tag}`, app: "sway", pid, pgid: pid, started, address: host.address, class: host.class, temp_dirs: [] })}\n`,
      );
      if (host.workspace !== SPIKE_WORKSPACE) throw new StepFailure(`the seat window opened on ${host.workspace}, not on ${SPIKE_WORKSPACE}`);
      return { pid, display, host };
    }
    const left = deadline - Date.now();
    if (left <= 0 || !(await events.beyond(seen, left))) throw new StepFailure("Hyprland opened no window for sway");
  }
}

// ---------------------------------------------------------------- helper and fixtures

function askHelper(request: Readonly<Record<string, unknown>>): Promise<unknown> {
  return new Promise((done, refuse) => {
    const socket = createConnection(seatPaths().inputSock);
    let reply = "";
    socket.setEncoding("utf8");
    socket.setTimeout(CALL_BOUND_MS, () => socket.destroy(new Error("the helper did not answer")));
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", (chunk: string) => {
      reply += chunk;
      if (reply.includes("\n")) socket.end();
    });
    socket.on("error", (error) => refuse(new StepFailure(`helper request failed: ${error.message}`)));
    socket.on("close", () => {
      if (!reply.includes("\n")) refuse(new StepFailure("the helper closed the control socket without a reply"));
      else done(JSON.parse(reply.slice(0, reply.indexOf("\n"))));
    });
  });
}

async function startHelper(display: string, keyboard: boolean, output: Output): Promise<Helper> {
  const argv = ["python3", "-I", join(repoRoot, "helpers", "seat_input.py"), "--display", display, "--seat", "tandem", "--socket", seatPaths().inputSock];
  const proc = Bun.spawn(keyboard ? [...argv, "--keyboard"] : argv, { cwd: repoRoot, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const stderr = new Response(proc.stderr).text();
  const stop = async (): Promise<number | null> => {
    if (proc.exitCode === null) proc.kill("SIGTERM");
    const code = await within(proc.exited, CALL_BOUND_MS);
    if (code !== undefined) return code;
    proc.kill("SIGKILL");
    return null;
  };
  defer(async () => void (await stop()));
  if ((await readUntil(proc.stdout, "\n", HELPER_READY_BOUND_MS)) === undefined) {
    throw new StepFailure(`the helper did not become ready: ${(await within(stderr, CALL_BOUND_MS))?.trim() ?? ""}`);
  }
  const ask = async (request: Readonly<Record<string, unknown>>): Promise<void> => {
    const reply = await askHelper(request);
    if (!isRecord(reply) || reply["ok"] !== true) throw new StepFailure(`the helper refused ${JSON.stringify(request)}: ${JSON.stringify(reply)}`);
    if (reply["width"] !== output.width || reply["height"] !== output.height) {
      throw new StepFailure(`the helper sees a ${String(reply["width"])}x${String(reply["height"])} output, sway reports ${output.width}x${output.height}`);
    }
  };
  await ask({ cmd: "ping" });
  return { pid: proc.pid, ask, stop };
}

function lastAlloc(events: readonly LogEvent[], widget: string): Rect | undefined {
  const found = events.findLast((event) => event["event"] === "alloc" && event["widget"] === widget);
  return found === undefined ? undefined : parseRect(found);
}

async function launchFixture(id: string, display: string): Promise<Fixture> {
  liveFixtures.add(id);
  const ran = await run([launchScript, "gtk4", "--id", id, "--seat", display], { boundMs: OPEN_BOUND_MS });
  const record: unknown = ran.code === 0 ? JSON.parse(ran.stdout) : null;
  if (!isRecord(record) || typeof record["pid"] !== "number" || typeof record["log"] !== "string") {
    throw new StepFailure(`fixture ${id} did not launch: ${ran.stderr.trim()}`);
  }
  return { id, pid: record["pid"], log: record["log"] };
}

// The fixture centres its button and its entry in the window, so a logged
// rectangle agrees with sway's width only once GTK has laid the window out at
// the size sway gave it. A fixture can log a layout before sway maps it, and
// a tiled width can equal the size it opened with, so neither the log nor the
// tree is enough alone.
async function placedNow(fixtures: readonly Fixture[]): Promise<readonly Placed[] | undefined> {
  const tree: unknown = JSON.parse(await swayQuery("get_tree"));
  const placed: Placed[] = [];
  for (const fixture of fixtures) {
    const con = findCon(tree, fixture.pid);
    const events = logEvents(fixture.log, 0);
    const button = lastAlloc(events, "button");
    const entry = lastAlloc(events, "entry");
    if (con === undefined || button === undefined || entry === undefined) return undefined;
    const width = con.windowRect.width;
    if (2 * button.x + button.width !== width || 2 * entry.x + entry.width !== width) return undefined;
    placed.push({ ...fixture, con, button, entry });
  }
  return placed;
}

// Where the fixtures' windows and widgets are once sway and GTK agree. It
// subscribes to sway's window events and to the fixture logs before it looks,
// then looks again on every change, within the bound for a window to open.
async function placeAll(fixtures: readonly Fixture[]): Promise<readonly Placed[]> {
  let wake = (): void => {};
  const ticker = await windowEvents(() => wake());
  const watchers = fixtures.map((fixture) => watch(fixture.log, () => wake()));
  try {
    const deadline = Date.now() + OPEN_BOUND_MS;
    for (;;) {
      const changed = new Promise<true>((done) => {
        wake = () => done(true);
      });
      const placed = await placedNow(fixtures);
      if (placed !== undefined) return placed;
      const left = deadline - Date.now();
      if (left <= 0 || (await within(changed, left)) === undefined) {
        throw new StepFailure(`${fixtures.map((fixture) => fixture.id).join(" and ")} did not settle in the seat's layout within ${OPEN_BOUND_MS / 1000} s`);
      }
    }
  } finally {
    for (const watcher of watchers) watcher.close();
    ticker.close();
  }
}

// A point of a fixture window in sway's layout coordinates.
function inWindow(fixture: Placed, x: number, y: number): Point {
  return { x: fixture.con.rect.x + fixture.con.windowRect.x + x, y: fixture.con.rect.y + fixture.con.windowRect.y + y };
}

function centre(fixture: Placed, widget: Rect): Point {
  return inWindow(fixture, widget.x + widget.width / 2, widget.y + widget.height / 2);
}

// A point of the window that is on no widget, below the last of them.
function quietPoint(fixture: Placed): Point {
  const below = Math.max(fixture.button.y + fixture.button.height, fixture.entry.y + fixture.entry.height) + 16;
  const y = fixture.con.windowRect.height - 16;
  if (y <= below) throw new StepFailure(`fixture ${fixture.id} is too short to have a point clear of its widgets`);
  return inWindow(fixture, fixture.con.windowRect.width / 2, y);
}

// SIGUSR1 makes a fixture log one line from its main loop: once that line is
// there, the input events sent to it earlier have been logged too.
async function settle(fixture: Fixture): Promise<void> {
  const from = logSize(fixture.log);
  signal(fixture.pid, "SIGUSR1");
  const logged = await awaitLog(fixture.log, from, (events) => events.find((event) => event["event"] === "signal"), EFFECT_BOUND_MS);
  if (logged === undefined) throw new StepFailure(`fixture ${fixture.id} did not answer SIGUSR1 within ${EFFECT_BOUND_MS} ms`);
}

// ---------------------------------------------------------------- trials

async function runPhase(limit: number, trial: (index: number) => Promise<void>): Promise<Phase> {
  for (let index = 0; index < limit; index += 1) {
    try {
      await trial(index);
    } catch (error) {
      if (!(error instanceof StepFailure)) throw error;
      return { run: index + 1, passed: index, failure: `trial ${index + 1}: ${error.message}` };
    }
  }
  return { run: limit, passed: limit, failure: null };
}

function fullPass(phase: Phase | null): boolean {
  return phase !== null && phase.failure === null && phase.passed === TRIALS;
}

// Which devices sit on which seat, checked against what isolation requires.
function seatProblems(seats: readonly Seat[], backend: Backend, hostIds: readonly string[], virtualIds: ReadonlySet<string>): readonly string[] {
  const problems: string[] = [];
  const tandem = seats.find((seat) => seat.name === "tandem");
  if (tandem === undefined) return ["there is no seat `tandem`"];
  if (!tandem.devices.some((device) => device.type === "pointer" && virtualIds.has(device.identifier))) {
    problems.push("no virtual pointer is listed under seat `tandem`");
  }
  if ((tandem.capabilities & WL_SEAT_CAPABILITY_POINTER) === 0) problems.push("seat `tandem` has no pointer capability");
  if (backend === "headless") {
    for (const seat of seats) {
      for (const device of seat.devices) {
        if (!virtualIds.has(device.identifier)) problems.push(`${device.identifier} on seat \`${seat.name}\` is not one of Tandem's virtual devices`);
      }
    }
    return problems;
  }
  const owner = seats.find((seat) => seat.name === "owner");
  if (owner === undefined) return [...problems, "there is no seat `owner`"];
  if (hostIds.length === 0) problems.push("no host-backed input device is listed");
  for (const id of hostIds) {
    if (!owner.devices.some((device) => device.identifier === id)) problems.push(`${id} is not listed under seat \`owner\``);
    for (const seat of seats) {
      if (seat.name !== "owner" && seat.devices.some((device) => device.identifier === id)) problems.push(`${id} is listed under seat \`${seat.name}\``);
    }
  }
  return problems;
}

function procSample(pid: number): { rssKb: number; ticks: number } {
  const rss = /^VmRSS:\s+(\d+) kB$/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1];
  const fields = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").pop()?.split(" ") ?? [];
  const ticks = Number(fields[11]) + Number(fields[12]);
  if (rss === undefined || Number.isNaN(ticks)) throw new StepFailure(`cannot read the resource use of pid ${pid}`);
  return { rssKb: Number(rss), ticks };
}

async function idleUse(swayPid: number, helperPid: number): Promise<Idle> {
  const hz = Number((await run(["getconf", "CLK_TCK"])).stdout.trim());
  const before = [procSample(swayPid), procSample(helperPid)] as const;
  // The idle window is the thing measured, so this wait is a real one.
  await Bun.sleep(IDLE_WINDOW_MS);
  const after = [procSample(swayPid), procSample(helperPid)] as const;
  const pct = (index: 0 | 1): number => Math.round(((after[index].ticks - before[index].ticks) / hz / (IDLE_WINDOW_MS / 1000)) * 1000) / 10;
  return { swayRssKb: after[0].rssKb, helperRssKb: after[1].rssKb, swayCpuPct: pct(0), helperCpuPct: pct(1) };
}

async function grimHash(display: string, file: string, boundMs: number): Promise<string | undefined> {
  rmSync(file, { force: true });
  const ran = await run(["grim", file], { env: { ...process.env, WAYLAND_DISPLAY: display }, boundMs });
  return ran.code === 0 && existsSync(file) ? sha256(readFileSync(file)) : undefined;
}

// One full measurement of one variant: start, verify the seats, run the three
// trial sets, measure idle use, and take everything down again.
async function runVariant(variant: Variant, hostIds: readonly string[], tag: string, hypr: Hypr | null, baseline: readonly string[]): Promise<VariantRun> {
  const override = process.env["TANDEM_SPIKE_SEAT_CONFIG"];
  const configPath = override !== undefined && override !== "" ? override : join(workDir, `sway-${tag}.config`);
  if (configPath !== override) writeFileSync(configPath, renderSwayConfig({ backend: variant.backend, seatOrder: variant.seatOrder, hostIds }));
  const found: {
    host: HostWindow | null;
    output: Output | null;
    inputsRaw: string | null;
    seatsRaw: string | null;
    seatProblems: readonly string[] | null;
    focusMethod: FocusMethod | null;
    pointer: Phase | null;
    keyboard: Phase | null;
    keyboardFailure: KeyboardFailure | null;
    capture: Phase | null;
    idle: Idle | null;
  } = { host: null, output: null, inputsRaw: null, seatsRaw: null, seatProblems: null, focusMethod: null, pointer: null, keyboard: null, keyboardFailure: null, capture: null, idle: null };
  const captureDelaysMs: number[] = [];
  let failure: string | null = null;
  const mark = cleanups.length;
  defer(async () => {
    for (const id of [...liveFixtures]) await killFixture(id);
  });
  try {
    const session = await startSway(variant, configPath, tag, hypr);
    found.host = session.host;
    if (hypr !== null && variant.backend === "wayland") {
      const added = (await configErrors(hypr)).filter((entry) => !baseline.includes(entry));
      if (added.length > 0) throw new StepFailure(`Hyprland reports a config error after the launch: ${added.join("; ")}`);
    }
    const output = await activeOutput();
    found.output = output;
    if (variant.backend === "headless" && (output.width !== HEADLESS_MODE.width || output.height !== HEADLESS_MODE.height || output.scale !== 1)) {
      throw new StepFailure(`the headless output is ${output.width}x${output.height} at scale ${output.scale}`);
    }
    const toPixels = (point: Point): Point => ({ x: Math.round((point.x - output.rect.x) * output.scale), y: Math.round((point.y - output.rect.y) * output.scale) });

    // Whatever sway lists before Tandem's helper connects is host-backed.
    found.inputsRaw = await swayQuery("get_inputs");
    const before = parseDevices(JSON.parse(found.inputsRaw) as unknown).map((device) => device.identifier);
    if (variant.backend === "headless" ? before.length > 0 : [...before].sort().join("\n") !== [...hostIds].sort().join("\n")) {
      throw new StepFailure(`sway lists these input devices before the helper connects: ${before.join(", ") || "none"}`);
    }

    const helper = await startHelper(session.display, variant.helperKeyboard, output);
    const moveTo = (point: Point): Promise<void> => helper.ask({ cmd: "move", ...toPixels(point) });
    const click = async (): Promise<void> => {
      await helper.ask({ cmd: "button", button: "left", state: "pressed" });
      await helper.ask({ cmd: "button", button: "left", state: "released" });
    };
    found.seatsRaw = await swayQuery("get_seats");
    const seats = parseSeats(found.seatsRaw);
    const virtualIds = new Set(seats.flatMap((seat) => seat.devices.map((device) => device.identifier)).filter((id) => !before.includes(id)));
    found.seatProblems = seatProblems(seats, variant.backend, hostIds, virtualIds);
    if (found.seatProblems.length > 0) throw new StepFailure(`seat membership: ${found.seatProblems.join("; ")}`);

    // B opens beside A and maps last, so every seat starts with its focus on B.
    const launchedA = await launchFixture(`seat-a-${tag}`, session.display);
    const launchedB = await launchFixture(`seat-b-${tag}`, session.display);
    const [a, b] = await placeAll([launchedA, launchedB]);
    if (a === undefined || b === undefined) throw new StepFailure("the two fixtures were not placed");
    const hasOwner = variant.backend === "wayland";
    const focusOf = async (name: string): Promise<number | undefined> => (await seatsNow()).find((seat) => seat.name === name)?.focus;

    // (i) pointer: the click lands in A while the owner's cursor moves.
    let expected = "on";
    found.pointer = await runPhase(TRIALS, async () => {
      const fromA = logSize(a.log);
      const fromB = logSize(b.log);
      await moveTo(centre(a, a.button));
      if (hasOwner) await swayCommand(OWNER_NUDGE);
      await click();
      const toggled = await awaitLog(a.log, fromA, (events) => events.find((event) => event["event"] === "toggle"), EFFECT_BOUND_MS);
      if (toggled === undefined) throw new StepFailure(`A logged no toggle within ${EFFECT_BOUND_MS} ms`);
      await settle(a);
      await settle(b);
      const inA = logEvents(a.log, fromA);
      const toggles = inA.filter((event) => event["event"] === "toggle");
      const clicks = inA.filter((event) => event["event"] === "click");
      if (toggles.length !== 1 || toggled["state"] !== expected) throw new StepFailure(`A logged ${toggles.length} toggles ending in ${String(toggled["state"])}, expected one to ${expected}`);
      if (clicks.length !== 1 || clicks[0]?.["widget"] !== "button") throw new StepFailure(`A logged ${clicks.length} clicks, expected one on its button`);
      if (logEvents(b.log, fromB).some((event) => event["event"] === "click")) throw new StepFailure("B received a click");
      expected = expected === "on" ? "off" : "on";
    });

    // (ii) keyboard. Clicking A's entry gives it the widget focus inside A.
    const others = (current: readonly Seat[]): readonly Seat[] => current.filter((seat) => seat.name !== "tandem");
    const ownerOnB = async (): Promise<void> => {
      if (!hasOwner || (await focusOf("owner")) === b.con.id) return;
      const point = quietPoint(b);
      await swayCommand(`seat owner cursor set ${Math.round(point.x)} ${Math.round(point.y)}`);
      await swayCommand("seat owner cursor press button1");
      await swayCommand("seat owner cursor release button1");
    };
    const tandemOnA = async (method: FocusMethod): Promise<void> => {
      if (method === "ipc") {
        await swayCommand(`[con_id=${a.con.id}] focus`);
        return;
      }
      await moveTo(quietPoint(b));
      await moveTo(quietPoint(a));
    };
    // Only seat `tandem` may have A focused, or text in A would prove nothing.
    const arrange = async (method: FocusMethod): Promise<void> => {
      await tandemOnA(method);
      if (others(await seatsNow()).some((seat) => seat.name !== "owner" && seat.focus === a.con.id)) await swayCommand(`[con_id=${b.con.id}] focus`);
      await ownerOnB();
      if (method === "ipc") await tandemOnA(method);
    };
    const arranged = (current: readonly Seat[]): boolean =>
      current.find((seat) => seat.name === "tandem")?.focus === a.con.id &&
      others(current).every((seat) => seat.focus !== a.con.id) &&
      (!hasOwner || current.find((seat) => seat.name === "owner")?.focus === b.con.id);

    const keyboardLimit = fullPass(found.pointer) ? TRIALS : PROBE_TRIALS;
    let typed = "";
    found.keyboard = await runPhase(keyboardLimit, async (index) => {
      if (index === 0) {
        const fromA = logSize(a.log);
        await moveTo(centre(a, a.entry));
        await click();
        const hit = await awaitLog(a.log, fromA, (events) => events.find((event) => event["event"] === "click"), EFFECT_BOUND_MS);
        if (hit?.["widget"] !== "entry") throw new StepFailure("the click meant for A's entry did not land on it");
        for (const method of ["ipc", "cursor"] as const) {
          // Park tandem's focus on B first, so a method is seen to move it.
          await moveTo(quietPoint(b));
          if ((await focusOf("tandem")) === a.con.id) await click();
          if ((await focusOf("tandem")) === a.con.id) throw new StepFailure("seat `tandem` could not be moved off A to test a focus method");
          await tandemOnA(method);
          if ((await focusOf("tandem")) === a.con.id) {
            found.focusMethod = method;
            break;
          }
        }
      }
      const method = found.focusMethod;
      if (method === null) throw new StepFailure("neither `[con_id] focus` nor moving the virtual pointer gave seat `tandem` focus on A");
      await arrange(method);
      const current = await seatsNow();
      if (!arranged(current)) throw new StepFailure(`focus could not be arranged: ${current.map((seat) => `${seat.name}=${seat.focus}`).join(", ")} (A=${a.con.id}, B=${b.con.id})`);
      const fromA = logSize(a.log);
      const fromB = logSize(b.log);
      const want = typed + TEXT;
      const ran = await run(["wtype", TEXT], { env: { ...process.env, WAYLAND_DISPLAY: session.display } });
      if (ran.code !== 0) throw new StepFailure(`wtype failed: ${ran.stderr.trim()}`);
      const arrived = await awaitLog(a.log, fromA, (events) => events.find((event) => event["event"] === "text" && event["text"] === want), EFFECT_BOUND_MS);
      await settle(b);
      const inB = logEvents(b.log, fromB).filter((event) => event["event"] === "key" || event["event"] === "text");
      if (inB.length > 0) {
        found.keyboardFailure = "reached_other";
        throw new StepFailure(`typed text reached B (${inB.length} key or text events)`);
      }
      if (arrived === undefined) {
        found.keyboardFailure = "incomplete";
        const got = logEvents(a.log, fromA).findLast((event) => event["event"] === "text")?.["text"];
        throw new StepFailure(`A did not receive the whole text within ${EFFECT_BOUND_MS} ms: got ${JSON.stringify(typeof got === "string" ? got.slice(typed.length) : "")}`);
      }
      typed = want;
    });

    // (iii) capture. SIGUSR1 recolours a fixture once, so every trial uses a
    // fresh one.
    const shot = join(workDir, `seat-${tag}.png`);
    const captureLimit = fullPass(found.pointer) && fullPass(found.keyboard) ? TRIALS : PROBE_TRIALS;
    found.capture = await runPhase(captureLimit, async (index) => {
      const fresh = await launchFixture(`seat-cap-${tag}-${index}`, session.display);
      try {
        await placeAll([fresh]);
        let still = await grimHash(session.display, shot, CALL_BOUND_MS);
        const settleBy = Date.now() + EFFECT_BOUND_MS;
        for (;;) {
          const again = await grimHash(session.display, shot, CALL_BOUND_MS);
          if (still === undefined || again === undefined) throw new StepFailure("grim returned no capture of the seat");
          if (again === still) break;
          if (Date.now() > settleBy) throw new StepFailure("the seat image never settled before the signal");
          still = again;
        }
        signal(fresh.pid, "SIGUSR1");
        const sent = Date.now();
        for (;;) {
          const left = EFFECT_BOUND_MS - (Date.now() - sent);
          if (left <= 0) throw new StepFailure(`the capture was still stale ${EFFECT_BOUND_MS} ms after SIGUSR1`);
          const after = await grimHash(session.display, shot, left);
          if (after !== undefined && after !== still) break;
        }
        captureDelaysMs.push(Date.now() - sent);
      } finally {
        await killFixture(fresh.id);
        rmSync(shot, { force: true });
      }
    });

    found.idle = await idleUse(session.pid, helper.pid);
    const helperExit = await helper.stop();
    if (helperExit !== 0 || existsSync(seatPaths().inputSock)) throw new StepFailure(`the helper did not exit cleanly on SIGTERM (status ${String(helperExit)})`);
  } catch (error) {
    failure = message(error);
    console.error(`seat spike: ${variant.backend} variant ${tag}: ${failure}`);
  } finally {
    await unwind(mark);
  }
  const passed = failure === null && fullPass(found.pointer) && fullPass(found.keyboard) && fullPass(found.capture) && found.focusMethod !== null;
  return {
    variant,
    configPath,
    configSha256: existsSync(configPath) ? sha256(readFileSync(configPath)) : null,
    failure,
    hostIds,
    captureDelaysMs,
    passed,
    ...found,
  };
}

// The next variant to try after a failed run, or null when nothing the plan
// allows is left. Each remedy applies once: swapped seat declarations, the
// idle helper keyboard, the render_unfocused launch rule.
export function nextVariant(variant: Variant, run: Pick<VariantRun, "failure" | "pointer" | "keyboard" | "keyboardFailure" | "capture" | "host">): Variant | null {
  const wayland = variant.backend === "wayland";
  const swap = wayland && variant.seatOrder[0] === "tandem" && run.keyboardFailure === "reached_other";
  const keyboard = !variant.helperKeyboard && run.keyboardFailure === "incomplete";
  const hiddenFailed = run.failure !== null || !fullPass(run.pointer) || !fullPass(run.capture) || (!fullPass(run.keyboard) && !swap && !keyboard);
  // Without a host window sway never started, and no window rule can help.
  const render = wayland && !variant.renderUnfocused && run.host !== null && hiddenFailed;
  if (!swap && !keyboard && !render) return null;
  return {
    backend: variant.backend,
    seatOrder: swap ? ["owner", "tandem"] : variant.seatOrder,
    helperKeyboard: variant.helperKeyboard || keyboard,
    renderUnfocused: variant.renderUnfocused || render,
  };
}

async function attempt(backend: Backend, hypr: Hypr | null, baseline: readonly string[]): Promise<Attempt> {
  let hostIds: readonly string[] = [];
  if (backend === "wayland") {
    if (hypr === null) return { backend, rejection: "no Hyprland instance answered", runs: [], accepted: null };
    // A first start only to learn the host-backed identifiers: the config the
    // trials run against must already attach them to seat `owner`.
    const probe: Variant = { backend, seatOrder: ["tandem", "owner"], helperKeyboard: false, renderUnfocused: false };
    const override = process.env["TANDEM_SPIKE_SEAT_CONFIG"];
    const probeConfig = override !== undefined && override !== "" ? override : join(workDir, "sway-probe.config");
    if (probeConfig !== override) writeFileSync(probeConfig, renderSwayConfig({ backend, seatOrder: probe.seatOrder, hostIds: [] }));
    const mark = cleanups.length;
    try {
      await startSway(probe, probeConfig, "probe", hypr);
      hostIds = parseDevices(JSON.parse(await swayQuery("get_inputs")) as unknown).map((device) => device.identifier);
    } catch (error) {
      console.error(`seat spike: ${message(error)}`);
      return { backend, rejection: message(error), runs: [], accepted: null };
    } finally {
      await unwind(mark);
    }
    const unsafe = hostIds.filter((id) => !/^[\x21-\x7e]+$/.test(id) || /['"\\;,{}]/.test(id));
    if (hostIds.length === 0 || unsafe.length > 0) {
      return { backend, rejection: hostIds.length === 0 ? "sway lists no host-backed input device" : `identifiers the config cannot carry: ${unsafe.join(", ")}`, runs: [], accepted: null };
    }
  }
  const runs: VariantRun[] = [];
  let variant: Variant | null = { backend, seatOrder: backend === "wayland" ? ["tandem", "owner"] : ["tandem"], helperKeyboard: false, renderUnfocused: false };
  while (variant !== null) {
    const result = await runVariant(variant, hostIds, `${backend}-${runs.length + 1}`, hypr, baseline);
    runs.push(result);
    if (result.passed) return { backend, rejection: null, runs, accepted: result };
    variant = nextVariant(variant, result);
  }
  return { backend, rejection: runs.at(-1)?.failure ?? "the trials did not reach 30 of 30", runs, accepted: null };
}

// ---------------------------------------------------------------- report

async function versionOf(argv: readonly string[], extract: (text: string) => string | undefined): Promise<string | null> {
  if (Bun.which(argv[0] ?? "") === null) return null;
  const ran = await run(argv);
  return ran.code === 0 ? (extract(ran.stdout) ?? null) : null;
}

async function measuredOn(hypr: Hypr | null): Promise<MeasuredOn> {
  const rex = (text: string): string | undefined => {
    const parsed: unknown = JSON.parse(text);
    const version = isRecord(parsed) ? parsed["rex_version"] : undefined;
    return typeof version === "string" ? version : undefined;
  };
  return {
    hyprland: hypr === null ? null : await versionOf(["hyprctl", ...hypr.args, "version"], (text) => /Hyprland\s+(\S+)/.exec(text)?.[1]),
    omarchy: await versionOf(["omarchy", "version"], (text) => text.split("\n").find((line) => line.trim() !== "")?.trim()),
    sway: await versionOf(["sway", "--version"], (text) => /sway\s+version\s+(\S+)/i.exec(text)?.[1]),
    rex: await versionOf(["rex", "whoami", "--json"], rex),
    date: new Date().toISOString().slice(0, 10),
  };
}

function phaseCell(phase: Phase | null): string {
  if (phase === null) return "not run";
  return phase.failure === null ? `${phase.passed}/${TRIALS}` : `${phase.passed}/${TRIALS} (${phase.failure})`;
}

function fenced(raw: string | null): readonly string[] {
  if (raw === null) return ["(not recorded)"];
  return ["```json", JSON.stringify(JSON.parse(raw) as unknown, null, 2), "```"];
}

function p95(values: readonly number[]): number | null {
  const sorted = [...values].sort((x, y) => x - y);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ?? null;
}

export function decisionOf(accepted: VariantRun, measured: MeasuredOn): Readonly<Record<string, unknown>> {
  const wayland = accepted.variant.backend === "wayland";
  return {
    backend: accepted.variant.backend,
    needs_render_unfocused: accepted.variant.renderUnfocused,
    host_window_class: accepted.host?.class ?? null,
    output: accepted.output?.name ?? null,
    width: accepted.output?.width ?? 0,
    height: accepted.output?.height ?? 0,
    pointer_seat: "tandem",
    keyboard_seat: "tandem",
    keyboard_focus_method: accepted.focusMethod,
    helper_keyboard: accepted.variant.helperKeyboard,
    seat_order: accepted.variant.seatOrder,
    config_sha256: accepted.configSha256,
    owner_input: wayland ? "separate" : "none",
    owner_seat: wayland ? "owner" : null,
    host_input_identifiers: accepted.hostIds,
    idle_rss_kb: (accepted.idle?.swayRssKb ?? 0) + (accepted.idle?.helperRssKb ?? 0),
    measured_on: measured,
  };
}

export function reportOf(attempts: readonly Attempt[], accepted: VariantRun | null, measured: MeasuredOn, errorsAdded: readonly string[]): string {
  const verdict: Verdict = accepted === null ? "BLOCKED" : accepted.variant.backend === "wayland" ? "PASS" : "DEGRADED";
  const show = (value: string | null): string => value ?? "unknown";
  const lines: string[] = [
    "# Seat spike: a second seat on nested sway",
    "",
    `Measured on: hyprland=${show(measured.hyprland)}, omarchy=${show(measured.omarchy)}, sway=${show(measured.sway)}, rex=${show(measured.rex)}, date=${measured.date}`,
    "",
    isFault
      ? "Fault injection detected (a TANDEM_SPIKE_* variable is set): outputs written only under spikes/tmp/fault/."
      : "Live run: decision in config/defaults/seat.json, shipped configuration in seat/sway.config.",
    `Hyprland config-error check (C5) after the run: ${errorsAdded.length === 0 ? "nothing new" : errorsAdded.join("; ")}.`,
    "",
    "## Decision rule",
    "",
    `The wayland backend is accepted only at ${TRIALS} of ${TRIALS} for pointer, keyboard and capture, with every host-backed device under seat \`owner\` and none under \`tandem\` (get_seats), and with the owner's cursor moved between each pointer move and press. Otherwise everything reruns on the headless backend; if that does not reach ${TRIALS} of ${TRIALS} either, the verdict is BLOCKED.`,
    "",
    "## Runs",
    "",
    "| Backend | Seat order | Idle keyboard | render_unfocused | Pointer | Keyboard | Capture | Result |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const tried of attempts) {
    for (const one of tried.runs) {
      const { variant } = one;
      lines.push(
        `| ${variant.backend} | ${variant.seatOrder.join(", ")} | ${variant.helperKeyboard} | ${variant.renderUnfocused} | ${phaseCell(one.pointer)} | ${phaseCell(one.keyboard)} | ${phaseCell(one.capture)} | ${one.passed ? "passed" : (one.failure ?? "trials failed").split("\n")[0]?.replaceAll("|", "/")} |`,
      );
    }
    if (tried.accepted === null) lines.push("", `The ${tried.backend} backend was rejected:`, "", "```", tried.rejection ?? "", "```", "");
  }
  if (accepted !== null) {
    const { variant, host, output, idle } = accepted;
    lines.push(
      "",
      "## Accepted configuration",
      "",
      `- Backend: ${variant.backend}; seat declarations in the order ${variant.seatOrder.join(", ")}; config sha256 ${show(accepted.configSha256)}.`,
      host === null
        ? "- Host window: none (headless)."
        : `- Host window: class \`${host.class}\`, title \`${host.title}\`, on ${host.workspace}, at ${host.rect.x},${host.rect.y}, ${host.rect.width}x${host.rect.height}.`,
      output === null ? "- Output: not recorded." : `- Output ${output.name}: mode ${output.width}x${output.height}, scale ${output.scale}, layout ${output.rect.width}x${output.rect.height}.`,
      `- Host-backed input identifiers: ${accepted.hostIds.length === 0 ? "none" : accepted.hostIds.map((id) => `\`${id}\``).join(", ")}.`,
      `- Keyboard: typed with wtype; seat \`tandem\` was given focus by ${accepted.focusMethod === "ipc" ? "`[con_id] focus`" : "moving the virtual pointer into the window"}; idle helper keyboard ${variant.helperKeyboard ? "needed" : "not needed"}.`,
      `- Capture: fresh after SIGUSR1, p95 ${String(p95(accepted.captureDelaysMs))} ms over ${accepted.captureDelaysMs.length} trials; render_unfocused rule ${variant.renderUnfocused ? "needed" : "not needed"}.`,
      idle === null ? "- Idle use: not recorded." : `- Idle use: sway ${idle.swayRssKb} kB RSS, ${idle.swayCpuPct}% CPU; helper ${idle.helperRssKb} kB RSS, ${idle.helperCpuPct}% CPU (over ${IDLE_WINDOW_MS / 1000} s).`,
      "- A host device that appears later is attached to nothing and would land on the fallback seat `tandem`; membership is what get_seats shows at the time.",
      "",
      "### get_inputs before the helper connected",
      "",
      ...fenced(accepted.inputsRaw),
      "",
      "### get_seats with the helper connected",
      "",
      "The virtual pointer is the pointer device under seat `tandem`.",
      "",
      ...fenced(accepted.seatsRaw),
    );
  }
  lines.push("", `VERDICT: ${verdict}`);
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------- the two halves

// The guarded half: measures, and stages the report, the decision and the
// tested configuration under spikes/tmp for the orchestrator to publish.
async function live(): Promise<number> {
  mkdirSync(stagedDir, { recursive: true });
  writeFileSync(livePidFile, `${process.pid}\n`);
  let stopping = false;
  const onSignal = (): void => {
    if (stopping) return;
    stopping = true;
    void unwind(0).then(() => process.exit(130));
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    const missing = TOOLS.filter((tool) => Bun.which(tool) === null);
    if (missing.length > 0) {
      console.error(`seat spike: missing programs: ${missing.join(", ")}`);
      return EXIT.FAILURE;
    }
    await sweep();
    const hypr = await findHypr();
    const baseline = hypr === null ? [] : await configErrors(hypr);
    const attempts = [await attempt("wayland", hypr, baseline)];
    if (attempts[0]?.accepted === null) attempts.push(await attempt("headless", hypr, baseline));
    const accepted = attempts.at(-1)?.accepted ?? null;
    const errorsAdded = hypr === null ? [] : (await configErrors(hypr)).filter((entry) => !baseline.includes(entry));
    const measured = await measuredOn(hypr);
    writeFileSync(join(stagedDir, "seat.md"), reportOf(attempts, accepted, measured, errorsAdded));
    if (accepted !== null) {
      writeFileSync(join(stagedDir, "seat.json"), `${JSON.stringify(decisionOf(accepted, measured), null, 2)}\n`);
      copyFileSync(accepted.configPath, join(stagedDir, "sway.config"));
    }
    return accepted === null ? EXIT.BLOCKED : EXIT.OK;
  } finally {
    await unwind(0);
    rmSync(livePidFile, { force: true });
  }
}

// The unguarded half: runs the live half under the guard and publishes what
// it staged only when the guard passed.
async function orchestrate(): Promise<number> {
  rmSync(stagedDir, { recursive: true, force: true });
  mkdirSync(workDir, { recursive: true });
  const guard = Bun.spawn([join(repoRoot, "test", "live", "guard.sh"), "run", "--", process.execPath, "run", fileURLToPath(import.meta.url), "--live"], {
    cwd: repoRoot,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });
  let interrupted = false;
  // The guard does not pass a signal on, so the live half is told directly.
  const forward = (): void => {
    interrupted = true;
    const pid = existsSync(livePidFile) ? Number(readFileSync(livePidFile, "utf8").trim()) : Number.NaN;
    if (Number.isInteger(pid) && pid > 1) signal(pid, "SIGTERM");
  };
  process.on("SIGINT", forward);
  process.on("SIGTERM", forward);
  let last = "";
  // The stream ends only when the live half has ended too: it holds this pipe.
  await eachLine(guard.stdout, (line) => {
    console.log(line);
    if (line.trim() !== "") last = line.trim();
  });
  const status = await guard.exited;
  await sweep();
  if (interrupted) return 130;
  if (last === "GUARD INCONCLUSIVE") {
    console.error("seat spike: the display is off or locked, so nothing ran and nothing was written; run it again later.");
    return EXIT.INCONCLUSIVE;
  }
  if (last === "GUARD FAIL") {
    console.error("seat spike: a test window became the owner's active window; nothing was written.");
    return EXIT.GUARD_FAIL;
  }
  const stagedReport = join(stagedDir, "seat.md");
  if (last !== "GUARD PASS" || !existsSync(stagedReport)) {
    console.error(`seat spike: the live run ended with status ${status} and staged no report`);
    return EXIT.FAILURE;
  }
  const report = readFileSync(stagedReport, "utf8");
  const verdict = /^VERDICT: (PASS|DEGRADED|BLOCKED)$/m.exec(report.trimEnd().split("\n").at(-1) ?? "")?.[1];
  mkdirSync(dirname(reportFile), { recursive: true });
  writeFileSync(reportFile, report);
  if (verdict !== "PASS" && verdict !== "DEGRADED") {
    console.log(`seat spike: VERDICT: ${verdict ?? "BLOCKED"}`);
    return EXIT.BLOCKED;
  }
  mkdirSync(dirname(decisionFile), { recursive: true });
  copyFileSync(join(stagedDir, "seat.json"), decisionFile);
  if (!isFault) {
    mkdirSync(dirname(shippedConfig), { recursive: true });
    copyFileSync(join(stagedDir, "sway.config"), shippedConfig);
  }
  console.log(`seat spike: VERDICT: ${verdict}`);
  return EXIT.OK;
}

if (import.meta.main) {
  try {
    process.exit(await (process.argv.includes("--live") ? live() : orchestrate()));
  } catch (error) {
    console.error(`seat spike failed: ${message(error)}`);
    process.exit(EXIT.FAILURE);
  }
}
