// allow: SIZE_OK — plan todo 3 names this single spike file as the only deliverable code file
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EXIT, type ExitCode } from "../src/core/exit.ts";

type Verdict = "PASS" | "DEGRADED" | "BLOCKED";
type CmdResult = { readonly stdout: string; readonly stderr: string; readonly status: number };
type MeasuredOn = {
  readonly date: string;
  readonly hyprland: string | null;
  readonly omarchy: string | null;
  readonly sway: string | null;
  readonly rex: string | null;
};
type Fixture = {
  readonly id: string;
  readonly pid: number;
  readonly address: string;
  readonly stableId: string;
  readonly className: string;
  readonly log: string;
  readonly since: number;
};
type WindowState = {
  readonly raw: unknown;
  readonly stableId: string;
  readonly floating: boolean;
  readonly workspace: string;
  readonly workspaceAddress: string;
  readonly title: string;
  readonly tags: readonly string[];
};
type Acted = { readonly result: CmdResult; readonly lines: readonly string[] };
type Hypr = { readonly prefix: readonly string[]; readonly eventSocket: string };
type Findings = { readonly blocked: string[]; readonly degraded: string[] };

const FIXTURE_TAG = "tandem-spike";
const MOVE_WORKSPACE = "special:tandem-spike2";
const KEY_GLOBAL = "_tandem_spike_key_probe";
const FN_NAME = "_tandem_spike_fn";
// Sent only to the unfocused fixture; never written to any output of this spike.
const SYNTHETIC_KEY = "F19";
// A compositor event follows its dispatch within milliseconds; five seconds
// is the bound after which a missing event counts as never sent.
const EVENT_BOUND_MS = 5000;
// launch.sh waits up to 15 s for a window and kill.sh up to 20 s for a group.
const SCRIPT_BOUND_MS = 30000;
const GUARD_BOUND_MS = 300000;
const STAGED = ["hypr.json", "identity.md", "events.txt", "clients.json"] as const;
// Candidate forms from the Hyprland IPC page; the run checks each one against
// the lines this compositor really sends.
const GRAMMAR = {
  open: "^openwindow>>(?<address>[0-9a-f]+),(?<workspace_address>[^,]*),(?<class>[^,]*),(?<title>.*)$",
  close: "^closewindow>>(?<address>[0-9a-f]+)$",
  title: "^windowtitlev2>>(?<address>[0-9a-f]+),(?<title>.*)$",
  move: "^movewindowv2>>(?<address>[0-9a-f]+),(?<workspace_address>[^,]*),(?<workspace>.*)$",
  active: "^activewindowv2>>(?<address>[0-9a-f]*)$",
  layer_open: "^openlayer>>(?<namespace>.*)$",
} as const;
const KNOWN_WINDOW_EVENTS = new Set([
  "openwindow",
  "closewindow",
  "windowtitle",
  "windowtitlev2",
  "movewindow",
  "movewindowv2",
  "changefloatingmode",
  "urgent",
]);

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = resolve(dirname(scriptPath), "..");

class SpikeError extends Error {
  readonly exitCode: ExitCode;
  constructor(message: string, exitCode: ExitCode) {
    super(message);
    this.exitCode = exitCode;
  }
}

function recordGet(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  const got: unknown = Reflect.get(value, key);
  return got;
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function idText(value: unknown, what: string): string {
  if (typeof value === "string" && value !== "") return value;
  if (typeof value === "number") return String(value);
  throw new SpikeError(`${what} carries no stableId`, EXIT.FAILURE);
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

async function run(argv: readonly string[], boundMs: number = SCRIPT_BOUND_MS): Promise<CmdResult> {
  const proc = Bun.spawn([...argv], {
    cwd: repoRoot,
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

function wrap(work: string): string {
  return `(function() ${work} return hl.dsp.exec_cmd("true") end)()`;
}

// The harness's own read-back: the work's value leaves the compositor as a
// custom event, so no measurement depends on the channel it is measuring.
function emit(tag: string, valueLua: string, work = ""): string {
  return `(function() ${work} return hl.dsp.event(${luaString(tag)} .. ${valueLua}) end)()`;
}

function customData(lines: readonly string[], tag: string): string | null {
  const prefix = `custom>>${tag}`;
  const line = lines.find((l) => l.startsWith(prefix));
  return line === undefined ? null : line.slice(prefix.length);
}

function bare(address: string): string {
  return address.replace(/^0x/, "");
}

function eventName(line: string): string {
  return line.split(">>")[0] ?? "";
}

// Every window event names its window in the first field.
function subject(line: string): string {
  const data = line.slice(eventName(line).length + 2);
  return data.split(",")[0] ?? "";
}

function reply(result: CmdResult): string {
  return `exit ${result.status}, stdout ${JSON.stringify(result.stdout.trim())}, stderr ${JSON.stringify(result.stderr.trim())}`;
}

function sameReply(a: CmdResult, b: CmdResult): boolean {
  return a.status === b.status && a.stdout.trim() === b.stdout.trim() && a.stderr.trim() === b.stderr.trim();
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

  all(): readonly string[] {
    return this.lines;
  }

  close(): void {
    this.socket.destroy();
  }

  // Resolves with the first line at or after `from` that matches. Lines are
  // kept from the moment the socket connected, so a caller that took `from`
  // before it acted cannot miss the event it caused.
  async next(from: number, match: (line: string) => boolean, what: string): Promise<{ index: number; line: string }> {
    const deadline = Date.now() + EVENT_BOUND_MS;
    let cursor = from;
    for (;;) {
      for (; cursor < this.lines.length; cursor += 1) {
        const line = this.lines[cursor];
        if (line !== undefined && match(line)) return { index: cursor, line };
      }
      if (this.ended) throw new SpikeError(`event stream ended while waiting for ${what}`, EXIT.FAILURE);
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new SpikeError(`no ${what} within ${EVENT_BOUND_MS} ms`, EXIT.TIMEOUT);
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

class Compositor {
  readonly stream: EventStream;
  private readonly prefix: readonly string[];
  private readonly nonce: string;
  private marks = 0;

  constructor(hypr: Hypr, stream: EventStream, nonce: string) {
    this.prefix = hypr.prefix;
    this.stream = stream;
    this.nonce = nonce;
  }

  label(name: string): string {
    return `${this.nonce}-${name}:`;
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
    this.marks += 1;
    const name = `${this.nonce}-mark-${this.marks}`;
    const from = this.stream.position();
    const sent = await this.dispatch(`hl.dsp.event(${luaString(name)})`);
    if (sent.status !== 0) throw new SpikeError(`marker dispatch failed: ${reply(sent)}`, EXIT.FAILURE);
    return (await this.stream.next(from, (line) => line === `custom>>${name}`, "sync marker")).index;
  }

  async act(expression: string): Promise<Acted> {
    const from = this.stream.position();
    const result = await this.dispatch(expression);
    const to = await this.mark();
    return { result, lines: this.stream.slice(from, to) };
  }

  async clients(): Promise<readonly unknown[]> {
    const res = await this.hyprctl(["-j", "clients"]);
    if (res.status !== 0) throw new SpikeError(`hyprctl clients failed: ${reply(res)}`, EXIT.FAILURE);
    const parsed = parseJson(res.stdout, "hyprctl -j clients");
    if (!Array.isArray(parsed)) throw new SpikeError("hyprctl -j clients is not an array", EXIT.FAILURE);
    const list: readonly unknown[] = parsed;
    return list;
  }

  async window(address: string): Promise<WindowState> {
    const raw = (await this.clients()).find((client) => recordGet(client, "address") === address);
    if (raw === undefined) throw new SpikeError(`fixture window ${address} is gone`, EXIT.STALE_TARGET);
    return {
      raw,
      stableId: idText(recordGet(raw, "stableId"), `window ${address}`),
      floating: recordGet(raw, "floating") === true,
      workspace: textOf(recordGet(recordGet(raw, "workspace"), "name")),
      workspaceAddress: textOf(recordGet(recordGet(raw, "workspace"), "address")),
      title: textOf(recordGet(raw, "title")),
      tags: stringArray(recordGet(raw, "tags")),
    };
  }
}

// The live instance, resolved the way test/fixtures/lib.sh does: the
// signature in the environment when it still names a live instance,
// otherwise the first live one through `hyprctl -i 0`.
async function resolveHypr(): Promise<Hypr> {
  const res = await run(["hyprctl", "-i", "0", "instances", "-j"]);
  if (res.status !== 0) throw new SpikeError(`no Hyprland instance answers: ${reply(res)}`, EXIT.FAILURE);
  const parsed = parseJson(res.stdout, "hyprctl instances");
  const live = Array.isArray(parsed) ? parsed.map((entry) => textOf(recordGet(entry, "instance"))) : [];
  const first = live[0];
  if (first === undefined || first === "") throw new SpikeError("no live Hyprland instance", EXIT.FAILURE);
  const runtime = process.env["XDG_RUNTIME_DIR"];
  if (runtime === undefined || runtime === "") throw new SpikeError("XDG_RUNTIME_DIR is unset", EXIT.FAILURE);
  const inherited = process.env["HYPRLAND_INSTANCE_SIGNATURE"];
  const signature = inherited !== undefined && inherited !== "" && live.includes(inherited) ? inherited : null;
  return {
    prefix: signature === null ? ["-i", "0"] : [],
    eventSocket: join(runtime, "hypr", signature ?? first, ".socket2.sock"),
  };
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

async function measureVersions(hypr: Hypr): Promise<MeasuredOn> {
  const group = (pattern: RegExp) => (text: string) => pattern.exec(text)?.[1] ?? null;
  const [hyprland, omarchy, sway, rex] = await Promise.all([
    versionOrNull(["hyprctl", ...hypr.prefix, "version"], group(/Hyprland\s+(\S+)/)),
    versionOrNull(["omarchy", "version"], firstNonEmptyLine),
    versionOrNull(["sway", "--version"], group(/sway\s+version\s+(\S+)/i)),
    versionOrNull(["rex", "whoami", "--json"], (text) => {
      const version = recordGet(parseJson(text, "rex whoami"), "rex_version");
      return typeof version === "string" && version !== "" ? version : null;
    }),
  ]);
  return { date: new Date().toISOString().slice(0, 10), hyprland, omarchy, sway, rex };
}

async function launch(compositor: Compositor, id: string): Promise<Fixture> {
  const since = compositor.stream.position();
  const res = await run([join(repoRoot, "test", "fixtures", "launch.sh"), "gtk4", "--id", id]);
  if (res.status !== 0) {
    throw new SpikeError(
      `launch.sh ${id} exited ${res.status}: ${res.stderr.trim()}`,
      res.status === EXIT.TIMEOUT ? EXIT.TIMEOUT : EXIT.FAILURE,
    );
  }
  const record = parseJson(firstNonEmptyLine(res.stdout) ?? "", `launch.sh ${id} output`);
  const pid = recordGet(record, "pid");
  const address = textOf(recordGet(record, "address"));
  if (typeof pid !== "number" || address === "") {
    throw new SpikeError(`launch.sh ${id} reported no window`, EXIT.FAILURE);
  }
  return {
    id,
    pid,
    address,
    stableId: idText(recordGet(record, "stableId"), `fixture ${id}`),
    className: textOf(recordGet(record, "class")),
    log: textOf(recordGet(record, "log")),
    since,
  };
}

// Returns the stream index of the fixture's own close event.
async function closeFixture(compositor: Compositor, fixture: Fixture): Promise<number> {
  const from = compositor.stream.position();
  const res = await run([join(repoRoot, "test", "fixtures", "kill.sh"), "--id", fixture.id]);
  if (res.status !== 0) throw new SpikeError(`kill.sh ${fixture.id} exited ${res.status}: ${res.stderr.trim()}`, EXIT.FAILURE);
  return (await compositor.stream.next(from, (line) => line === `closewindow>>${bare(fixture.address)}`, `close of ${fixture.id}`))
    .index;
}

// A freed window address goes to the next window that opens, so an address
// names a fixture only between that fixture's launch and its close, and only
// after any earlier window at the same address has closed.
function ownedIndexes(lines: readonly string[], fixture: Fixture, closed: number): readonly number[] {
  const address = bare(fixture.address);
  let owned: number[] = [];
  for (let index = fixture.since; index <= closed; index += 1) {
    const line = lines[index];
    if (line === undefined || line.startsWith("custom>>") || subject(line) !== address) continue;
    if (eventName(line) === "closewindow" && index < closed) owned = [];
    else owned.push(index);
  }
  return owned;
}

// Second line of defence for events.txt: a kept line that carries a title
// must carry a fixture's title, or nothing is written at all.
function assertFixtureTitles(lines: readonly string[]): void {
  for (const line of lines) {
    const title = (new RegExp(GRAMMAR.open).exec(line) ?? new RegExp(GRAMMAR.title).exec(line))?.groups?.["title"];
    if (title !== undefined && !title.startsWith("tandem-fixture-")) {
      throw new SpikeError("a kept event line carries a title that is not a fixture's; nothing was written", EXIT.FAILURE);
    }
  }
}

// Whether the fixture's own log comes to hold `needle`, awaited through file
// change notifications up to the event bound.
function logged(log: string, needle: string): Promise<boolean> {
  return new Promise((done) => {
    const holds = (): boolean => readFileSync(log, "utf8").includes(needle);
    const finish = (found: boolean): void => {
      clearTimeout(timer);
      watcher.close();
      done(found);
    };
    const watcher = watch(log, () => {
      if (holds()) finish(true);
    });
    const timer = setTimeout(() => finish(holds()), EVENT_BOUND_MS);
    if (holds()) finish(true);
  });
}

type KeyPair = { readonly before: number; readonly down: number; readonly up: number; readonly after: number };
type KeyTotals = { readonly count: number; readonly kinds: readonly string[]; readonly fields: readonly string[] };

// The handler only counts, and names the fields of what it was given. It
// never reads a field's value, and does nothing once the global is gone or
// belongs to a later run.
function keyRegisterLua(tag: string): string {
  const work =
    `local probe = { count = 0, kinds = {}, fields = {} } _G.${KEY_GLOBAL} = probe ` +
    `probe.sub = hl.on("input.keyboard.key", function(...) ` +
    `if _G.${KEY_GLOBAL} ~= probe then return end ` +
    `probe.count = probe.count + 1 ` +
    `for i = 1, select("#", ...) do local arg = select(i, ...) probe.kinds[i] = type(arg) ` +
    `if type(arg) == "table" then for name in pairs(arg) do probe.fields[tostring(name)] = true end end end ` +
    `end)`;
  return emit(tag, "type(probe.sub)", work);
}

// One down and up pair, 50 ms apart as Omarchy's own bindings send it. The
// counter is read immediately around each send inside the compositor, where
// no real key can come between the two reads.
function keyPairLua(tag: string, fixture: Fixture): string {
  const send = (state: string): string =>
    `hl.dispatch(hl.dsp.send_key_state({ mods = "", key = ${luaString(SYNTHETIC_KEY)}, state = ${luaString(state)}, window = ${luaString(`address:${fixture.address}`)} }))`;
  return wrap(
    `local probe = _G.${KEY_GLOBAL} local before = probe.count ${send("down")} local down = probe.count - before ` +
      `hl.timer(function() local mid = probe.count ${send("up")} ` +
      `hl.dispatch(hl.dsp.event(${luaString(tag)} .. before .. "," .. down .. "," .. (probe.count - mid) .. "," .. probe.count)) ` +
      `end, { timeout = 50, type = "oneshot" })`,
  );
}

async function measureKeyPair(compositor: Compositor, fixture: Fixture): Promise<{ pair: KeyPair | null; note: string }> {
  const tag = compositor.label("pair");
  const from = compositor.stream.position();
  const sent = await compositor.dispatch(keyPairLua(tag, fixture));
  let line: string;
  try {
    line = (await compositor.stream.next(from, (l) => l.startsWith(`custom>>${tag}`), "synthetic key pair")).line;
  } catch (e) {
    if (e instanceof SpikeError && e.exitCode === EXIT.TIMEOUT) return { pair: null, note: reply(sent) };
    throw e;
  }
  const [before, down, up, after] = line.slice(`custom>>${tag}`.length).split(",").map(Number);
  if (before === undefined || down === undefined || up === undefined || after === undefined) {
    return { pair: null, note: "malformed counter report" };
  }
  return { pair: { before, down, up, after }, note: reply(sent) };
}

async function readKeyTotals(compositor: Compositor): Promise<KeyTotals | null> {
  const tag = compositor.label("keys");
  const acted = await compositor.act(
    emit(
      tag,
      `probe.count .. "|" .. table.concat(probe.kinds, ",") .. "|" .. table.concat(names, ",")`,
      `local probe = _G.${KEY_GLOBAL} local names = {} for name in pairs(probe.fields) do names[#names + 1] = name end table.sort(names)`,
    ),
  );
  const data = customData(acted.lines, tag);
  if (data === null) return null;
  const [count, kinds, fields] = data.split("|");
  const list = (text: string | undefined): readonly string[] => (text === undefined || text === "" ? [] : text.split(","));
  return { count: Number(count), kinds: list(kinds), fields: list(fields) };
}

type Teardown = { readonly unsubscribed: string; readonly global: string; readonly fn: string } | null;

// Clears everything the spike left in the compositor and on disk. Each step
// runs even when an earlier one failed.
async function cleanup(compositor: Compositor, scratch: string, logs: readonly string[]): Promise<Teardown> {
  const tag = compositor.label("teardown");
  try {
    const acted = await compositor.act(
      emit(
        tag,
        `tostring(removed) .. "," .. type(_G.${KEY_GLOBAL}) .. "," .. (type(o) == "table" and type(o.${FN_NAME}) or "nil")`,
        `local probe = _G.${KEY_GLOBAL} _G.${KEY_GLOBAL} = nil local removed = "no handler" ` +
          `if type(probe) == "table" and probe.sub ~= nil then removed = pcall(function() probe.sub:remove() end) end ` +
          `if type(o) == "table" then o.${FN_NAME} = nil end`,
      ),
    );
    const [unsubscribed, global, fn] = (customData(acted.lines, tag) ?? "").split(",");
    return unsubscribed === undefined || global === undefined || fn === undefined ? null : { unsubscribed, global, fn };
  } finally {
    try {
      const killed = await run([join(repoRoot, "test", "fixtures", "kill.sh"), "--all"]);
      if (killed.status !== 0) throw new SpikeError(`kill.sh --all exited ${killed.status}: ${killed.stderr.trim()}`, EXIT.FAILURE);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
      for (const log of logs) rmSync(log, { force: true });
    }
  }
}

function assertPublishable(name: string, text: string): void {
  // The host name counts only as a whole word: a short one is part of ordinary words.
  const host = new RegExp(`\\b${hostname().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
  if (text.includes(homedir()) || /\/home\/|\/Users\//.test(text) || (hostname() !== "" && host.test(text))) {
    throw new SpikeError(`${name} would carry a home path or a host name; nothing was written`, EXIT.FAILURE);
  }
}

async function liveMain(stage: string): Promise<number> {
  const isFault = Object.keys(process.env).some((key) => key.startsWith("TANDEM_SPIKE_"));
  const fakeUnstable = process.env["TANDEM_SPIKE_FAKE_UNSTABLE"] === "1";
  const findings: Findings = { blocked: [], degraded: [] };
  const hypr = await resolveHypr();
  const stream = await EventStream.open(hypr.eventSocket);
  const compositor = new Compositor(hypr, stream, `tandem-identity-${process.pid}`);
  const scratch = mkdtempSync(join(process.env["XDG_RUNTIME_DIR"] ?? "/tmp", "tandem-spike-dispatch-"));
  const logs: string[] = [];
  const md: string[] = [];
  let cleaned = false;
  try {
    await compositor.mark();
    const success = await compositor.act(wrap(""));

    const registerTag = compositor.label("register");
    const registered = customData((await compositor.act(keyRegisterLua(registerTag))).lines, registerTag);
    if (registered === null) findings.degraded.push("the input.keyboard.key handler could not be registered");

    const fx1 = await launch(compositor, "fx1");
    logs.push(fx1.log);
    const fx2 = await launch(compositor, "fx2");
    logs.push(fx2.log);
    const addresses = new Set([bare(fx1.address), bare(fx2.address)]);

    const initial = await compositor.window(fx1.address);
    const other = await compositor.window(fx2.address);

    const tagTarget = luaString(`address:${fx1.address}`);
    const tagAdd = await compositor.act(`hl.dsp.window.tag({ tag = ${luaString(`+${FIXTURE_TAG}`)}, window = ${tagTarget} })`);
    const taggedClients = await compositor.clients();
    const tagged = await compositor.window(fx1.address);
    const tagLiteral = tagged.tags.find((tag) => tag.startsWith(FIXTURE_TAG)) ?? null;
    const ruleTags = tagged.tags.filter((tag) => !tag.startsWith(FIXTURE_TAG));
    const tagRemove = await compositor.act(`hl.dsp.window.tag({ tag = ${luaString(`-${FIXTURE_TAG}`)}, window = ${tagTarget} })`);
    const tagGone = !(await compositor.window(fx1.address)).tags.some((tag) => tag.startsWith(FIXTURE_TAG));
    const tagLines = [...tagAdd.lines, ...tagRemove.lines].filter(
      (line) => subject(line) === bare(fx1.address) && !KNOWN_WINDOW_EVENTS.has(eventName(line)),
    );
    const tagNames = [...new Set(tagLines.map(eventName))];
    const tagEvent = tagNames.length === 0 ? null : `^(?:${tagNames.join("|")})>>(?<address>[0-9a-f]+)(?:,(?<data>.*))?$`;
    if (tagLiteral === null) findings.degraded.push("the tag never showed in hyprctl -j clients; its suffix is unmeasured");
    if (!tagGone) findings.degraded.push("removing the tag did not remove it");

    const titleFrom = stream.position();
    process.kill(fx1.pid, "SIGUSR2");
    await stream.next(titleFrom, (line) => /^windowtitle(v2)?>>/.test(line) && subject(line) === bare(fx1.address), "title change of fx1");
    await compositor.mark();
    const retitled = await compositor.window(fx1.address);

    await compositor.act(
      `hl.dsp.window.move({ workspace = ${luaString(MOVE_WORKSPACE)}, follow = false, window = ${luaString(`address:${fx1.address}`)} })`,
    );
    const moved = await compositor.window(fx1.address);
    if (moved.workspace !== MOVE_WORKSPACE) findings.degraded.push(`the move left fx1 on ${moved.workspace}`);

    await compositor.act(`hl.dsp.window.float({ action = "toggle", window = ${luaString(`address:${fx1.address}`)} })`);
    const floated = await compositor.window(fx1.address);
    if (floated.floating === moved.floating) findings.degraded.push("the float toggle did not change the floating state");

    // The reader a fault run replaces: it reports another id once the window has moved.
    const observed = (state: WindowState): string => (fakeUnstable ? `${state.stableId}-fake-unstable` : state.stableId);
    const idAfterMove = observed(moved);
    const idAfterFloat = observed(floated);
    const stable = idAfterMove === initial.stableId && idAfterFloat === initial.stableId;
    const distinct = initial.stableId !== other.stableId;
    if (!stable) findings.blocked.push("stableId changed across the move or the float toggle");
    if (!distinct) findings.blocked.push("two windows carry the same stableId");

    const luaTag = compositor.label("lua");
    const luaData = customData(
      (
        await compositor.act(
          emit(
            luaTag,
            `kind(os, "rename") .. "," .. kind(io, "open")`,
            `local function kind(t, k) return type(t) == "table" and type(t[k]) or "nil" end`,
          ),
        )
      ).lines,
      luaTag,
    );
    const [renameKind, openKind] = (luaData ?? "").split(",");
    const lua = { os_rename: renameKind === "function", io_open: openKind === "function" };
    if (!lua.io_open) findings.blocked.push("io.open is not available to dispatched Lua");

    const idTag = compositor.label("id");
    const luaStableId = customData(
      (
        await compositor.act(
          emit(
            idTag,
            `(w and (type(w.stable_id) .. ":" .. tostring(w.stable_id)) or "nil")`,
            `local w = hl.get_window(${luaString(`address:${fx2.address}`)})`,
          ),
        )
      ).lines,
      idTag,
    );

    const outFile = join(scratch, `${fx2.id}.out`);
    let workReply: CmdResult | null = null;
    let written: string | null = null;
    if (lua.io_open) {
      workReply = (
        await compositor.act(
          wrap(
            `local hit for _, w in ipairs(hl.get_windows()) do if tostring(w.stable_id) == ${luaString(fx2.stableId)} then hit = w end end ` +
              `local f = io.open(${luaString(outFile)}, "w") ` +
              `if hit == nil then f:write("missing") elseif hit.pid == ${fx2.pid} and hit.class == ${luaString(fx2.className)} then f:write(hit.class) else f:write("stale") end f:close()`,
          ),
        )
      ).result;
      written = existsSync(outFile) ? readFileSync(outFile, "utf8") : null;
    }
    const exprDispatch = written === fx2.className && fx2.className !== "";
    if (!exprDispatch) findings.blocked.push("the work-then-dispatcher expression did not run its work against the fixture");

    // The value is put together inside Lua, so finding it in the reply proves
    // hyprctl printed what the expression returned and not its source text.
    const returned = await compositor.act(`(function() return "tandem-spike-" .. "returned" end)()`);
    const printsReturn = returned.result.status === 0 && returned.result.stdout.includes("tandem-spike-returned");
    const resultChannel = printsReturn ? "stdout" : exprDispatch ? "file" : "none";
    if (resultChannel === "none") findings.blocked.push("no result channel: hyprctl prints no returned value and the file was not written");

    const failed = await compositor.act(wrap(`error("tandem-spike-" .. "raised")`));
    const errorsReported = !sameReply(failed.result, success.result);
    const errorText = `${failed.result.stdout}${failed.result.stderr}`.includes("tandem-spike-raised");

    const fnTag = compositor.label("fn");
    const calls = (acted: Acted): readonly string[] =>
      acted.lines.filter((line) => line.startsWith(`custom>>${fnTag}`)).map((line) => line.slice(`custom>>${fnTag}`.length));
    const defined = await compositor.act(
      wrap(`o.${FN_NAME} = function(a) hl.dispatch(hl.dsp.event(${luaString(fnTag)} .. tostring(a))) end`),
    );
    const bareName = await compositor.act(`o.${FN_NAME}`);
    const withArgs = await compositor.act(`o.${FN_NAME}(1)`);
    const wrapped = await compositor.act(wrap(`o.${FN_NAME}(2)`));
    const bareDispatches = calls(bareName).length === 1 && sameReply(bareName.result, success.result);
    const argsDispatch = calls(withArgs).join() === "1" && sameReply(withArgs.result, success.result);
    const wrapperDispatches = calls(wrapped).join() === "2" && sameReply(wrapped.result, success.result);
    const callForm = argsDispatch ? "o.<name>(<args>)" : '(function() o.<name>(<args>) return hl.dsp.exec_cmd("true") end)()';
    if (!argsDispatch && !wrapperDispatches) findings.degraded.push("no form called a named function with arguments");

    const keyPair = registered === null ? { pair: null, note: "handler not registered" } : await measureKeyPair(compositor, fx2);
    if (registered !== null && keyPair.pair === null) findings.degraded.push("the synthetic key pair could not be measured");
    const delivered = keyPair.pair !== null && (await logged(fx2.log, '"event": "key"'));
    if (keyPair.pair !== null && !delivered) {
      findings.degraded.push("the synthetic key never reached the fixture, so fires_for_synthetic is not a measurement");
    }

    const closed1 = await closeFixture(compositor, fx1);
    const closed2 = await closeFixture(compositor, fx2);
    const end = await compositor.mark();
    const totals = registered === null ? null : await readKeyTotals(compositor);
    const teardown = await cleanup(compositor, scratch, logs);
    cleaned = true;
    if (teardown === null || teardown.global !== "nil" || teardown.fn !== "nil") {
      findings.degraded.push("a temporary Lua global or function was left behind");
    }

    const everything = stream.slice(0, end);
    const lineAt = (index: number): string => everything[index] ?? "";
    const owned1 = ownedIndexes(everything, fx1, closed1);
    const fixtureLines = [...owned1, ...ownedIndexes(everything, fx2, closed2)].sort((a, b) => a - b).map(lineAt);
    assertFixtureTitles(fixtureLines);
    const fx1Lines = owned1.map(lineAt);
    const matches = (pattern: string, expected: Readonly<Record<string, string>>): string | null =>
      fx1Lines.find((line) => {
        const groups = new RegExp(pattern).exec(line)?.groups;
        return groups !== undefined && Object.entries(expected).every(([name, value]) => groups[name] === value);
      }) ?? null;
    const address = bare(fx1.address);
    const verified = {
      open: matches(GRAMMAR.open, { address, workspace_address: initial.workspaceAddress, class: fx1.className, title: `tandem-fixture-${fx1.id}` }),
      close: matches(GRAMMAR.close, { address }),
      title: matches(GRAMMAR.title, { address, title: retitled.title }),
      move: matches(GRAMMAR.move, { address, workspace_address: moved.workspaceAddress, workspace: MOVE_WORKSPACE }),
    };
    for (const [name, line] of Object.entries(verified)) {
      if (line === null) findings.degraded.push(`no recorded fixture line matches the ${name} grammar`);
    }
    const seenOnly = (prefix: string, pattern: string): { seen: number; matched: number } => {
      const lines = everything.filter((line) => line.startsWith(prefix));
      return { seen: lines.length, matched: lines.filter((line) => new RegExp(pattern).test(line)).length };
    };
    const active = seenOnly("activewindowv2>>", GRAMMAR.active);
    const layerOpen = seenOnly("openlayer>>", GRAMMAR.layer_open);
    if (active.matched !== active.seen) findings.degraded.push("an activewindowv2 line did not match the active grammar");
    if (layerOpen.matched !== layerOpen.seen) findings.degraded.push("an openlayer line did not match the layer_open grammar");
    const focused = (fixture: Fixture, closed: number): boolean =>
      everything.some((line, index) => index >= fixture.since && index <= closed && line === `activewindowv2>>${bare(fixture.address)}`);
    const fixtureFocused = focused(fx1, closed1) || focused(fx2, closed2);
    if (fixtureFocused) findings.degraded.push("a fixture became the active window");

    const synthetic = keyPair.pair === null ? 0 : keyPair.pair.down + keyPair.pair.up;
    const outsidePair = keyPair.pair === null || totals === null ? (totals?.count ?? 0) : keyPair.pair.before + (totals.count - keyPair.pair.after);
    const unattributed = keyPair.pair === null ? 0 : keyPair.pair.after - keyPair.pair.before - synthetic;
    const firesForReal: true | "unobserved" = outsidePair > 0 ? true : "unobserved";
    const keyEvent = { fires_for_synthetic: synthetic > 0, fires_for_real: firesForReal, fields: totals?.fields ?? [] };

    const leftover = (await compositor.clients()).filter((client) =>
      stringArray(recordGet(client, "tags")).some((tag) => tag.includes(FIXTURE_TAG)),
    ).length;
    if (leftover !== 0) findings.degraded.push(`${leftover} window(s) still carry the ${FIXTURE_TAG} tag`);
    const configErrors = parseJson((await compositor.hyprctl(["-j", "configerrors"])).stdout, "hyprctl -j configerrors");
    const configClean = Array.isArray(configErrors) && configErrors.every((entry) => entry === "");
    if (!configClean) findings.degraded.push("the compositor reports config errors after the run");

    const measured = await measureVersions(hypr);
    const decision = {
      event_grammar: GRAMMAR,
      expr_dispatch: exprDispatch,
      result_channel: resultChannel,
      errors_reported: errorsReported,
      call_form: callForm,
      tag: { dynamic_suffix: tagLiteral === null ? "" : tagLiteral.slice(FIXTURE_TAG.length), event: tagEvent },
      key_event: keyEvent,
      lua,
      measured_on: measured,
    };
    const verdict: Verdict = findings.blocked.length > 0 ? "BLOCKED" : findings.degraded.length > 0 ? "DEGRADED" : "PASS";
    const show = (value: string | null): string => value ?? "unknown";
    const code = (value: string | null): string => (value === null ? "none" : `\`${value}\``);

    md.push(
      "# Identity spike: compositor identity, events, in-compositor execution, tags and the key event",
      "",
      `Measured on: hyprland=${show(measured.hyprland)}, omarchy=${show(measured.omarchy)}, sway=${show(measured.sway)}, rex=${show(measured.rex)}, date=${measured.date}`,
      "",
      isFault
        ? "- Fault injection detected (a TANDEM_SPIKE_* variable is set): outputs written only under spikes/tmp/fault/."
        : "- Live run: decision written to config/defaults/hypr.json, fixtures to test/fixtures/hypr/.",
      ...(fakeUnstable ? ["- TANDEM_SPIKE_FAKE_UNSTABLE=1: the stableId reader reports a different id after the move."] : []),
      "- Two gtk4 fixtures (`fx1`, `fx2`) on `special:tandem-spike`; nothing was focused, made fullscreen or reloaded.",
      "",
      "## (a) Event stream",
      "",
      `- Subscribed to \`.socket2.sock\` and synchronised with a custom marker before any action; ${fixtureLines.length} lines about the two fixtures are kept in events.txt, every other line was dropped unwritten.`,
      `- Kept event names: ${[...new Set(fixtureLines.map(eventName))].join(", ")}.`,
      "",
      "| Event | Regex | Checked against | Result |",
      "| --- | --- | --- | --- |",
      ...(["open", "close", "title", "move"] as const).map(
        (name) =>
          `| ${name} | \`${GRAMMAR[name]}\` | recorded fx1 line | ${verified[name] === null ? "no match" : `matches \`${verified[name]}\``} |`,
      ),
      `| active | \`${GRAMMAR.active}\` | ${active.seen} line(s) of the session, content not recorded | ${active.seen === 0 ? "documented form `activewindowv2>>WINDOWADDRESS`, none seen" : `${active.matched}/${active.seen} match`} |`,
      `| layer_open | \`${GRAMMAR.layer_open}\` | ${layerOpen.seen} line(s) of the session, content not recorded | ${layerOpen.seen === 0 ? "documented form `openlayer>>NAMESPACE`, none seen" : `${layerOpen.matched}/${layerOpen.seen} match`} |`,
      "",
      `- A fixture became the active window: ${fixtureFocused ? "yes" : "no"}.`,
      "",
      "## (b) stableId",
      "",
      `- fx1 at open: \`${initial.stableId}\`; after the move to \`${moved.workspace}\`: \`${idAfterMove}\`; after the float toggle (floating ${String(moved.floating)} -> ${String(floated.floating)}): \`${idAfterFloat}\`.`,
      `- fx2: \`${other.stableId}\`.`,
      `- Unchanged across move and float: ${String(stable)}. Different between the two fixtures: ${String(distinct)}.`,
      `- Inside the compositor, \`stable_id\` of fx2 reads as ${code(luaStableId)} (type:value); \`hyprctl -j clients\` shows \`${other.stableId}\`.`,
      "",
      "## (c) In-compositor execution",
      "",
      `- Lua environment of a dispatched expression: \`os.rename\` is ${renameKind ?? "unreadable"}, \`io.open\` is ${openKind ?? "unreadable"}.`,
      `- \`(function() <work> return hl.dsp.exec_cmd("true") end)()\`, where the work finds fx2 by \`stable_id\`, checks pid and class and writes the class with \`io.open\` to \`<runtime>/tandem-spike-dispatch-*/fx2.out\`: file holds ${code(written)}; hyprctl: ${workReply === null ? "not run" : reply(workReply)}.`,
      `- The same form with empty work: ${reply(success.result)}.`,
      `- An expression that returns a string instead of a dispatcher: ${reply(returned.result)}. hyprctl prints the returned value: ${String(printsReturn)}.`,
      `- Work that calls \`error(...)\`: ${reply(failed.result)}. Reply differs from the successful one: ${String(errorsReported)}; it carries the error message: ${String(errorText)}.`,
      `- Temporary function \`o.${FN_NAME}\` (defined: ${reply(defined.result)}):`,
      `  - bare name \`o.<name>\`: ran ${calls(bareName).length} time(s); ${reply(bareName.result)}; dispatches: ${String(bareDispatches)}.`,
      `  - call with arguments \`o.<name>(1)\`: ran ${calls(withArgs).length} time(s); ${reply(withArgs.result)}; dispatches: ${String(argsDispatch)}.`,
      `  - wrapper \`(function() o.<name>(2) return hl.dsp.exec_cmd("true") end)()\`: ran ${calls(wrapped).length} time(s); ${reply(wrapped.result)}; dispatches: ${String(wrapperDispatches)}.`,
      `- \`call_form\`: \`${callForm}\`. \`result_channel\`: ${resultChannel}. \`expr_dispatch\`: ${String(exprDispatch)}. \`errors_reported\`: ${String(errorsReported)}.`,
      "",
      "## (d) Tag round trip",
      "",
      `- \`hl.dsp.window.tag({ tag = "+${FIXTURE_TAG}", window = "address:<addr>" })\`: ${reply(tagAdd.result)}; \`hyprctl -j clients\` then shows ${code(tagLiteral)}, so a tag added through the dispatcher carries the suffix ${JSON.stringify(decision.tag.dynamic_suffix)}.`,
      `- Other tags on the same fixture, put there by window rules: ${ruleTags.length === 0 ? "none" : ruleTags.map((tag) => `\`${tag}\``).join(", ")}.`,
      `- Event lines for the tag change: ${tagLines.length === 0 ? "none" : tagLines.map((line) => `\`${line}\``).join(", ")}; \`tag.event\`: ${code(tagEvent)}.`,
      `- \`tag = "-${FIXTURE_TAG}"\`: ${reply(tagRemove.result)}; tag gone afterwards: ${String(tagGone)}.`,
      "",
      "## (e) Key event",
      "",
      `- \`hl.on("input.keyboard.key", ...)\` registered: ${registered === null ? "no" : `yes (subscription is a ${registered})`}. The handler counts calls and names the fields of its arguments; it reads no value.`,
      keyPair.pair === null
        ? `- Synthetic \`send_key_state\` down and up pair to unfocused fx2: not measured (${keyPair.note}).`
        : `- Synthetic \`send_key_state\` down and up pair to unfocused fx2 (${keyPair.note}): counter moved by ${keyPair.pair.down} during the down and ${keyPair.pair.up} during the up, read inside the compositor around each send.`,
      `- The fixture's own log shows a key arriving: ${keyPair.pair === null ? "not checked" : delivered ? "yes" : "no"}.`,
      `- Counter before the pair: ${keyPair.pair === null ? "unread" : String(keyPair.pair.before)}; right after the up: ${keyPair.pair === null ? "unread" : String(keyPair.pair.after)}; at the end: ${totals === null ? "unreadable" : String(totals.count)}. Moved outside the pair: ${outsidePair}; moved between the down and the up without belonging to either: ${unattributed}.`,
      `- Handler arguments by position: ${totals === null || totals.kinds.length === 0 ? "never called" : totals.kinds.join(", ")}; field names of table arguments: ${keyEvent.fields.length === 0 ? "none" : keyEvent.fields.join(", ")}.`,
      `- \`fires_for_synthetic\`: ${String(keyEvent.fires_for_synthetic)}. \`fires_for_real\`: ${String(keyEvent.fires_for_real)}.`,
      "",
      "## Cleanup",
      "",
      `- Handler unsubscribed: ${teardown?.unsubscribed ?? "unknown"}; \`_G.${KEY_GLOBAL}\` is ${teardown?.global ?? "unknown"}; \`o.${FN_NAME}\` is ${teardown?.fn ?? "unknown"}.`,
      `- Windows still carrying the \`${FIXTURE_TAG}\` tag: ${leftover}. Config errors after the run: ${configClean ? "none" : "present"}.`,
      "- Both fixtures closed through kill.sh, the dispatch scratch directory and the fixture logs removed.",
      "",
      "## Decision",
      "",
      "- BLOCKED when stableId changes on a move or repeats across windows, when `expr_dispatch` is false, when `result_channel` is none or when `io.open` is missing. DEGRADED when any other measurement above could not be made or cleaned up.",
      ...findings.blocked.map((reason) => `- Blocked: ${reason}.`),
      ...findings.degraded.map((reason) => `- Degraded: ${reason}.`),
    );

    const staged: Readonly<Record<(typeof STAGED)[number], string>> = {
      "hypr.json": `${JSON.stringify(decision, null, 2)}\n`,
      "identity.md": `${md.join("\n")}\n`,
      "events.txt": `${fixtureLines.join("\n")}\n`,
      "clients.json": `${JSON.stringify(
        taggedClients.filter((client) => addresses.has(bare(textOf(recordGet(client, "address"))))),
        null,
        2,
      )}\n`,
    };
    for (const name of STAGED) {
      assertPublishable(name, staged[name]);
      writeFileSync(join(stage, name), staged[name]);
    }
    writeFileSync(join(stage, "verdict.txt"), verdict);
    return EXIT.OK;
  } finally {
    try {
      if (!cleaned) await cleanup(compositor, scratch, logs);
    } finally {
      stream.close();
    }
  }
}

function parseVerdict(text: string): Verdict {
  switch (text.trim()) {
    case "PASS":
      return "PASS";
    case "DEGRADED":
      return "DEGRADED";
    case "BLOCKED":
      return "BLOCKED";
    default:
      throw new SpikeError("the live phase staged no verdict", EXIT.FAILURE);
  }
}

// Runs the live phase once through the guard and promotes what it staged
// only when the guard passed.
async function guardedMain(): Promise<number> {
  const isFault = Object.keys(process.env).some((key) => key.startsWith("TANDEM_SPIKE_"));
  const stage = join(repoRoot, "spikes", "tmp", `identity-stage-${process.pid}`);
  mkdirSync(stage, { recursive: true });
  try {
    const guard = Bun.spawn(
      [join(repoRoot, "test", "live", "guard.sh"), "run", "--", process.execPath, "run", scriptPath, "--live", stage],
      { cwd: repoRoot, stdin: "ignore", stdout: "pipe", stderr: "inherit", timeout: GUARD_BOUND_MS },
    );
    const [output, status] = await Promise.all([new Response(guard.stdout).text(), guard.exited]);
    process.stdout.write(output);
    const outcome = output.trimEnd().split("\n").pop() ?? "";
    if (outcome === "GUARD INCONCLUSIVE") {
      console.error("identity spike: inconclusive, the guard did not let the live phase run; nothing was written");
      return EXIT.INCONCLUSIVE;
    }
    if (outcome !== "GUARD PASS") {
      console.error("identity spike: the guard did not pass; nothing was written");
      return status === EXIT.GUARD_FAIL ? EXIT.GUARD_FAIL : EXIT.FAILURE;
    }
    if (status !== EXIT.OK) {
      console.error(`identity spike: the live phase failed with exit ${status}; nothing was written`);
      return status;
    }

    const verdict = parseVerdict(readFileSync(join(stage, "verdict.txt"), "utf8"));
    const fault = join(repoRoot, "spikes", "tmp", "fault");
    const targets: Readonly<Record<(typeof STAGED)[number], string>> = {
      "hypr.json": isFault ? join(fault, "hypr.json") : join(repoRoot, "config", "defaults", "hypr.json"),
      "identity.md": isFault ? join(fault, "identity.md") : join(repoRoot, "spikes", "results", "identity.md"),
      "events.txt": isFault ? join(fault, "events.txt") : join(repoRoot, "test", "fixtures", "hypr", "events.txt"),
      "clients.json": isFault ? join(fault, "clients.json") : join(repoRoot, "test", "fixtures", "hypr", "clients.json"),
    };
    for (const name of STAGED) {
      mkdirSync(dirname(targets[name]), { recursive: true });
      if (name === "identity.md") {
        const body = readFileSync(join(stage, name), "utf8");
        writeFileSync(
          targets[name],
          `${body}\n## Guard\n\n- The live phase ran once through \`test/live/guard.sh run -- ...\`: ${outcome}.\n\nVERDICT: ${verdict}\n`,
        );
      } else {
        copyFileSync(join(stage, name), targets[name]);
      }
    }
    console.log(`VERDICT: ${verdict}`);
    return verdict === "BLOCKED" ? EXIT.BLOCKED : EXIT.OK;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

async function main(): Promise<number> {
  const stage = process.argv[2] === "--live" ? process.argv[3] : undefined;
  try {
    return stage === undefined ? await guardedMain() : await liveMain(stage);
  } catch (e) {
    if (e instanceof SpikeError) {
      console.error(`identity spike: ${e.message}`);
      return e.exitCode;
    }
    throw e;
  }
}

process.exit(await main());
