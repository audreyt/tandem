// allow: SIZE_OK — plan todo 10 names this single spike file as the only deliverable code file
//
// Spike: what the accessibility tree offers inside the seat.
//
//   bun run spikes/ax.ts
//   TANDEM_SPIKE_NO_A11Y=1 bun run spikes/ax.ts   (fault: gtk4 starts without accessibility)
//
// The run re-executes itself with --live under test/live/guard.sh. The live
// half starts the seat with `bin/tandem seat up` on special:tandem-spike,
// measures one fixture per toolkit inside it, always brings the seat down
// again and stages its findings under spikes/tmp; this half publishes them
// only after the guard printed GUARD PASS. A run with any TANDEM_SPIKE_*
// variable set writes only under spikes/tmp/fault/.
//
// Every accessibility call goes through helpers/atspi_probe.py, which finds an
// application by its pid alone and never reads anything of a password node.
//
// How each check is confirmed: the gtk4 and qt fixtures log `toggle` and
// `text` lines. The chromium fixture logs nothing; its window title counts the
// clicks the page received, its on/off label is read from the tree, and the
// entry's contents are read back once through AT-SPI after they were set.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EXIT } from "../src/core/exit.ts";

const TRIALS = 30;
const MAX_DEPTH = 20;
// C9: a window may take this long to open (chromium's cold start).
const OPEN_BOUND_MS = 15_000;
// The bound seat.ts gives an input effect to show in a fixture.
const EFFECT_BOUND_MS = 2_000;
// One swaymsg call or one request to the input helper.
const CALL_BOUND_MS = 5_000;
// libatspi waits up to 15 s on an application that registered in the last 15 s.
const PROBE_BOUND_MS = 20_000;
// seat up: the host window may take OPEN_BOUND_MS and the input helper 15 s more.
const SEAT_UP_BOUND_MS = 2 * OPEN_BOUND_MS + CALL_BOUND_MS;
// seat down: the helper gets CALL_BOUND_MS, systemd 15 s to end the scope.
const SEAT_DOWN_BOUND_MS = OPEN_BOUND_MS + 2 * CALL_BOUND_MS;
// seat status: one systemctl call and three sway queries.
const SEAT_STATUS_BOUND_MS = 4 * CALL_BOUND_MS;
const SPIKE_WORKSPACE = "special:tandem-spike";
const TEXT = "ax-text";
const TOOLKITS = ["gtk4", "qt", "chromium"] as const;
const TOOLS = ["python3", "swaymsg", "jq", "setsid", "tail"] as const;
const CHROMIUM_TITLE = / k=\d+ c=(\d+)\b/;

type Toolkit = (typeof TOOLKITS)[number];
type Verdict = "PASS" | "DEGRADED" | "BLOCKED";
type Json = Readonly<Record<string, unknown>>;
type Ran = { readonly code: number | null; readonly stdout: string; readonly stderr: string; readonly timedOut: boolean };
type Rect = { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
type Point = { readonly x: number; readonly y: number };
type Seat = { readonly backend: string; readonly display: string; readonly sock: string; readonly inputSock: string; readonly width: number; readonly height: number };
type Output = { readonly rect: Rect; readonly scale: number };
type Con = { readonly rect: Rect; readonly windowRect: Rect; readonly title: string };
type Fixture = { readonly id: string; readonly toolkit: Toolkit; readonly pid: number; readonly log: string };
type FixtureWatch = { until<T>(check: () => Promise<T | undefined>, boundMs: number): Promise<T | undefined>; close(): void };
type Confirm = () => Promise<void>;
type Toggles = { readonly mark: () => Promise<Confirm> };
type Phase = { readonly passed: number; readonly failure: string | null };
type Placement = { readonly window: Rect; readonly screen: Rect; readonly con: Con; readonly point: Point; readonly alloc: Rect | null };
type ToolkitRun = {
  toolkit: Toolkit;
  a11y: boolean;
  failure: string | null;
  find: Json | null;
  nodeCount: number;
  action: Phase | null;
  text: Phase | null;
  extents: Phase | null;
  placement: Placement | null;
};
type Decision = { readonly node_count: number; readonly action_ok: boolean; readonly text_ok: boolean; readonly extents_ok: boolean };
type MeasuredOn = {
  readonly hyprland: string | null;
  readonly omarchy: string | null;
  readonly sway: string | null;
  readonly rex: string | null;
  readonly date: string;
};
type Outcome = {
  readonly seat: Seat | null;
  readonly alreadyUp: boolean;
  readonly blocked: string | null;
  readonly runs: readonly ToolkitRun[];
  readonly downConfirmed: boolean;
};

class StepFailure extends Error {}
class SeatBlocked extends Error {}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const isFault = Object.keys(process.env).some((key) => key.startsWith("TANDEM_SPIKE_"));
const withoutA11y = process.env["TANDEM_SPIKE_NO_A11Y"] === "1";
const faultDir = join(repoRoot, "spikes", "tmp", "fault");
const workDir = isFault ? join(faultDir, "ax-run") : join(repoRoot, "spikes", "tmp", "ax-run");
const stagedDir = join(workDir, "staged");
const livePidFile = join(workDir, "live.pid");
const fixtureDir = join(repoRoot, "spikes", "tmp", "fixtures");
const decisionFile = isFault ? join(faultDir, "ax.json") : join(repoRoot, "config", "defaults", "ax.json");
const reportFile = isFault ? join(faultDir, "ax.md") : join(repoRoot, "spikes", "results", "ax.md");
const tandemBin = join(repoRoot, "bin", "tandem");
const launchScript = join(repoRoot, "test", "fixtures", "launch.sh");
const killScript = join(repoRoot, "test", "fixtures", "kill.sh");
const probeScript = join(repoRoot, "helpers", "atspi_probe.py");
const guardScript = join(repoRoot, "test", "live", "guard.sh");

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function list(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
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

// Bun.spawn ignores later changes to process.env, so every call names its env.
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

function parseRect(value: unknown): Rect {
  if (isRecord(value)) {
    const { x, y, width, height } = value;
    if (typeof x === "number" && typeof y === "number" && typeof width === "number" && typeof height === "number") {
      return { x, y, width, height };
    }
  }
  throw new StepFailure(`unreadable rectangle: ${JSON.stringify(value)}`);
}

// ---------------------------------------------------------------- the probe

async function probe(command: string, pid: number, extra: readonly string[] = []): Promise<Json> {
  const ran = await run(["python3", "-I", probeScript, command, "--pid", String(pid), "--max-depth", String(MAX_DEPTH), ...extra], { boundMs: PROBE_BOUND_MS });
  const reply = ran.code === 0 ? parseJson(ran.stdout) : undefined;
  if (isRecord(reply)) return reply;
  const error = parseJson(ran.stderr.trim());
  const why = ran.timedOut
    ? `no answer within ${PROBE_BOUND_MS} ms`
    : isRecord(error)
      ? `${String(error["error"])}: ${String(error["message"])}`
      : ran.stderr.trim();
  throw new StepFailure(`atspi_probe ${command} failed (${why})`);
}

// ---------------------------------------------------------------- the seat, through bin/tandem

async function seatStatus(): Promise<Seat | null> {
  const ran = await run([tandemBin, "seat", "status", "--json"], { boundMs: SEAT_STATUS_BOUND_MS });
  const status = ran.code === 0 ? parseJson(ran.stdout.trim()) : undefined;
  if (!isRecord(status)) throw new StepFailure(`bin/tandem seat status failed (exit ${String(ran.code)}): ${(ran.stderr || ran.stdout).trim()}`);
  if (status["up"] !== true) return null;
  const { backend, display, sock, width, height } = status;
  if (typeof backend !== "string" || typeof display !== "string" || typeof sock !== "string" || typeof width !== "number" || typeof height !== "number") {
    throw new StepFailure(`bin/tandem seat status printed an up seat this spike cannot read: ${ran.stdout.trim()}`);
  }
  // The input helper's control socket sits beside sway's in <runtime>/seat.
  return { backend, display, sock, inputSock: join(dirname(sock), "input.sock"), width, height };
}

async function seatUp(): Promise<{ readonly seat: Seat; readonly alreadyUp: boolean }> {
  const ran = await run([tandemBin, "seat", "up", "--workspace", SPIKE_WORKSPACE, "--json"], { boundMs: SEAT_UP_BOUND_MS });
  const reply = parseJson(ran.stdout.trim());
  if (ran.code !== 0 || !isRecord(reply) || reply["ok"] !== true) {
    throw new SeatBlocked(`bin/tandem seat up exited ${String(ran.code)}${ran.timedOut ? " (bound passed)" : ""}: ${(ran.stderr || ran.stdout).trim()}`);
  }
  const seat = await seatStatus();
  if (seat === null) throw new SeatBlocked("bin/tandem seat status reports the seat down right after seat up");
  return { seat, alreadyUp: reply["already_up"] === true };
}

async function seatDown(): Promise<void> {
  const ran = await run([tandemBin, "seat", "down", "--json"], { boundMs: SEAT_DOWN_BOUND_MS });
  if (ran.code !== 0) throw new StepFailure(`bin/tandem seat down exited ${String(ran.code)}: ${(ran.stderr || ran.stdout).trim()}`);
}

// ---------------------------------------------------------------- sway inside the seat

async function swayQuery(seat: Seat, type: string): Promise<unknown> {
  const ran = await run(["swaymsg", "-s", seat.sock, "-r", "-t", type]);
  const reply = ran.code === 0 ? parseJson(ran.stdout) : undefined;
  if (reply === undefined) throw new StepFailure(`swaymsg -t ${type} failed: ${(ran.stderr || ran.stdout).trim()}`);
  return reply;
}

async function activeOutput(seat: Seat): Promise<Output> {
  const outputs = list(await swayQuery(seat, "get_outputs")).filter((entry) => isRecord(entry) && entry["active"] === true);
  const [only] = outputs;
  if (outputs.length !== 1 || !isRecord(only) || typeof only["scale"] !== "number") throw new StepFailure(`the seat has ${outputs.length} active outputs, expected one`);
  return { rect: parseRect(only["rect"]), scale: only["scale"] };
}

function findCon(node: unknown, pid: number): Con | undefined {
  if (!isRecord(node)) return undefined;
  if (node["pid"] === pid && typeof node["id"] === "number") {
    return { rect: parseRect(node["rect"]), windowRect: parseRect(node["window_rect"]), title: typeof node["name"] === "string" ? node["name"] : "" };
  }
  for (const child of [...list(node["nodes"]), ...list(node["floating_nodes"])]) {
    const found = findCon(child, pid);
    if (found !== undefined) return found;
  }
  return undefined;
}

async function conOf(seat: Seat, pid: number): Promise<Con | undefined> {
  return findCon(await swayQuery(seat, "get_tree"), pid);
}

const IPC_MAGIC = "i3-ipc";
const IPC_HEADER_BYTES = IPC_MAGIC.length + 8;
const IPC_SUBSCRIBE = 2;

// sway's window events (open, title, move, close) on its IPC socket; resolves
// once sway has accepted the subscription. The header carries the payload
// length and the message type in the host's byte order.
function windowEvents(sock: string, onEvent: () => void): Promise<{ close(): void }> {
  return new Promise((ready, refuse) => {
    const socket = createConnection(sock);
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
        const reply = parseJson(body);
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

function askHelper(seat: Seat, request: Json): Promise<void> {
  return new Promise((done, refuse) => {
    const socket = createConnection(seat.inputSock);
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
      const parsed = parseJson(reply.slice(0, reply.indexOf("\n")));
      if (isRecord(parsed) && parsed["ok"] === true) done();
      else refuse(new StepFailure(`the helper refused ${JSON.stringify(request)}: ${reply.trim() || "no reply"}`));
    });
  });
}

// ---------------------------------------------------------------- fixtures

const liveFixtures = new Set<string>();

async function killFixture(id: string): Promise<void> {
  await run([killScript, "--id", id], { boundMs: OPEN_BOUND_MS });
  liveFixtures.delete(id);
}

async function killStale(): Promise<void> {
  if (!existsSync(fixtureDir)) return;
  for (const name of readdirSync(fixtureDir)) {
    if (name.startsWith("ax-") && name.endsWith(".json")) await killFixture(basename(name, ".json"));
  }
}

// GTK 4 turns AT-SPI on by default, so a launch without --a11y also has it
// switched off; Qt is on only when asked. Chromium's --force-renderer-accessibility,
// which launch.sh passes for --a11y, builds the page's tree but does not put the
// browser on the accessibility bus: that takes ACCESSIBILITY_ENABLED=1 (or the
// desktop's toolkit-accessibility setting), measured 2026-12-19.
function fixtureEnv(toolkit: Toolkit, a11y: boolean): Record<string, string | undefined> {
  if (a11y) return toolkit === "chromium" ? { ...process.env, ACCESSIBILITY_ENABLED: "1" } : process.env;
  const { QT_LINUX_ACCESSIBILITY_ALWAYS_ON: _qt, ACCESSIBILITY_ENABLED: _chromium, ...rest } = process.env;
  return { ...rest, GTK_A11Y: "none" };
}

async function launchFixture(toolkit: Toolkit, display: string, a11y: boolean): Promise<Fixture> {
  const id = `ax-${toolkit}`;
  liveFixtures.add(id);
  const argv = [launchScript, toolkit, "--id", id, "--seat", display, ...(a11y ? ["--a11y"] : [])];
  const ran = await run(argv, { env: fixtureEnv(toolkit, a11y), boundMs: OPEN_BOUND_MS });
  const record = ran.code === 0 ? parseJson(ran.stdout.trim()) : undefined;
  if (!isRecord(record) || typeof record["pid"] !== "number" || typeof record["log"] !== "string") {
    throw new StepFailure(`launch.sh ${toolkit} failed (exit ${String(ran.code)}): ${ran.stderr.trim()}`);
  }
  return { id, toolkit, pid: record["pid"], log: record["log"] };
}

// The JSON lines a fixture logged from byte offset `from`. Qt writes its own
// warnings into the same stream as plain text.
function logEvents(path: string, from: number): readonly Json[] {
  const text = readFileSync(path).subarray(from).toString("utf8");
  return text
    .slice(0, text.lastIndexOf("\n") + 1)
    .split("\n")
    .flatMap((line) => {
      const parsed = line.startsWith("{") ? parseJson(line) : undefined;
      return isRecord(parsed) ? [parsed] : [];
    });
}

function lastAlloc(path: string): Rect | null {
  const found = logEvents(path, 0).findLast((event) => event["event"] === "alloc" && event["widget"] === "button");
  return found === undefined ? null : parseRect(found);
}

function clicksOf(con: Con | undefined): number | null {
  const counted = con === undefined ? undefined : CHROMIUM_TITLE.exec(con.title)?.[1];
  return counted === undefined ? null : Number(counted);
}

// Calls `onWrite` for every write to a fixture's log, through `tail -f`. Bun's
// file watcher reports one change for writes that land close together (as
// spikes/keys.ts found), so a check that ran between a fixture's `click` and
// `toggle` lines was never woken for the toggle and a click that worked looked
// lost. `-c +1` hands on what the file already holds, so a write made before
// tail opened it still wakes the first wait; `--pid` ends tail with this
// process, however this process ends.
function followLog(path: string, onWrite: () => void): { close(): void } {
  const tail = Bun.spawn(["tail", "-c", "+1", `--pid=${process.pid}`, "-f", path], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  void tail.stdout.pipeTo(new WritableStream({ write: () => onWrite() }));
  return { close: () => tail.kill() };
}

// Wakes on every sway window event and every write to the fixture log. It is
// opened before the first action, so a check made after an action can only
// miss an effect that has not happened yet.
async function watchFixture(seat: Seat, fixture: Fixture): Promise<FixtureWatch> {
  const waiting = new Set<() => void>();
  const wakeAll = (): void => {
    for (const wake of [...waiting]) wake();
  };
  const ticker = await windowEvents(seat.sock, wakeAll);
  const watcher = followLog(fixture.log, wakeAll);
  return {
    async until(check, boundMs) {
      const deadline = Date.now() + boundMs;
      for (;;) {
        let wake = (): void => {};
        const changed = new Promise<true>((done) => {
          wake = () => done(true);
        });
        waiting.add(wake);
        try {
          const value = await check();
          if (value !== undefined) return value;
          const left = deadline - Date.now();
          if (left <= 0 || (await within(changed, left)) === undefined) return undefined;
        } finally {
          waiting.delete(wake);
        }
      }
    },
    close() {
      watcher.close();
      ticker.close();
    },
  };
}

// The window is mapped in the seat and the toolkit has drawn its widgets: the
// gtk4 and qt fixtures log the button's allocation, the page sets its title.
async function ready(seat: Seat, fixture: Fixture, watcher: FixtureWatch): Promise<boolean> {
  const drawn = await watcher.until(async () => {
    const con = await conOf(seat, fixture.pid);
    if (con === undefined) return undefined;
    switch (fixture.toolkit) {
      case "gtk4":
      case "qt":
        return lastAlloc(fixture.log) === null ? undefined : true;
      case "chromium":
        return clicksOf(con) === null ? undefined : true;
      default: {
        const unhandled: never = fixture.toolkit;
        throw new Error(`unhandled toolkit ${String(unhandled)}`);
      }
    }
  }, OPEN_BOUND_MS);
  return drawn === true;
}

// gtk4 and qt: one `toggle` line in the log after the mark.
function logToggles(fixture: Fixture, watcher: FixtureWatch): Toggles {
  return {
    mark: async () => {
      const from = statSync(fixture.log).size;
      return async () => {
        const seen = await watcher.until(async () => (logEvents(fixture.log, from).some((event) => event["event"] === "toggle") ? true : undefined), EFFECT_BOUND_MS);
        if (seen === undefined) throw new StepFailure(`the fixture logged no toggle within ${EFFECT_BOUND_MS} ms`);
      };
    },
  };
}

// chromium: the title's click counter moves, then the label read from the
// tree shows the other state.
function pageToggles(seat: Seat, fixture: Fixture, watcher: FixtureWatch, initial: unknown): Toggles {
  let state = initial;
  return {
    mark: async () => {
      const before = clicksOf(await conOf(seat, fixture.pid));
      if (before === null) throw new StepFailure("the page title shows no click count");
      return async () => {
        const counted = await watcher.until(async () => {
          const now = clicksOf(await conOf(seat, fixture.pid));
          return now !== null && now > before ? now : undefined;
        }, EFFECT_BOUND_MS);
        if (counted === undefined) throw new StepFailure(`the page counted no click within ${EFFECT_BOUND_MS} ms`);
        const after = (await probe("find", fixture.pid))["state"];
        if (typeof after !== "string" || after === state) throw new StepFailure(`the state label did not flip (before ${String(state)}, after ${String(after)})`);
        state = after;
      };
    },
  };
}

// Sets the entry through EditableText and confirms the new contents arrived.
function textSetter(fixture: Fixture, watcher: FixtureWatch): (text: string) => Promise<void> {
  switch (fixture.toolkit) {
    case "gtk4":
    case "qt":
      return async (text) => {
        const from = statSync(fixture.log).size;
        await probe("set-text", fixture.pid, ["--text", text]);
        const seen = await watcher.until(
          async () => (logEvents(fixture.log, from).some((event) => event["event"] === "text" && event["text"] === text) ? true : undefined),
          EFFECT_BOUND_MS,
        );
        if (seen === undefined) throw new StepFailure(`the fixture logged no text ${JSON.stringify(text)} within ${EFFECT_BOUND_MS} ms`);
      };
    case "chromium":
      return async (text) => {
        await probe("set-text", fixture.pid, ["--text", text]);
        const read = (await probe("read-text", fixture.pid))["text"];
        if (read !== text) throw new StepFailure(`the entry reads ${JSON.stringify(read)}, not ${JSON.stringify(text)}`);
      };
    default: {
      const unhandled: never = fixture.toolkit;
      throw new Error(`unhandled toolkit ${String(unhandled)}`);
    }
  }
}

// ---------------------------------------------------------------- trials

async function runPhase(trial: (index: number) => Promise<void>): Promise<Phase> {
  for (let index = 0; index < TRIALS; index += 1) {
    try {
      await trial(index);
    } catch (error) {
      if (!(error instanceof StepFailure)) throw error;
      return { passed: index, failure: `trial ${index + 1}: ${error.message}` };
    }
  }
  return { passed: TRIALS, failure: null };
}

// Window-relative extents plus the container's place in sway's layout give
// seat coordinates; the click goes through the seat's input helper. The
// placement is handed to `placed` before the click, so a click that does not
// land is still reported with the numbers it was aimed by.
async function clickByExtents(seat: Seat, output: Output, fixture: Fixture, toggles: Toggles, placed: (placement: Placement) => void): Promise<void> {
  const extents = await probe("extents", fixture.pid);
  const window = parseRect(extents["window"]);
  const screen = parseRect(extents["screen"]);
  const con = await conOf(seat, fixture.pid);
  if (con === undefined) throw new StepFailure("the fixture's container is gone from the seat");
  const point = { x: con.rect.x + con.windowRect.x + window.x + window.width / 2, y: con.rect.y + con.windowRect.y + window.y + window.height / 2 };
  const pixel = { x: Math.round((point.x - output.rect.x) * output.scale), y: Math.round((point.y - output.rect.y) * output.scale) };
  if (pixel.x < 0 || pixel.y < 0 || pixel.x >= seat.width || pixel.y >= seat.height) {
    throw new StepFailure(`the button's centre ${pixel.x},${pixel.y} lies outside the ${seat.width}x${seat.height} seat`);
  }
  placed({ window, screen, con, point, alloc: fixture.toolkit === "chromium" ? null : lastAlloc(fixture.log) });
  const confirm = await toggles.mark();
  await askHelper(seat, { cmd: "move", x: pixel.x, y: pixel.y });
  await askHelper(seat, { cmd: "button", button: "left", state: "pressed" });
  await askHelper(seat, { cmd: "button", button: "left", state: "released" });
  await confirm();
}

async function measureToolkit(seat: Seat, output: Output, toolkit: Toolkit): Promise<ToolkitRun> {
  const result: ToolkitRun = { toolkit, a11y: !(withoutA11y && toolkit === "gtk4"), failure: null, find: null, nodeCount: 0, action: null, text: null, extents: null, placement: null };
  let watcher: FixtureWatch | null = null;
  try {
    const fixture = await launchFixture(toolkit, seat.display, result.a11y);
    watcher = await watchFixture(seat, fixture);
    const opened = watcher;
    if (!(await ready(seat, fixture, opened))) throw new StepFailure(`${toolkit} did not draw its window in the seat within ${OPEN_BOUND_MS} ms`);
    result.find = await probe("find", fixture.pid);
    const count = result.find["node_count"];
    result.nodeCount = typeof count === "number" ? count : 0;
    // no_tree: the three checks stay false.
    if (result.nodeCount <= 1) return result;
    const toggles = toolkit === "chromium" ? pageToggles(seat, fixture, opened, result.find["state"]) : logToggles(fixture, opened);
    result.action = await runPhase(async () => {
      const confirm = await toggles.mark();
      await probe("action", fixture.pid);
      await confirm();
    });
    const setText = textSetter(fixture, opened);
    result.text = await runPhase(async (index) => {
      // The entry still holds TEXT from the trial before; replacing it with
      // the same text may change nothing the fixture can report.
      if (index > 0) await setText("");
      await setText(TEXT);
    });
    result.extents = await runPhase(async () => {
      await clickByExtents(seat, output, fixture, toggles, (placed) => {
        result.placement ??= placed;
      });
    });
  } catch (error) {
    if (!(error instanceof StepFailure)) throw error;
    result.failure = message(error);
    console.error(`ax spike: ${toolkit}: ${result.failure}`);
  } finally {
    watcher?.close();
    await killFixture(`ax-${toolkit}`);
  }
  return result;
}

function fullPass(phase: Phase | null): boolean {
  return phase !== null && phase.failure === null && phase.passed === TRIALS;
}

function decisionOf(run: ToolkitRun): Decision {
  return { node_count: run.nodeCount, action_ok: fullPass(run.action), text_ok: fullPass(run.text), extents_ok: fullPass(run.extents) };
}

function verdictOf(outcome: Pick<Outcome, "blocked" | "runs">): Verdict {
  if (outcome.blocked !== null) return "BLOCKED";
  const complete = outcome.runs.every((run) => {
    const decision = decisionOf(run);
    return decision.node_count > 1 && decision.action_ok && decision.text_ok && decision.extents_ok;
  });
  return complete && outcome.runs.length === TOOLKITS.length ? "PASS" : "DEGRADED";
}

// ---------------------------------------------------------------- report

async function versionOf(argv: readonly string[], extract: (text: string) => string | undefined): Promise<string | null> {
  if (Bun.which(argv[0] ?? "", { PATH: process.env.PATH ?? "" }) === null) return null;
  const ran = await run(argv);
  return ran.code === 0 ? (extract(ran.stdout) ?? null) : null;
}

// C5: plain hyprctl only while the inherited signature names a live instance.
async function hyprctlArgs(): Promise<readonly string[] | null> {
  if (Bun.which("hyprctl", { PATH: process.env.PATH ?? "" }) === null) return null;
  const ran = await run(["hyprctl", "-i", "0", "instances", "-j"]);
  const instances = list(ran.code === 0 ? parseJson(ran.stdout) : undefined).flatMap((entry) => {
    const name = isRecord(entry) ? entry["instance"] : undefined;
    return typeof name === "string" ? [name] : [];
  });
  if (instances.length === 0) return null;
  const inherited = process.env["HYPRLAND_INSTANCE_SIGNATURE"];
  return inherited !== undefined && instances.includes(inherited) ? [] : ["-i", "0"];
}

async function measuredOn(): Promise<MeasuredOn> {
  const hypr = await hyprctlArgs();
  const rex = (text: string): string | undefined => {
    const parsed = parseJson(text);
    const version = isRecord(parsed) ? parsed["rex_version"] : undefined;
    return typeof version === "string" ? version : undefined;
  };
  return {
    hyprland: hypr === null ? null : await versionOf(["hyprctl", ...hypr, "version"], (text) => /Hyprland\s+(\S+)/.exec(text)?.[1]),
    omarchy: await versionOf(["omarchy", "version"], (text) => text.split("\n").find((line) => line.trim() !== "")?.trim()),
    sway: await versionOf(["sway", "--version"], (text) => /sway\s+version\s+(\S+)/i.exec(text)?.[1]),
    rex: await versionOf(["rex", "whoami", "--json"], rex),
    date: new Date().toISOString().slice(0, 10),
  };
}

function cell(text: string): string {
  return text.split("\n")[0]?.replaceAll("|", "/") ?? "";
}

function phaseCell(phase: Phase | null): string {
  if (phase === null) return "not run";
  return phase.failure === null ? `${phase.passed}/${TRIALS}` : `${phase.passed}/${TRIALS} (${cell(phase.failure)})`;
}

function rectText(rect: Rect): string {
  return `${rect.x},${rect.y} ${rect.width}x${rect.height}`;
}

function reportOf(outcome: Outcome, measured: MeasuredOn): string {
  const verdict = verdictOf(outcome);
  const show = (value: string | null): string => value ?? "unknown";
  const { seat } = outcome;
  const lines: string[] = [
    "# Accessibility spike: AT-SPI inside the seat",
    "",
    `Measured on: hyprland=${show(measured.hyprland)}, omarchy=${show(measured.omarchy)}, sway=${show(measured.sway)}, rex=${show(measured.rex)}, date=${measured.date}`,
    "",
    isFault
      ? "Fault injection detected (a TANDEM_SPIKE_* variable is set): outputs written only under spikes/tmp/fault/."
      : "Live run: decision in config/defaults/ax.json.",
    ...(withoutA11y ? ["TANDEM_SPIKE_NO_A11Y=1: the gtk4 fixture was launched without --a11y and with GTK_A11Y=none (GTK 4 enables AT-SPI by default)."] : []),
    "Fixtures: `test/fixtures/launch.sh <kind> --id ID --seat <display> --a11y`; chromium also gets ACCESSIBILITY_ENABLED=1, without which it never joins the accessibility bus (its --force-renderer-accessibility alone leaves it absent).",
    seat === null
      ? "Seat: did not start."
      : `Seat: \`bin/tandem seat up --workspace ${SPIKE_WORKSPACE}\` (${outcome.alreadyUp ? "it was already up" : "started for this run"}), ${seat.backend} backend, display ${seat.display}, ${seat.width}x${seat.height}.`,
    `Seat after the run: ${outcome.downConfirmed ? "down (`bin/tandem seat status --json` reports up: false)" : "NOT confirmed down"}.`,
    "",
    "## Decision rule",
    "",
    "- `tandem ax` is always present.",
    "- An application that is not on the accessibility bus, or whose tree has 1 node or fewer (walked to depth 20), answers `no_tree`.",
    "- `tandem seat click --ax` is allowed only for toolkits with `extents_ok`.",
    `- A check is true only at ${TRIALS} of ${TRIALS} trials; the first failing trial ends that check.`,
    "- Verdict: PASS when every toolkit has a tree and passes all three checks, DEGRADED otherwise, BLOCKED when the seat did not start.",
    "- The value of a password-role node is never read: helpers/atspi_probe.py reads only its role.",
    "",
  ];
  if (outcome.blocked !== null) {
    lines.push("## Blocked", "", "```", outcome.blocked, "```", "");
  } else {
    lines.push(
      "## Results",
      "",
      "| Toolkit | --a11y | Nodes | Action (do_action 0) | Text (set_text_contents) | Extents click | Note |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      ...outcome.runs.map(
        (run) =>
          `| ${run.toolkit} | ${run.a11y} | ${run.nodeCount}${run.nodeCount <= 1 ? " (no_tree)" : ""} | ${phaseCell(run.action)} | ${phaseCell(run.text)} | ${phaseCell(run.extents)} | ${run.failure === null ? "" : cell(run.failure)} |`,
      ),
      "",
      "Confirmation: gtk4 and qt by their log (`toggle` and `text` lines); chromium by its title's click counter and its on/off label read from the tree, and its entry read back once through AT-SPI.",
      "",
      "## Per toolkit",
    );
    for (const run of outcome.runs) {
      lines.push("", `### ${run.toolkit}`, "");
      const placed = run.placement;
      if (placed !== null) {
        lines.push(
          `- First extents click: window-relative ${rectText(placed.window)}, screen ${rectText(placed.screen)}; container rect ${rectText(placed.con.rect)}, window_rect ${rectText(placed.con.windowRect)}; aimed at ${placed.point.x},${placed.point.y}.`,
          placed.alloc === null ? "- The fixture logs no allocation to compare." : `- The fixture's own button allocation: ${rectText(placed.alloc)}.`,
        );
      }
      lines.push(...(run.find === null ? ["(the probe never answered `find`)"] : ["`atspi_probe.py find`:", "", "```json", JSON.stringify(run.find, null, 2), "```"]));
    }
    lines.push("");
  }
  lines.push(`VERDICT: ${verdict}`);
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------- the two halves

let seatStarted = false;

// Fixtures first, then the seat. Safe to run more than once.
async function teardown(): Promise<void> {
  for (const id of [...liveFixtures]) await killFixture(id);
  if (!seatStarted) return;
  try {
    await seatDown();
    seatStarted = false;
  } catch (error) {
    if (!(error instanceof StepFailure)) throw error;
    console.error(`ax spike: ${error.message}`);
  }
}

async function confirmedDown(): Promise<boolean> {
  try {
    return (await seatStatus()) === null;
  } catch (error) {
    if (!(error instanceof StepFailure)) throw error;
    console.error(`ax spike: ${error.message}`);
    return false;
  }
}

// A seat that does not start, or whose sway shows no single output, blocks
// every later check.
async function measure(): Promise<Outcome> {
  seatStarted = true;
  let started: Awaited<ReturnType<typeof seatUp>>;
  let output: Output;
  try {
    started = await seatUp();
    output = await activeOutput(started.seat);
  } catch (error) {
    if (!(error instanceof SeatBlocked || error instanceof StepFailure)) throw error;
    console.error(`ax spike: ${error.message}`);
    await teardown();
    return { seat: null, alreadyUp: false, blocked: error.message, runs: [], downConfirmed: await confirmedDown() };
  }
  const runs: ToolkitRun[] = [];
  for (const toolkit of TOOLKITS) runs.push(await measureToolkit(started.seat, output, toolkit));
  await teardown();
  return { seat: started.seat, alreadyUp: started.alreadyUp, blocked: null, runs, downConfirmed: await confirmedDown() };
}

// The guarded half: measures, and stages the report and the decision under
// spikes/tmp for the orchestrator to publish.
async function live(): Promise<number> {
  mkdirSync(stagedDir, { recursive: true });
  writeFileSync(livePidFile, `${process.pid}\n`);
  let stopping = false;
  const onSignal = (): void => {
    if (stopping) return;
    stopping = true;
    void teardown().finally(() => process.exit(130));
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    const missing = TOOLS.filter((tool) => Bun.which(tool, { PATH: process.env.PATH ?? "" }) === null);
    if (missing.length > 0) {
      console.error(`ax spike: missing programs: ${missing.join(", ")}`);
      return EXIT.FAILURE;
    }
    await killStale();
    const outcome = await measure();
    const measured = await measuredOn();
    writeFileSync(join(stagedDir, "ax.md"), reportOf(outcome, measured));
    if (outcome.blocked !== null) return EXIT.BLOCKED;
    const decision: Record<string, unknown> = {};
    for (const run of outcome.runs) decision[run.toolkit] = decisionOf(run);
    decision["measured_on"] = measured;
    writeFileSync(join(stagedDir, "ax.json"), `${JSON.stringify(decision, null, 2)}\n`);
    return EXIT.OK;
  } finally {
    await teardown();
    rmSync(livePidFile, { force: true });
  }
}

// Ends what a live half that was killed can leave behind: its fixtures and the seat.
async function sweep(): Promise<void> {
  await killStale();
  try {
    if ((await seatStatus()) !== null) await seatDown();
  } catch (error) {
    if (!(error instanceof StepFailure)) throw error;
    console.error(`ax spike: ${error.message}`);
  }
}

// The unguarded half: runs the live half under the guard and publishes what
// it staged only when the guard passed.
async function orchestrate(): Promise<number> {
  rmSync(stagedDir, { recursive: true, force: true });
  mkdirSync(workDir, { recursive: true });
  const guard = Bun.spawn([guardScript, "run", "--", process.execPath, "run", fileURLToPath(import.meta.url), "--live"], {
    cwd: repoRoot,
    env: process.env,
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
    console.error("ax spike: the display is off or locked, so nothing ran and nothing was written; run it again later.");
    return EXIT.INCONCLUSIVE;
  }
  if (last === "GUARD FAIL") {
    console.error("ax spike: a test window became the owner's active window; nothing was written.");
    return EXIT.GUARD_FAIL;
  }
  const stagedReport = join(stagedDir, "ax.md");
  if (last !== "GUARD PASS" || !existsSync(stagedReport)) {
    console.error(`ax spike: the live run ended with status ${status} and staged no report`);
    return EXIT.FAILURE;
  }
  const report = readFileSync(stagedReport, "utf8");
  const verdict = /^VERDICT: (PASS|DEGRADED|BLOCKED)$/.exec(report.trimEnd().split("\n").at(-1) ?? "")?.[1];
  mkdirSync(dirname(reportFile), { recursive: true });
  writeFileSync(reportFile, report);
  if (verdict !== "PASS" && verdict !== "DEGRADED") {
    console.log(`ax spike: VERDICT: ${verdict ?? "BLOCKED"}`);
    return EXIT.BLOCKED;
  }
  mkdirSync(dirname(decisionFile), { recursive: true });
  copyFileSync(join(stagedDir, "ax.json"), decisionFile);
  console.log(`ax spike: VERDICT: ${verdict}`);
  return EXIT.OK;
}

if (import.meta.main) {
  try {
    process.exit(await (process.argv.includes("--live") ? live() : orchestrate()));
  } catch (error) {
    console.error(`ax spike failed: ${message(error)}`);
    process.exit(EXIT.FAILURE);
  }
}
