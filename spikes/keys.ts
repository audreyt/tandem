// allow: SIZE_OK — plan todo 4 names this single spike file as the only deliverable code file
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { connect, type Socket } from "node:net";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EXIT, type ExitCode } from "../src/core/exit.ts";

type Verdict = "PASS" | "DEGRADED";
type CmdResult = { readonly stdout: string; readonly stderr: string; readonly status: number };
type MeasuredOn = {
  readonly date: string;
  readonly hyprland: string | null;
  readonly omarchy: string | null;
  readonly sway: string | null;
  readonly rex: string | null;
};
const KINDS = ["gtk4", "qt", "chromium", "foot"] as const;
type Kind = (typeof KINDS)[number];
// A window is only ever named by both: the address aims the send, the stable
// id proves inside the compositor that the address still means that window.
type Target = { readonly address: string; readonly stableId: string };
type Fixture = Target & { readonly id: string; readonly kind: Kind; readonly pid: number; readonly log: string };
type Launched = { readonly pid: number; readonly log: string; readonly address: string; readonly stableId: string | null };
// One key press as a fixture reported it. `null` is a field that fixture does not report.
type Arrival = { readonly key: string | null; readonly modifiers: readonly string[] | null };
type Seen = { readonly keys: readonly Arrival[]; readonly focusLost: number; readonly signals: number };
type Decoded = { readonly seen: Seen; readonly consumed: number };
type Expected = { readonly key: string; readonly modifiers: readonly string[] };
type Send = { readonly name: string; readonly expression: string; readonly doneTag: string | null; readonly expected: Expected };
type Step = { readonly delivered: boolean; readonly stuck: boolean; readonly ms: number | null; readonly note: string };
type Trial = { readonly shortcut: Step; readonly text: Step; readonly follow: Step };
type Tally = {
  readonly shortcut: number;
  readonly text: number;
  readonly follow: number;
  readonly passed: number;
  readonly stuck: boolean;
  readonly slowestMs: number | null;
  readonly firstFailure: string | null;
};
type ToolkitResult =
  | { readonly state: "tested"; readonly kind: Kind; readonly pattern: string; readonly tally: Tally }
  | { readonly state: "untested"; readonly kind: Kind; readonly reason: string };
type Collateral =
  | {
      readonly state: "measured";
      readonly focusSwapVisible: boolean;
      readonly strayKey: boolean;
      readonly modifierHeld: boolean;
      readonly pointerMoved: boolean;
      readonly tally: Tally;
      readonly focusLost: number;
      readonly cursor: readonly [string, string];
    }
  | { readonly state: "unmeasured"; readonly reason: string };
type Grammar = { readonly open: RegExp; readonly title: RegExp };
type Nested = { readonly compositor: NestedCompositor; readonly signature: string; readonly wlSocket: string };
// What the run has started and has to end, whatever happens in between.
type RunState = {
  readonly closedTarget: boolean;
  readonly ids: string[];
  nested: Nested | null;
  nestedProcess: { readonly pid: number; readonly started: string } | null;
};

const TRIALS = 30;
const WORKSPACE = "special:tandem-spike";
const GONE = "tandem-keys: target gone";
// A compositor event follows its dispatch within milliseconds; five seconds
// is the bound after which a missing event counts as never sent.
const EVENT_BOUND_MS = 5000;
// A fixture logs a key in the main-loop turn that handles it, milliseconds
// after the compositor call; the report names the slowest arrival seen. One
// second separates late from never, and bounds a fully deaf toolkit to 90 s.
const ARRIVAL_BOUND_MS = 1000;
// C9: 15 s for a window to open; the nested instance gets the same bound.
const WINDOW_BOUND_MS = 15000;
const EXIT_BOUND_MS = 5000;
const SCRIPT_BOUND_MS = 30000;
const GUARD_BOUND_MS = 900000;
const STAGED = ["key-support.json", "keys.md"] as const;
const NOTHING: Seen = { keys: [], focusLost: 0, signals: 0 };

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = resolve(dirname(scriptPath), "..");
const tmpDir = join(repoRoot, "spikes", "tmp");
const fixtureDir = join(tmpDir, "fixtures");
const nestedPidFile = join(tmpDir, "nested.pid");
const nestedConfig = join(repoRoot, "spikes", "nested-hypr.lua");
// Holds the host address of the nested instance's window, where the guard
// reads the addresses of windows the tests own. It outlives the live phase
// so the guard can judge it, and guardedMain removes it.
const nestedRecord = join(fixtureDir, "keys-nested-host.json");

// The run cannot go on.
class SpikeError extends Error {
  readonly exitCode: ExitCode;
  constructor(message: string, exitCode: ExitCode) {
    super(message);
    this.exitCode = exitCode;
  }
}

// One part could not be measured; the run goes on and reports it as such.
class Unmeasured extends Error {}

// The run was told to stop; it ends what it started and writes nothing.
class Stopped extends Error {}

let stopSignal: string | null = null;

// Called before each trial and each launch, so a signal ends the run through
// its own cleanup within one trial instead of leaving windows behind.
function checkpoint(): void {
  if (stopSignal !== null) throw new Stopped(`stopped by ${stopSignal}`);
}

function recordGet(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  const got: unknown = Reflect.get(value, key);
  return got;
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function idText(value: unknown): string | null {
  if (typeof value === "string" && value !== "") return value;
  return typeof value === "number" ? String(value) : null;
}

function stringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string") out.push(item);
  }
  return out;
}

function parseJson(text: string, what: string): unknown {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch (e) {
    if (e instanceof SyntaxError) throw new SpikeError(`${what} is not valid JSON: ${e.message}`, EXIT.FAILURE);
    throw e;
  }
}

async function run(argv: readonly string[], boundMs: number = SCRIPT_BOUND_MS, env: Readonly<Record<string, string>> = {}): Promise<CmdResult> {
  const proc = Bun.spawn([...argv], {
    cwd: repoRoot,
    env: { ...process.env, ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: boundMs,
  });
  const [stdout, stderr, status] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, status };
}

// The one place a string becomes Lua source.
function luaString(text: string): string {
  let out = '"';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === "\\" || ch === '"') out += `\\${ch}`;
    else if (code < 32 || code === 127) out += `\\${String(code).padStart(3, "0")}`;
    else out += ch;
  }
  return `${out}"`;
}

// The one place a string becomes a shell word.
function shellWord(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

function bare(address: string): string {
  return address.replace(/^0x/, "");
}

function accepted(result: CmdResult): boolean {
  return result.status === 0 && result.stdout.trim() === "ok";
}

function deadline(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

class EventStream {
  private readonly socket: Socket;
  private readonly lines: string[] = [];
  private readonly waiters = new Set<() => void>();
  private partial = "";
  private ended = false;

  private constructor(socket: Socket) {
    this.socket = socket;
    socket.on("data", (chunk: string | Buffer) => {
      const pieces = (this.partial + (typeof chunk === "string" ? chunk : chunk.toString("utf8"))).split("\n");
      this.partial = pieces.pop() ?? "";
      this.lines.push(...pieces);
      this.notify();
    });
    const end = (): void => {
      this.ended = true;
      this.notify();
    };
    socket.on("close", end);
    socket.on("error", end);
  }

  static open(path: string): Promise<EventStream> {
    return new Promise((opened, failed) => {
      const socket = connect(path);
      socket.once("error", failed);
      socket.once("connect", () => {
        socket.off("error", failed);
        opened(new EventStream(socket));
      });
    });
  }

  position(): number {
    return this.lines.length;
  }

  slice(from: number, to: number): readonly string[] {
    return this.lines.slice(from, to);
  }

  close(): void {
    this.socket.destroy();
  }

  // Resolves once the stream holds more than `from` lines or the bound passes.
  async grown(from: number, boundMs: number): Promise<void> {
    if (this.lines.length > from) return;
    if (this.ended) throw new SpikeError("the compositor's event stream ended", EXIT.FAILURE);
    await this.changed(boundMs);
  }

  // The first line at or after `from` that matches, or null at the bound.
  // Lines are kept from the moment the socket connected, so a caller that
  // took `from` before it acted cannot miss the event it caused.
  async next(from: number, match: (line: string) => boolean, boundMs: number): Promise<{ index: number; line: string } | null> {
    const end = Date.now() + boundMs;
    let cursor = from;
    for (;;) {
      for (; cursor < this.lines.length; cursor += 1) {
        const line = this.lines[cursor];
        if (line !== undefined && match(line)) return { index: cursor, line };
      }
      if (this.ended) throw new SpikeError("the compositor's event stream ended", EXIT.FAILURE);
      const remaining = end - Date.now();
      if (remaining <= 0) return null;
      await this.changed(remaining);
    }
  }

  private changed(boundMs: number): Promise<void> {
    return new Promise((done) => {
      const finish = (): void => {
        clearTimeout(timer);
        this.waiters.delete(finish);
        done();
      };
      const timer = setTimeout(finish, boundMs);
      this.waiters.add(finish);
    });
  }

  private notify(): void {
    for (const waiter of [...this.waiters]) waiter();
  }
}

type WindowState = { readonly stableId: string | null; readonly workspace: string; readonly initialClass: string };

class Compositor {
  readonly stream: EventStream;
  private readonly prefix: readonly string[];
  private readonly nonce: string;
  private tags = 0;

  constructor(prefix: readonly string[], stream: EventStream, nonce: string) {
    this.prefix = prefix;
    this.stream = stream;
    this.nonce = nonce;
  }

  // A custom-event name no other dispatch of this run uses.
  tag(name: string): string {
    this.tags += 1;
    return `${this.nonce}-${name}-${this.tags}`;
  }

  hyprctl(args: readonly string[]): Promise<CmdResult> {
    return run(["hyprctl", ...this.prefix, ...args]);
  }

  dispatch(expression: string): Promise<CmdResult> {
    return this.hyprctl(["dispatch", expression]);
  }

  // Puts a marker into the event stream and reads up to it: every event an
  // earlier dispatch caused is in the stream before the returned index.
  async mark(): Promise<number> {
    const name = this.tag("mark");
    const from = this.stream.position();
    const sent = await this.dispatch(`hl.dsp.event(${luaString(name)})`);
    if (!accepted(sent)) throw new SpikeError("a marker dispatch was refused", EXIT.FAILURE);
    const seen = await this.stream.next(from, (line) => line === `custom>>${name}`, EVENT_BOUND_MS);
    if (seen === null) throw new SpikeError(`no sync marker within ${EVENT_BOUND_MS} ms`, EXIT.TIMEOUT);
    return seen.index;
  }

  async json(command: string): Promise<unknown> {
    const res = await this.hyprctl(["-j", command]);
    if (res.status !== 0) throw new SpikeError(`hyprctl -j ${command} exited ${res.status}`, EXIT.FAILURE);
    return parseJson(res.stdout, `hyprctl -j ${command}`);
  }

  async clients(): Promise<readonly unknown[]> {
    const parsed = await this.json("clients");
    if (!Array.isArray(parsed)) throw new SpikeError("hyprctl -j clients is not an array", EXIT.FAILURE);
    const list: readonly unknown[] = parsed;
    return list;
  }

  async window(address: string): Promise<WindowState | null> {
    const raw = (await this.clients()).find((client) => recordGet(client, "address") === address);
    if (raw === undefined) return null;
    return {
      stableId: idText(recordGet(raw, "stableId")),
      workspace: textOf(recordGet(recordGet(raw, "workspace"), "name")),
      initialClass: textOf(recordGet(raw, "initialClass")),
    };
  }
}

// Focus is changed and the instance is ended here only: the host compositor
// is a plain Compositor, which has neither call.
class NestedCompositor extends Compositor {
  async focus(target: Target): Promise<boolean> {
    const sent = await this.dispatch(`hl.dsp.focus({ window = ${luaString(`address:${target.address}`)} })`);
    await this.mark();
    return accepted(sent) && recordGet(await this.json("activewindow"), "address") === target.address;
  }

  async cursor(): Promise<string> {
    const at = await this.json("cursorpos");
    const x = recordGet(at, "x");
    const y = recordGet(at, "y");
    if (typeof x !== "number" || typeof y !== "number") throw new Unmeasured("the nested instance reported no cursor position");
    return `${x},${y}`;
  }

  exit(): Promise<CmdResult> {
    return this.dispatch("hl.dsp.exit()");
  }
}

// The live instance, resolved the way test/fixtures/lib.sh does: the
// signature in the environment when it still names a live instance,
// otherwise the first live one. It is resolved once, before the nested
// instance exists, and named by signature from then on: an index would
// depend on how hyprctl orders two instances.
async function openHost(runtime: string): Promise<Compositor> {
  const res = await run(["hyprctl", "-i", "0", "instances", "-j"]);
  if (res.status !== 0) throw new SpikeError("no Hyprland instance answers", EXIT.FAILURE);
  const parsed = parseJson(res.stdout, "hyprctl instances");
  const live = Array.isArray(parsed) ? parsed.map((entry) => textOf(recordGet(entry, "instance"))) : [];
  const first = live[0];
  if (first === undefined || first === "") throw new SpikeError("no live Hyprland instance", EXIT.FAILURE);
  const inherited = process.env["HYPRLAND_INSTANCE_SIGNATURE"];
  const signature = inherited !== undefined && inherited !== "" && live.includes(inherited) ? inherited : first;
  const stream = await EventStream.open(join(runtime, "hypr", signature, ".socket2.sock"));
  return new Compositor(["-i", signature], stream, `tandem-keys-${process.pid}`);
}

// What todo 3 measured: the dispatch form this spike sends with, and the
// event lines it reads.
function loadGrammar(): Grammar {
  const decision = parseJson(readFileSync(join(repoRoot, "config", "defaults", "hypr.json"), "utf8"), "hypr.json");
  if (recordGet(decision, "expr_dispatch") !== true) {
    throw new SpikeError("hypr.json does not record expr_dispatch: true, which every send of this spike needs", EXIT.UNSUPPORTED);
  }
  const pattern = (name: string): RegExp => {
    const text = recordGet(recordGet(decision, "event_grammar"), name);
    if (typeof text !== "string") throw new SpikeError(`hypr.json carries no event_grammar.${name}`, EXIT.FAILURE);
    return new RegExp(text);
  };
  return { open: pattern("open"), title: pattern("title") };
}

function firstNonEmptyLine(text: string): string | null {
  for (const line of text.split("\n")) {
    if (line.trim() !== "") return line.trim();
  }
  return null;
}

async function versionOrNull(argv: readonly string[], extract: (text: string) => string | null): Promise<string | null> {
  let res: CmdResult;
  try {
    res = await run(argv);
  } catch (e) {
    // A program that is not installed has no version to record.
    if (e instanceof Error && recordGet(e, "code") === "ENOENT") return null;
    throw e;
  }
  return res.status === 0 ? extract(res.stdout) : null;
}

async function measureVersions(host: Compositor): Promise<MeasuredOn> {
  const group = (pattern: RegExp) => (text: string) => pattern.exec(text)?.[1] ?? null;
  const [hyprland, omarchy, sway, rex] = await Promise.all([
    host.hyprctl(["version"]).then((res) => (res.status === 0 ? group(/Hyprland\s+(\S+)/)(res.stdout) : null)),
    versionOrNull(["omarchy", "version"], firstNonEmptyLine),
    versionOrNull(["sway", "--version"], group(/sway\s+version\s+(\S+)/i)),
    versionOrNull(["rex", "whoami", "--json"], (text) => {
      const version = recordGet(parseJson(text, "rex whoami"), "rex_version");
      return typeof version === "string" && version !== "" ? version : null;
    }),
  ]);
  return { date: new Date().toISOString().slice(0, 10), hyprland, omarchy, sway, rex };
}

// The process's state and start time from /proc: with the pid, the start
// time names one process for good. Null when the pid names no process.
function processStart(pid: number): string | null {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (e) {
    const code = recordGet(e, "code");
    if (code === "ENOENT" || code === "ESRCH") return null;
    throw e;
  }
  // The command name, field 2, may hold spaces; nothing after its ")" does.
  const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
  const started = fields[19];
  return fields[0] === "Z" || started === undefined ? null : started;
}

// Resolves true once that process is gone, false when the bound passes first.
async function ended(pid: number, started: string, boundMs: number): Promise<boolean> {
  const tail = Bun.spawn(["tail", `--pid=${pid}`, "-s", "0.05", "-f", "/dev/null"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    timeout: boundMs,
  });
  await tail.exited;
  return processStart(pid) !== started;
}

// The first non-null `probe()` result, or null once `until` settles. The
// probe runs again after every change in `root` or one of its directories.
function watched<T>(root: string, until: Promise<unknown>, probe: () => T | null): Promise<T | null> {
  return new Promise((done) => {
    const watchers = new Map<string, FSWatcher>();
    let open = true;
    const finish = (value: T | null): void => {
      if (!open) return;
      open = false;
      for (const watcher of watchers.values()) watcher.close();
      done(value);
    };
    // A directory may be gone again by the time it is watched, or go while
    // it is watched; either way it has nothing more to report.
    const follow = (dir: string): void => {
      if (watchers.has(dir)) return;
      try {
        const watcher = watch(dir, check);
        watcher.on("error", () => watcher.close());
        watchers.set(dir, watcher);
      } catch (e) {
        if (recordGet(e, "code") !== "ENOENT") throw e;
      }
    };
    const check = (): void => {
      if (!open) return;
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (entry.isDirectory()) follow(join(root, entry.name));
      }
      const got = probe();
      if (got !== null) finish(got);
    };
    follow(root);
    void until.then(() => finish(probe()));
    check();
  });
}

function merge(a: Seen, b: Seen): Seen {
  return { keys: [...a.keys, ...b.keys], focusLost: a.focusLost + b.focusLost, signals: a.signals + b.signals };
}

function keyName(record: unknown): string {
  // The Qt fixture reports a key code, which for a letter is its upper-case character.
  const code = recordGet(record, "code");
  if (typeof code === "number" && code >= 0x20 && code <= 0x7e) return String.fromCharCode(code).toLowerCase();
  const key = recordGet(record, "key");
  return typeof key === "string" && key !== "" ? key.toLowerCase() : "unknown";
}

// The GTK and Qt fixtures: one JSON object per line. The Qt fixture's file is
// its whole message stream, so a line that is not JSON is Qt's own and no event.
function decodeLines(data: Buffer): Decoded {
  const consumed = data.lastIndexOf(0x0a) + 1;
  const keys: Arrival[] = [];
  let focusLost = 0;
  let signals = 0;
  for (const line of data.subarray(0, consumed).toString("utf8").split("\n")) {
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch (e) {
      if (e instanceof SyntaxError) continue;
      throw e;
    }
    const event = recordGet(record, "event");
    if (event === "key") keys.push({ key: keyName(record), modifiers: stringArray(recordGet(record, "modifiers")) });
    else if (event === "focus_lost") focusLost += 1;
    else if (event === "signal") signals += 1;
  }
  return { seen: { keys, focusLost, signals }, consumed };
}

function footArrival(byte: number, held: readonly string[]): Arrival {
  if (byte >= 0x01 && byte <= 0x1a) return { key: String.fromCharCode(byte + 0x60), modifiers: [...held, "ctrl"] };
  const ch = String.fromCharCode(byte);
  if (/[a-z]/.test(ch)) return { key: ch, modifiers: held };
  if (/[A-Z]/.test(ch)) return { key: ch.toLowerCase(), modifiers: [...held, "shift"] };
  return { key: `0x${byte.toString(16).padStart(2, "0")}`, modifiers: held };
}

// The foot fixture: the raw bytes the terminal wrote to its pty. A control
// byte is a letter with ctrl, an upper-case letter one with shift, and an
// escape prefix is alt.
function decodeFoot(data: Buffer): Decoded {
  const keys: Arrival[] = [];
  let at = 0;
  while (at < data.length) {
    const byte = data[at] ?? 0;
    if (byte !== 0x1b) {
      keys.push(footArrival(byte, []));
      at += 1;
      continue;
    }
    const next = data[at + 1];
    // The byte an escape belongs to may not have been written yet.
    if (next === undefined) break;
    keys.push(footArrival(next, ["alt"]));
    at += 2;
  }
  return { seen: { keys, focusLost: 0, signals: 0 }, consumed: at };
}

interface Probe {
  ready(): boolean;
  // Everything the fixture reported since the last call.
  take(): Seen;
  // Resolves once the fixture may have reported more, or the bound passes.
  changed(boundMs: number): Promise<void>;
  close(): void;
}

// Follows a fixture's log through `tail -f`, which hands on every write in
// file order and starts over when the foot fixture's shell empties the file.
// A file watcher is not enough here: it reports one change for writes that
// land within a millisecond of each other, so a read that ran between a
// fixture's `focus_gained` and `key` lines was never woken for the key, and
// the step looked as slow as the arrival bound.
class LogProbe implements Probe {
  private readonly decode: (data: Buffer) => Decoded;
  private readonly tail: Bun.Subprocess<"ignore", "pipe", "ignore">;
  private pending: Buffer = Buffer.alloc(0);
  private fresh = false;
  private wake: (() => void) | null = null;

  constructor(path: string, decode: (data: Buffer) => Decoded) {
    this.decode = decode;
    // `-c +1` starts at the first byte; `--pid` ends the follower with this
    // process, however this process ends.
    this.tail = Bun.spawn(["tail", "-c", "+1", `--pid=${process.pid}`, "-f", path], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    void this.follow();
  }

  private async follow(): Promise<void> {
    for await (const chunk of this.tail.stdout) {
      this.pending = Buffer.concat([this.pending, chunk]);
      this.fresh = true;
      this.wake?.();
    }
  }

  ready(): boolean {
    return true;
  }

  take(): Seen {
    this.fresh = false;
    const { seen, consumed } = this.decode(this.pending);
    this.pending = this.pending.subarray(consumed);
    return seen;
  }

  changed(boundMs: number): Promise<void> {
    if (this.fresh) return Promise.resolve();
    return new Promise((done) => {
      const finish = (): void => {
        clearTimeout(timer);
        this.wake = null;
        done();
      };
      const timer = setTimeout(finish, boundMs);
      this.wake = finish;
    });
  }

  close(): void {
    this.tail.kill();
  }
}

// The chromium fixture's only output is its page title, which carries a count
// of key presses and nothing about which key or which modifiers.
class TitleProbe implements Probe {
  private readonly stream: EventStream;
  private readonly grammar: Grammar;
  private readonly address: string;
  private readonly title: RegExp;
  private cursor: number;
  private count: number | null = null;

  constructor(stream: EventStream, grammar: Grammar, fixture: Fixture, since: number) {
    this.stream = stream;
    this.grammar = grammar;
    this.address = bare(fixture.address);
    this.title = new RegExp(`^tandem-fixture-${fixture.id} k=(\\d+) c=\\d+$`);
    this.cursor = since;
  }

  ready(): boolean {
    return this.count !== null;
  }

  take(): Seen {
    const keys: Arrival[] = [];
    const to = this.stream.position();
    for (const line of this.stream.slice(this.cursor, to)) {
      const groups = (this.grammar.open.exec(line) ?? this.grammar.title.exec(line))?.groups;
      if (groups?.["address"] !== this.address) continue;
      const counted = this.title.exec(groups["title"] ?? "")?.[1];
      if (counted === undefined) continue;
      for (let n = this.count ?? Number(counted); n < Number(counted); n += 1) keys.push({ key: null, modifiers: null });
      this.count = Number(counted);
    }
    this.cursor = to;
    return { keys, focusLost: 0, signals: 0 };
  }

  changed(boundMs: number): Promise<void> {
    return this.stream.grown(this.cursor, boundMs);
  }

  close(): void {}
}

// Reads the probe until `enough` holds or the bound passes.
async function collect(probe: Probe, boundMs: number, enough: (seen: Seen) => boolean): Promise<Seen> {
  const end = Date.now() + boundMs;
  let seen = probe.take();
  for (;;) {
    if (enough(seen)) return seen;
    const remaining = end - Date.now();
    if (remaining <= 0) return seen;
    await probe.changed(remaining);
    seen = merge(seen, probe.take());
  }
}

// The target check of C7: it runs inside the compositor call that sends, so a
// closed window whose address went to another window is never sent a key.
function targetLua(target: Target): string {
  return (
    `local sel = ${luaString(`address:${target.address}`)} ` +
    `local function live() local w = hl.get_window(sel) return w ~= nil and tostring(w.stable_id) == ${luaString(target.stableId)} end ` +
    `if not live() then error(${luaString(GONE)}) end`
  );
}

function sendShortcut(target: Target): Send {
  return {
    name: "ctrl+a",
    expression: `(function() ${targetLua(target)} return hl.dsp.send_shortcut({ mods = "CTRL", key = "A", window = sel }) end)()`,
    doneTag: null,
    expected: { key: "a", modifiers: ["ctrl"] },
  };
}

// One down and up pair, 50 ms apart as Omarchy's own bindings send it. The up
// is scheduled inside the call that sends the down, and reports itself.
function sendCharacter(target: Target, key: string, doneTag: string): Send {
  const state = (name: string): string =>
    `hl.dsp.send_key_state({ mods = "", key = ${luaString(key)}, state = ${luaString(name)}, window = sel })`;
  return {
    name: key.toLowerCase(),
    expression:
      `(function() ${targetLua(target)} ` +
      `hl.timer(function() if live() then hl.dispatch(${state("up")}) end hl.dispatch(hl.dsp.event(${luaString(doneTag)})) end, { timeout = 50, type = "oneshot" }) ` +
      `return ${state("down")} end)()`,
    doneTag,
    expected: { key: key.toLowerCase(), modifiers: [] },
  };
}

function describe(keys: readonly Arrival[]): string {
  if (keys.length === 0) return "nothing";
  return keys.map((arrival) => [...(arrival.modifiers ?? []), arrival.key ?? "a key"].join("+")).join(", ");
}

// Sends once and judges what the fixture then reported: exactly the expected
// key and nothing else, or the step did not deliver.
async function step(compositor: Compositor, probe: Probe, send: Send): Promise<Step> {
  const started = Date.now();
  const from = compositor.stream.position();
  const sent = await compositor.dispatch(send.expression);
  if (!accepted(sent)) {
    const why = `${sent.stdout}${sent.stderr}`.includes(GONE) ? "refused, the target is gone" : "the dispatch failed";
    return { delivered: false, stuck: false, ms: null, note: `${send.name}: ${why}` };
  }
  if (send.doneTag !== null) {
    const up = await compositor.stream.next(from, (line) => line === `custom>>${send.doneTag}`, EVENT_BOUND_MS);
    if (up === null) return { delivered: false, stuck: false, ms: null, note: `${send.name}: the key-up never reported` };
  }
  const seen = await collect(probe, ARRIVAL_BOUND_MS, (so) => so.keys.length > 0);
  const ms = Date.now() - started;
  const wanted = send.expected;
  const fits = (arrival: Arrival): boolean =>
    (arrival.key === null || arrival.key === wanted.key) &&
    (arrival.modifiers === null ||
      (arrival.modifiers.length === wanted.modifiers.length && arrival.modifiers.every((held) => wanted.modifiers.includes(held))));
  const only = seen.keys[0];
  const delivered = seen.keys.length === 1 && only !== undefined && fits(only);
  const stuck = seen.keys.some((arrival) => arrival.modifiers?.some((held) => !wanted.modifiers.includes(held)) === true);
  return { delivered, stuck, ms: seen.keys.length > 0 ? ms : null, note: `${send.name}: the fixture saw ${describe(seen.keys)}` };
}

async function runTrials(compositor: Compositor, probe: Probe, target: Target): Promise<readonly Trial[]> {
  const trials: Trial[] = [];
  for (let n = 0; n < TRIALS; n += 1) {
    checkpoint();
    const shortcut = await step(compositor, probe, sendShortcut(target));
    const text = await step(compositor, probe, sendCharacter(target, "X", compositor.tag("up")));
    const follow = await step(compositor, probe, sendCharacter(target, "Z", compositor.tag("up")));
    trials.push({ shortcut, text, follow });
  }
  return trials;
}

function tally(trials: readonly Trial[]): Tally {
  const numbered = trials.flatMap((trial, index) =>
    [trial.shortcut, trial.text, trial.follow].map((one) => ({ one, label: `trial ${index + 1}, ${one.note}` })),
  );
  const count = (pick: (trial: Trial) => Step): number => trials.filter((trial) => pick(trial).delivered).length;
  const times = numbered.flatMap(({ one }) => (one.ms === null ? [] : [one.ms]));
  return {
    shortcut: count((trial) => trial.shortcut),
    text: count((trial) => trial.text),
    follow: count((trial) => trial.follow),
    passed: trials.filter((trial) => trial.shortcut.delivered && trial.text.delivered && trial.follow.delivered).length,
    stuck: numbered.some(({ one }) => one.stuck),
    slowestMs: times.length === 0 ? null : Math.max(...times),
    firstFailure: numbered.find(({ one }) => !one.delivered)?.label ?? null,
  };
}

async function launch(kind: Kind, id: string, seat: Nested | null): Promise<Launched> {
  checkpoint();
  const res = await run(
    [join(repoRoot, "test", "fixtures", "launch.sh"), kind, "--id", id, ...(seat === null ? [] : ["--seat", seat.wlSocket])],
    SCRIPT_BOUND_MS,
    seat === null ? {} : { HYPRLAND_INSTANCE_SIGNATURE: seat.signature },
  );
  if (res.status !== 0) throw new Unmeasured(`launch.sh ${kind} exited ${res.status}`);
  const record = parseJson(firstNonEmptyLine(res.stdout) ?? "", `launch.sh ${id} output`);
  const pid = recordGet(record, "pid");
  if (typeof pid !== "number") throw new Unmeasured(`launch.sh ${kind} reported no process`);
  return {
    pid,
    log: textOf(recordGet(record, "log")),
    address: textOf(recordGet(record, "address")),
    stableId: idText(recordGet(record, "stableId")),
  };
}

async function kill(id: string): Promise<void> {
  const res = await run([join(repoRoot, "test", "fixtures", "kill.sh"), "--id", id]);
  if (res.status !== 0) throw new SpikeError(`kill.sh --id ${id} exited ${res.status}`, EXIT.FAILURE);
}

function makeProbe(fixture: Fixture, stream: EventStream, grammar: Grammar, since: number): Probe {
  switch (fixture.kind) {
    case "gtk4":
    case "qt":
      return new LogProbe(fixture.log, decodeLines);
    case "foot":
      return new LogProbe(fixture.log, decodeFoot);
    case "chromium":
      return new TitleProbe(stream, grammar, fixture, since);
  }
}

// Chromium names an app window after its URL, which here is a file path;
// every other fixture's class is the application's own name.
function toolkitPattern(initialClass: string): string {
  if (initialClass.startsWith("chrome-")) return "^chrome-.+$";
  return `^${initialClass.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;
}

// Part 1: one fixture kind, hidden and unfocused on the live session.
async function measureToolkit(host: Compositor, grammar: Grammar, kind: Kind, state: RunState): Promise<ToolkitResult> {
  const id = `keys-${kind}`;
  state.ids.push(id);
  let probe: Probe | null = null;
  try {
    const since = host.stream.position();
    const launched = await launch(kind, id, null);
    const window = await host.window(launched.address);
    if (launched.stableId === null || window === null || window.initialClass === "") {
      throw new Unmeasured(`the ${kind} fixture window could not be read back`);
    }
    const fixture: Fixture = { id, kind, pid: launched.pid, log: launched.log, address: launched.address, stableId: launched.stableId };
    probe = makeProbe(fixture, host.stream, grammar, since);
    const end = Date.now() + WINDOW_BOUND_MS;
    for (probe.take(); !probe.ready(); probe.take()) {
      if (end - Date.now() <= 0) throw new Unmeasured(`the ${kind} fixture never reported that its page had loaded`);
      await probe.changed(end - Date.now());
    }
    if (state.closedTarget) await kill(id);
    const trials = await runTrials(host, probe, fixture);
    return { state: "tested", kind, pattern: toolkitPattern(window.initialClass), tally: tally(trials) };
  } catch (e) {
    if (e instanceof Unmeasured) return { state: "untested", kind, reason: e.message };
    throw e;
  } finally {
    probe?.close();
    await kill(id);
  }
}

// The nested instance whose lock file names that process and whose two
// sockets exist. The lock file holds the pid and then the Wayland socket.
function instanceOf(hyprDir: string, pid: number): { signature: string; wlSocket: string } | null {
  for (const entry of readdirSync(hyprDir, { withFileTypes: true })) {
    const dir = join(hyprDir, entry.name);
    if (!entry.isDirectory() || !existsSync(join(dir, "hyprland.lock"))) continue;
    const [owner, wlSocket] = readFileSync(join(dir, "hyprland.lock"), "utf8").split("\n");
    if (owner?.trim() !== String(pid) || wlSocket === undefined || wlSocket.trim() === "") continue;
    if (existsSync(join(dir, ".socket.sock")) && existsSync(join(dir, ".socket2.sock"))) {
      return { signature: entry.name, wlSocket: wlSocket.trim() };
    }
  }
  return null;
}

// Starts the nested Hyprland the way launch.sh starts a fixture: through the
// host compositor, so its window opens hidden, floating and without focus.
async function startNested(host: Compositor, state: RunState, command: string, runtime: string): Promise<Nested> {
  checkpoint();
  rmSync(nestedPidFile, { force: true });
  const end = Date.now() + WINDOW_BOUND_MS;
  const left = (): number => Math.max(0, end - Date.now());
  const inner =
    `echo $$ >${shellWord(nestedPidFile)}; ` +
    `exec ${command} --config ${shellWord(nestedConfig)} >${shellWord(join(tmpDir, "nested.out"))} 2>&1 </dev/null`;
  const sent = await host.dispatch(
    `hl.dsp.exec_cmd(${luaString(`setsid bash -c ${shellWord(inner)}`)}, ` +
      `{ workspace = ${luaString(`${WORKSPACE} silent`)}, float = true, no_initial_focus = true, size = { 800, 600 } })`,
  );
  if (!accepted(sent)) throw new Unmeasured("the host compositor refused to start the nested command");

  const pid = await watched(tmpDir, deadline(left()), () => {
    const text = existsSync(nestedPidFile) ? readFileSync(nestedPidFile, "utf8").trim() : "";
    return /^\d+$/.test(text) ? Number(text) : null;
  });
  if (pid === null) throw new Unmeasured("the nested command never recorded its pid");
  const started = processStart(pid);
  if (started === null) throw new Unmeasured("the nested command exited at once");
  state.nestedProcess = { pid, started };

  const hyprDir = join(runtime, "hypr");
  const instance = await watched(hyprDir, ended(pid, started, left()), () => instanceOf(hyprDir, pid));
  if (instance === null) {
    throw new Unmeasured(
      processStart(pid) === started
        ? `the nested instance showed no socket within ${WINDOW_BOUND_MS / 1000} s`
        : "the nested command exited before its instance socket appeared",
    );
  }
  let stream: EventStream;
  try {
    stream = await EventStream.open(join(hyprDir, instance.signature, ".socket2.sock"));
  } catch (e) {
    if (e instanceof Error && recordGet(e, "code") !== undefined) throw new Unmeasured("the nested event socket refused the connection");
    throw e;
  }
  const nested: Nested = { ...instance, compositor: new NestedCompositor(["-i", instance.signature], stream, `tandem-keys-nested-${process.pid}`) };
  state.nested = nested;
  await nested.compositor.mark();

  // The nested compositor is itself a window of the host; it has to be one
  // of the hidden test windows before anything is sent anywhere.
  for (;;) {
    const at = host.stream.position();
    const own = (await host.clients()).find((client) => recordGet(client, "pid") === pid);
    if (own !== undefined) {
      writeFileSync(nestedRecord, `${JSON.stringify({ id: "keys-nested-host", address: textOf(recordGet(own, "address")) })}\n`);
      if (textOf(recordGet(recordGet(own, "workspace"), "name")) !== WORKSPACE) {
        throw new Unmeasured(`the nested instance's window did not open on ${WORKSPACE}`);
      }
      return nested;
    }
    if (left() <= 0) throw new Unmeasured("the nested instance opened no window on the host");
    await host.stream.grown(at, left());
  }
}

async function launchNested(nested: Nested, grammar: Grammar, id: string, state: RunState): Promise<Fixture> {
  state.ids.push(id);
  const from = nested.compositor.stream.position();
  const launched = await launch("gtk4", id, nested);
  const opened = await nested.compositor.stream.next(
    from,
    (line) => grammar.open.exec(line)?.groups?.["title"] === `tandem-fixture-${id}`,
    WINDOW_BOUND_MS,
  );
  const address = opened === null ? null : `0x${grammar.open.exec(opened.line)?.groups?.["address"] ?? ""}`;
  const stableId = address === null ? null : ((await nested.compositor.window(address))?.stableId ?? null);
  if (address === null || stableId === null) throw new Unmeasured(`fixture ${id} opened no window in the nested instance`);
  return { id, kind: "gtk4", pid: launched.pid, log: launched.log, address, stableId };
}

// GLib runs a signal handler and the Wayland events already waiting in the
// same turn of its main loop. Once a second signal is in the log, everything
// the compositor had sent the fixture before the first one is in it too.
async function settle(fixture: Fixture, probe: Probe): Promise<Seen | null> {
  let all = NOTHING;
  for (let round = 0; round < 2; round += 1) {
    const signalled = await run(["kill", "-USR1", String(fixture.pid)]);
    const seen = await collect(probe, ARRIVAL_BOUND_MS, (so) => so.signals > 0);
    if (signalled.status !== 0 || seen.signals === 0) return null;
    all = merge(all, seen);
  }
  return all;
}

// Part 2: the same sends inside a nested Hyprland, aimed at fixture B while
// fixture A holds the focus there. No window of the owner is involved.
async function measureCollateral(host: Compositor, grammar: Grammar, state: RunState, runtime: string): Promise<Collateral> {
  const command = process.env["TANDEM_SPIKE_NESTED_CMD"] ?? "Hyprland";
  if (!/^[A-Za-z0-9._/-]+$/.test(command)) throw new SpikeError("TANDEM_SPIKE_NESTED_CMD must be one plain command name", EXIT.USAGE);
  const probes: Probe[] = [];
  try {
    const nested = await startNested(host, state, command, runtime);
    const a = await launchNested(nested, grammar, "keys-nested-a", state);
    const b = await launchNested(nested, grammar, "keys-nested-b", state);
    const probeA = new LogProbe(a.log, decodeLines);
    const probeB = new LogProbe(b.log, decodeLines);
    probes.push(probeA, probeB);
    if (!(await nested.compositor.focus(a))) throw new Unmeasured("fixture A could not be focused inside the nested instance");
    if ((await settle(a, probeA)) === null) throw new Unmeasured("fixture A did not answer the settle signal");
    probeB.take();
    const before = await nested.compositor.cursor();
    if (state.closedTarget) await kill(b.id);
    const sums = tally(await runTrials(nested.compositor, probeB, b));
    const during = await settle(a, probeA);
    const after = await nested.compositor.cursor();
    if (during === null) throw new Unmeasured("fixture A did not answer the settle signal after the sends");
    if (sums.shortcut + sums.text + sums.follow === 0) {
      throw new Unmeasured("no send reached fixture B, so nothing could be observed on fixture A");
    }
    // A key of A's own, after the window of observation: the modifiers it
    // arrives with are the ones the sends to B left held on the focused window.
    const held = await step(nested.compositor, probeA, sendCharacter(a, "Q", nested.compositor.tag("up")));
    if (!held.delivered && !held.stuck) throw new Unmeasured("the closing probe key did not reach fixture A");
    return {
      state: "measured",
      focusSwapVisible: during.focusLost > 0,
      strayKey: during.keys.length > 0,
      modifierHeld: held.stuck || sums.stuck || during.keys.some((arrival) => (arrival.modifiers?.length ?? 0) > 0),
      pointerMoved: before !== after,
      tally: sums,
      focusLost: during.focusLost,
      cursor: [before, after],
    };
  } catch (e) {
    // Nothing about the nested instance stops the run: unmeasured is a result.
    if (e instanceof Unmeasured || e instanceof SpikeError) return { state: "unmeasured", reason: e.message };
    throw e;
  } finally {
    for (const probe of probes) probe.close();
  }
}

// Ends the nested Hyprland and returns how. Throws when it is still alive.
async function stopNested(state: RunState): Promise<string> {
  const proc = state.nestedProcess;
  if (proc === null) return "it never ran";
  if (processStart(proc.pid) !== proc.started) return "it had already exited";
  if (state.nested !== null) {
    await state.nested.compositor.exit();
    if (await ended(proc.pid, proc.started, EXIT_BOUND_MS)) return "it exited on `hl.dsp.exit()`";
  }
  for (const signal of ["TERM", "KILL"] as const) {
    await run(["kill", `-${signal}`, String(proc.pid)]);
    if (await ended(proc.pid, proc.started, EXIT_BOUND_MS)) return `it was ended with SIG${signal}`;
  }
  throw new SpikeError("the nested Hyprland is still alive after SIGKILL", EXIT.FAILURE);
}

// Ends every fixture, then the nested instance, and returns how that ended.
// Each step runs even when an earlier one failed; the first failure is
// thrown once nothing is left to end.
async function cleanup(state: RunState): Promise<string> {
  const failures: SpikeError[] = [];
  for (const id of state.ids) {
    try {
      await kill(id);
    } catch (e) {
      if (!(e instanceof SpikeError)) throw e;
      failures.push(e);
    }
    rmSync(join(fixtureDir, `${id}.log`), { force: true });
  }
  let stopped: string;
  try {
    stopped = await stopNested(state);
  } finally {
    state.nested?.compositor.stream.close();
  }
  const first = failures[0];
  if (first !== undefined) throw first;
  return stopped;
}

function assertPublishable(name: string, text: string): void {
  // The host name counts only as a whole word: a short one is part of ordinary words.
  const host = new RegExp(`\\b${hostname().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
  if (text.includes(homedir()) || /\/home\/|\/Users\//.test(text) || (hostname() !== "" && host.test(text))) {
    throw new SpikeError(`${name} would carry a home path or a host name; nothing was written`, EXIT.FAILURE);
  }
}

type Decision = {
  readonly toolkits: Readonly<Record<string, { shortcut: boolean; text: boolean; trials: number; passed: number }>>;
  readonly focus_swap_visible: boolean | "unmeasured";
  readonly stray_key_to_focused: boolean;
  readonly pointer_moved: boolean;
  readonly measured_on: MeasuredOn;
};

// The decision rules of todo 4. A capability is true only at 30 of 30 with
// no modifier stuck; a stray key, a stuck modifier, a moved pointer or an
// unmeasured collateral trial makes every capability false.
function decide(toolkits: readonly ToolkitResult[], collateral: Collateral, measured: MeasuredOn): { decision: Decision; stuck: boolean; verdict: Verdict } {
  const tested = toolkits.flatMap((result) => (result.state === "tested" ? [result] : []));
  const stuck = tested.some((result) => result.tally.stuck) || (collateral.state === "measured" && collateral.modifierHeld);
  const usable = collateral.state === "measured" && !collateral.strayKey && !collateral.pointerMoved && !stuck;
  const entries = tested.map((result) => ({
    pattern: result.pattern,
    shortcut: usable && result.tally.shortcut === TRIALS,
    text: usable && result.tally.text === TRIALS && result.tally.follow === TRIALS,
    trials: TRIALS,
    passed: result.tally.passed,
  }));
  const decision: Decision = {
    toolkits: Object.fromEntries(entries.map(({ pattern, ...capability }) => [pattern, capability])),
    focus_swap_visible: collateral.state === "measured" ? collateral.focusSwapVisible : "unmeasured",
    stray_key_to_focused: collateral.state === "measured" && collateral.strayKey,
    pointer_moved: collateral.state === "measured" && collateral.pointerMoved,
    measured_on: measured,
  };
  const complete = entries.length === KINDS.length && entries.every((entry) => entry.shortcut && entry.text);
  return { decision, stuck, verdict: complete ? "PASS" : "DEGRADED" };
}

function toolkitRow(result: ToolkitResult): string {
  switch (result.state) {
    case "untested":
      return `| ${result.kind} | not tested | - | - | - | - | - | - | ${result.reason} |`;
    case "tested": {
      const sums = result.tally;
      const stuck = result.kind === "chromium" ? "not reported" : sums.stuck ? "yes" : "no";
      const slowest = sums.slowestMs === null ? "none arrived" : `${sums.slowestMs} ms`;
      return `| ${result.kind} | \`${result.pattern}\` | ${sums.shortcut}/${TRIALS} | ${sums.text}/${TRIALS} | ${sums.follow}/${TRIALS} | ${sums.passed}/${TRIALS} | ${stuck} | ${slowest} | ${sums.firstFailure ?? "none"} |`;
    }
  }
}

function collateralLines(collateral: Collateral, stopped: string): readonly string[] {
  const end = `- The nested instance at the end: ${stopped}. The process recorded in \`spikes/tmp/nested.pid\` is not alive.`;
  switch (collateral.state) {
    case "unmeasured":
      return [`- Not measured: ${collateral.reason}.`, end];
    case "measured": {
      const sums = collateral.tally;
      return [
        "- A nested Hyprland started from `spikes/nested-hypr.lua` as a hidden, unfocused window on `special:tandem-spike`; two gtk4 fixtures inside it, A focused there, B the target.",
        `- The same ${TRIALS} trials aimed at B through \`hyprctl -i <nested instance>\`: ctrl+a ${sums.shortcut}/${TRIALS}, x ${sums.text}/${TRIALS}, z ${sums.follow}/${TRIALS}; first step that failed: ${sums.firstFailure ?? "none"}.`,
        `- A logged \`focus_lost\` ${collateral.focusLost} time(s) during the sends: \`focus_swap_visible\` is ${String(collateral.focusSwapVisible)}.`,
        `- A received a key during the sends: \`stray_key_to_focused\` is ${String(collateral.strayKey)}.`,
        `- A key of A's own sent afterwards arrived with a modifier, or a key reached A or B with one it was not sent with: ${collateral.modifierHeld ? "yes" : "no"}.`,
        `- Nested \`cursorpos\` before \`${collateral.cursor[0]}\` and after \`${collateral.cursor[1]}\`: \`pointer_moved\` is ${String(collateral.pointerMoved)}.`,
        end,
      ];
    }
  }
}

async function liveMain(stage: string): Promise<number> {
  const isFault = Object.keys(process.env).some((key) => key.startsWith("TANDEM_SPIKE_"));
  const runtime = process.env["XDG_RUNTIME_DIR"];
  if (runtime === undefined || runtime === "") throw new SpikeError("XDG_RUNTIME_DIR is unset", EXIT.FAILURE);
  const grammar = loadGrammar();
  mkdirSync(fixtureDir, { recursive: true });
  const host = await openHost(runtime);
  const state: RunState = { closedTarget: process.env["TANDEM_SPIKE_CLOSED_TARGET"] === "1", ids: [], nested: null, nestedProcess: null };
  let cleaned = false;
  try {
    await host.mark();
    // A record an interrupted run left behind would refuse the launch.
    for (const id of [...KINDS.map((kind) => `keys-${kind}`), "keys-nested-a", "keys-nested-b"]) await kill(id);

    const toolkits: ToolkitResult[] = [];
    for (const kind of KINDS) toolkits.push(await measureToolkit(host, grammar, kind, state));
    const collateral = await measureCollateral(host, grammar, state, runtime);
    const stopped = await cleanup(state);
    cleaned = true;

    const measured = await measureVersions(host);
    const { decision, stuck, verdict } = decide(toolkits, collateral, measured);
    const show = (value: string | null): string => value ?? "unknown";
    const md = [
      "# Key spike: targeted keys to unfocused windows and what the focused window sees",
      "",
      `Measured on: hyprland=${show(measured.hyprland)}, omarchy=${show(measured.omarchy)}, sway=${show(measured.sway)}, rex=${show(measured.rex)}, date=${measured.date}`,
      "",
      isFault
        ? "- Fault injection detected (a TANDEM_SPIKE_* variable is set): outputs written only under spikes/tmp/fault/."
        : "- Live run: decision written to config/defaults/key-support.json.",
      ...(state.closedTarget ? ["- TANDEM_SPIKE_CLOSED_TARGET=1: every target fixture was killed before the first send."] : []),
      ...(process.env["TANDEM_SPIKE_NESTED_CMD"] === undefined ? [] : ["- TANDEM_SPIKE_NESTED_CMD is set: that command was started in place of Hyprland."]),
      "- Every send names its window by `address:` and checks the window's `stable_id` inside the same compositor call; nothing on the live session was focused.",
      "",
      "## Part 1: delivery to unfocused fixtures on the live session",
      "",
      `- Each fixture hidden on \`special:tandem-spike\`. ${TRIALS} trials of: \`send_shortcut\` ctrl+a; \`x\` as a \`send_key_state\` down and up pair 50 ms apart; \`z\` the same way, which must arrive with no modifier.`,
      `- A step counts when the fixture reported exactly the key sent and nothing else within ${ARRIVAL_BOUND_MS} ms. The gtk4 and qt fixtures log key and modifiers, the foot fixture the bytes its terminal wrote, the chromium fixture only a count of key presses in its title, so a stuck modifier cannot show there.`,
      "- The gtk4, qt and foot fixtures give no sign that they are ready to read input, so the first key follows the window's opening at once; a key lost to a slow start counts against the fixture.",
      "",
      "| Fixture | initialClass pattern | ctrl+a | x | z | all three | stuck modifier | slowest arrival | first step that failed |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      ...toolkits.map(toolkitRow),
      "",
      "## Part 2: collateral effect in a nested Hyprland",
      "",
      ...collateralLines(collateral, stopped),
      "",
      "## Decision",
      "",
      `- A capability is true only at ${TRIALS} of ${TRIALS} with no modifier stuck (\`text\` needs both x and z). If the focused window received a key, a modifier stuck or the pointer moved, every capability is false. If the collateral trial could not be measured, \`focus_swap_visible\` is "unmeasured" and every capability is false.`,
      `- A modifier stuck anywhere: ${stuck ? "yes" : "no"}. \`focus_swap_visible\`: ${JSON.stringify(decision.focus_swap_visible)}. \`stray_key_to_focused\`: ${String(decision.stray_key_to_focused)}. \`pointer_moved\`: ${String(decision.pointer_moved)}.`,
      ...Object.entries(decision.toolkits).map(
        ([pattern, capability]) => `- \`${pattern}\`: shortcut ${String(capability.shortcut)}, text ${String(capability.text)}.`,
      ),
      "- PASS when every fixture kind was tested and holds both capabilities; DEGRADED otherwise.",
    ];

    const staged: Readonly<Record<(typeof STAGED)[number], string>> = {
      "key-support.json": `${JSON.stringify(decision, null, 2)}\n`,
      "keys.md": `${md.join("\n")}\n`,
    };
    for (const name of STAGED) {
      assertPublishable(name, staged[name]);
      writeFileSync(join(stage, name), staged[name]);
    }
    writeFileSync(join(stage, "verdict.txt"), verdict);
    return EXIT.OK;
  } finally {
    try {
      if (!cleaned) await cleanup(state);
    } finally {
      host.stream.close();
    }
  }
}

function parseVerdict(text: string): Verdict {
  switch (text.trim()) {
    case "PASS":
      return "PASS";
    case "DEGRADED":
      return "DEGRADED";
    default:
      throw new SpikeError("the live phase staged no verdict", EXIT.FAILURE);
  }
}

// Runs the live phase once through the guard and promotes what it staged
// only when the guard passed.
async function guardedMain(): Promise<number> {
  const isFault = Object.keys(process.env).some((key) => key.startsWith("TANDEM_SPIKE_"));
  const stage = join(tmpDir, `keys-stage-${process.pid}`);
  mkdirSync(stage, { recursive: true });
  try {
    const guard = Bun.spawn(
      [join(repoRoot, "test", "live", "guard.sh"), "run", "--", process.execPath, "run", scriptPath, "--live", stage],
      { cwd: repoRoot, stdin: "ignore", stdout: "pipe", stderr: "inherit", timeout: GUARD_BOUND_MS },
    );
    const [output, status] = await Promise.all([new Response(guard.stdout).text(), guard.exited]);
    // A run that was told to stop promotes nothing, whatever the guard said.
    checkpoint();
    process.stdout.write(output);
    const outcome = output.trimEnd().split("\n").pop() ?? "";
    if (outcome === "GUARD INCONCLUSIVE") {
      console.error("keys spike: inconclusive, the guard did not let the live phase run; nothing was written");
      return EXIT.INCONCLUSIVE;
    }
    if (outcome !== "GUARD PASS") {
      console.error("keys spike: the guard did not pass; nothing was written");
      return status === EXIT.GUARD_FAIL ? EXIT.GUARD_FAIL : EXIT.FAILURE;
    }
    if (status !== EXIT.OK) {
      console.error(`keys spike: the live phase failed with exit ${status}; nothing was written`);
      return status;
    }

    const verdict = parseVerdict(readFileSync(join(stage, "verdict.txt"), "utf8"));
    const fault = join(tmpDir, "fault");
    const targets: Readonly<Record<(typeof STAGED)[number], string>> = {
      "key-support.json": isFault ? join(fault, "key-support.json") : join(repoRoot, "config", "defaults", "key-support.json"),
      "keys.md": isFault ? join(fault, "keys.md") : join(repoRoot, "spikes", "results", "keys.md"),
    };
    mkdirSync(dirname(targets["keys.md"]), { recursive: true });
    mkdirSync(dirname(targets["key-support.json"]), { recursive: true });
    copyFileSync(join(stage, "key-support.json"), targets["key-support.json"]);
    writeFileSync(
      targets["keys.md"],
      `${readFileSync(join(stage, "keys.md"), "utf8")}\n## Guard\n\n- The live phase ran once through \`test/live/guard.sh run -- ...\`: ${outcome}.\n\nVERDICT: ${verdict}\n`,
    );
    console.log(`VERDICT: ${verdict}`);
    return EXIT.OK;
  } finally {
    rmSync(stage, { recursive: true, force: true });
    rmSync(nestedRecord, { force: true });
  }
}

async function main(): Promise<number> {
  const stage = process.argv[2] === "--live" ? process.argv[3] : undefined;
  // Both phases outlive a signal: the live phase to end what it started, this
  // one to wait for it and then remove the stage and the nested record, which
  // the guard would otherwise read as a test window on a later run.
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      stopSignal = signal;
    });
  }
  try {
    return stage === undefined ? await guardedMain() : await liveMain(stage);
  } catch (e) {
    if (e instanceof SpikeError) {
      console.error(`keys spike: ${e.message}`);
      return e.exitCode;
    }
    if (e instanceof Stopped) {
      console.error(`keys spike: ${e.message}; nothing was written`);
      return EXIT.STOPPED;
    }
    throw e;
  }
}

process.exit(await main());
