// allow: SIZE_OK — plan todo 9 names this single spike file as the only deliverable code file
//
// Measures how a hand-off to an agent in Rex behaves on this machine:
//   Part 1  a stand-in program in a scratch session: send, echo, close.
//   Part 2  three read-only probes, then a fourth through the live guard that
//           finds out which session and tab a Rexy window has on show.
//   Part 3  one real agent request, and exactly one.
// `bun run spikes/handoff.ts` runs all of it. The guard runs this file again
// with `--view-probe <file>` for the fourth probe; no other argument is taken.
import { mkdirSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { EXIT } from "../src/core/exit.ts";

type Verdict = "PASS" | "DEGRADED" | "BLOCKED";
type CmdResult = {
  readonly stdout: string;
  readonly stderr: string;
  readonly status: number;
  readonly pid: number;
};
type MeasuredOn = {
  readonly hyprland: string | null;
  readonly omarchy: string | null;
  readonly sway: string | null;
  readonly rex: string | null;
  readonly date: string;
};
type SessionEvent = {
  readonly index: number;
  readonly kind: string;
  readonly blockId: string | null;
  readonly data: unknown;
};
type Events = {
  readonly pid: number;
  position(): number;
  next(match: (event: SessionEvent) => boolean, from: number, boundMs: number): Promise<SessionEvent | null>;
  since(from: number): readonly SessionEvent[];
  close(): void;
};
type Scratch = { readonly sid: string; readonly window: string; readonly block: string };
type StandIn = {
  readonly send_ok: boolean;
  readonly output_event_kind: string;
  readonly closed_block_exit: number | null;
  readonly closed_block_stderr: string;
  readonly standin_echo_ms: number | null;
  readonly reply_ms: number | null;
  readonly found_by_label: boolean;
  readonly block_event_kinds: readonly string[];
};
// `pane` is set only by a reader that names the pane on show.
type View = { readonly session: string | null; readonly tab: string | null; readonly pane?: string | null };
type Place = { readonly name: string; readonly session: string; readonly tab: string; readonly block: string };
type Reader = {
  readonly name: string;
  // A direct reader asks the server or the client; the others are cross-checks.
  readonly direct: boolean;
  // Whether it can name a tab at all, and the focused pane of that tab.
  readonly namesTab: boolean;
  readonly namesPane: boolean;
  read(): Promise<View>;
  // What to await before reading again, for a reader that costs nothing to call.
  pause?(boundMs: number): Promise<void>;
};
type Reading = { readonly reader: string; readonly lag_ms: number | null; readonly saw: string };
type Step = {
  readonly n: number;
  readonly to: string;
  readonly pace: Pace;
  readonly readings: readonly Reading[];
};
type Pace = "settled" | "rapid";
type Switcher = {
  // The value recorded as `shown_view.switch_method`.
  readonly name: string;
  // The command line, as the report shows it.
  readonly describe: string;
  go(place: Place): Promise<CmdResult>;
};
type Trial = { readonly method: string; readonly status: number; readonly confirmed_by: string };
type ReaderResult = {
  readonly name: string;
  readonly direct: boolean;
  readonly names_pane: boolean;
  readonly passed: boolean;
  readonly worst_lag_ms: number | null;
};
type ViewProbe = {
  readonly client_pid_field: string | null;
  readonly view_actions: readonly string[];
  readonly trials: readonly Trial[];
  readonly switch_method: string | null;
  readonly steps: readonly Step[];
  readonly round_trip_ms: number | null;
  readonly server_moved: boolean;
  readonly held: readonly Reading[];
  readonly attached_both: boolean;
  readonly readers: readonly ReaderResult[];
  readonly method: string | null;
  readonly lag_ms: number | null;
  // Whether the chosen method also named the focused pane of the tab on show.
  readonly pane_accurate: boolean;
  readonly notes: readonly string[];
};
type RealTurn = {
  // Whether the one real request was sent; a later run never sends another.
  readonly attempted: boolean;
  readonly available: boolean;
  readonly first_turn_ms: number | null;
  readonly echo_ms: number | null;
  readonly midturn_typing: "visible" | "not_visible";
  readonly interrupt_key: string | null;
};
type GuardRun =
  | { readonly ran: true; readonly probe: ViewProbe }
  | { readonly ran: false; readonly exit: number };

const SESSION_LABEL = "tandem-spike";
const STANDIN_LABEL = "tandem-spike-agent";
const REAL_LABEL = "tandem-spike-real";
const SCRATCH_LABELS = [SESSION_LABEL, `${SESSION_LABEL}-s1`, `${SESSION_LABEL}-s2`];
const FIXTURE_ID = "t9";
// The Rexy actions that report and change what a window has on show.
const SHOWN_ACTION = "client.view.shown";
const SELECT_ACTION = "session.select";
const LAUNCHER = "omarchy-agent";
const STANDIN_SCRIPT = 'while IFS= read -r l; do echo "GOT:$l"; done';
const STANDIN_TEXT = "hello 你好";
const REAL_PROMPT = "Print the numbers 1 to 300, one per line, as plain text. Do not run any tool.";
const LAST_NUMBER = 300;
const TYPED_MARKER = "tandem-spike-echo";
const INTERRUPT_KEYS = ["escape", "ctrl+c"] as const;
const TITLE_SUFFIX = " — Rexy";
const STATE_READER = "rexy/state.json shown";
const NOWHERE: View = { session: null, tab: null };

// Rex limits each of its own requests to 10 s; a call that takes longer is lost.
const CLI_BOUND_MS = 15000;
// A Rex event follows its cause within milliseconds; five seconds is the
// bound after which a missing event counts as never sent.
const EVENT_BOUND_MS = 5000;
// launch.sh waits up to 15 s for a window and kill.sh up to 20 s for a group.
const SCRIPT_BOUND_MS = 30000;
const GUARD_BOUND_MS = 300000;
// The plan's rule: a direct reader names the view within 200 ms of a change,
// and the round trip from a tab to another and back takes under a second.
const DIRECT_LAG_MS = 200;
const ROUND_TRIP_MS = 1000;
// Rexy saves its state one second after the first unsaved change; readers are
// followed this long after a settled change so that save is seen.
const SETTLE_WINDOW_MS = 2500;
// The plan lets a real request take at least 120 s.
const REAL_FIRST_BOUND_MS = 120000;
// Typing that has not shown after 5 s of a streaming reply counts as not
// visible: a hand-off cannot wait longer than that for its confirmation.
const TYPING_BOUND_MS = 5000;
// Output counts as stopped when the reply has not grown for 2 s, and as
// continuing when it still grows 10 s after the key.
const QUIET_MS = 2000;
const KEY_BOUND_MS = 10000;

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scriptPath = fileURLToPath(import.meta.url);
// What to take down again, newest first: scratch sessions, the fixture, streams.
const undo: Array<() => Promise<void>> = [];

class SpikeError extends Error {}

function recordGet(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  const got: unknown = Reflect.get(value, key);
  return got;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, key: string): string | null {
  const got = recordGet(value, key);
  return typeof got === "string" && got !== "" ? got : null;
}

function list(value: unknown, key: string): readonly unknown[] {
  const got = recordGet(value, key);
  return Array.isArray(got) ? got : [];
}

function parse(source: string): unknown {
  try {
    const parsed: unknown = JSON.parse(source);
    return parsed;
  } catch (e) {
    if (e instanceof SyntaxError) return undefined;
    throw e;
  }
}

function hasCode(e: unknown, code: string): boolean {
  return e instanceof Error && recordGet(e, "code") === code;
}

function firstNonEmptyLine(source: string): string | null {
  for (const line of source.split("\n")) {
    if (line.trim() !== "") return line.trim();
  }
  return null;
}

// Scratch ids are no secret, but no id belongs in a report.
function withoutIds(source: string): string {
  return source.replace(/\b(block|session|window|client):[0-9a-f-]+/g, "<$1 id>").trim();
}

function start(argv: readonly string[], boundMs: number) {
  try {
    return Bun.spawn([...argv], {
      cwd: repoRoot,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: boundMs,
    });
  } catch (e) {
    if (hasCode(e, "ENOENT")) return null;
    throw e;
  }
}

async function run(argv: readonly string[], boundMs: number = CLI_BOUND_MS): Promise<CmdResult> {
  const proc = start(argv, boundMs);
  // A program that is not installed fails the way a shell reports it.
  if (proc === null) {
    return { stdout: "", stderr: `${argv[0] ?? ""}: command not found\n`, status: 127, pid: 0 };
  }
  const [stdout, stderr, status] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, status, pid: proc.pid };
}

function rex(args: readonly string[], boundMs?: number): Promise<CmdResult> {
  return run(["rex", ...args], boundMs);
}

async function unwind(): Promise<void> {
  while (undo.length > 0) {
    const step = undo.pop();
    if (step === undefined) continue;
    try {
      await step();
    } catch (e) {
      console.error(`handoff spike: cleanup step failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

async function scratch(label: string, command: readonly string[]): Promise<Scratch | string> {
  const made = await rex(["new", label, "-c", "/tmp", "--json", ...(command.length > 0 ? ["--", ...command] : [])]);
  const body = parse(made.stdout);
  const sid = text(body, "session_id");
  const first = list(body, "initial_windows")[0];
  const window = text(first, "window_id");
  const block = list(first, "block_ids")[0];
  if (sid !== null) {
    undo.push(async () => {
      const killed = await rex(["kill", sid]);
      if (killed.status !== 0) console.error(`handoff spike: rex kill failed: ${withoutIds(killed.stderr)}`);
    });
  }
  if (made.status !== 0 || sid === null || window === null || typeof block !== "string") {
    return `rex new ${label} failed (exit ${made.status}): ${withoutIds(made.stderr)}`;
  }
  return { sid, window, block };
}

function firstBlock(created: CmdResult): string | null {
  const block = list(parse(created.stdout), "block_ids")[0];
  return typeof block === "string" ? block : null;
}

// Follows `rex events -s <sid> --json`. Each line wraps one event of the session.
function openEvents(sid: string): Events {
  const proc = Bun.spawn(["rex", "events", "-s", sid, "--json"], {
    cwd: repoRoot,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const seen: SessionEvent[] = [];
  const wake = new Set<() => void>();
  let ended = false;
  const note = (line: string): void => {
    const inner = recordGet(recordGet(parse(line), "payload"), "event");
    const type = text(inner, "type");
    if (type === null) return;
    const data = recordGet(inner, "payload");
    const name = type === "block_event" ? text(data, "name") : null;
    seen.push({
      index: seen.length,
      kind: name === null ? type : `${type}/${name}`,
      blockId: text(data, "block_id"),
      data,
    });
    for (const check of [...wake]) check();
  };
  const pump = async (): Promise<void> => {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let pending = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      let cut = pending.indexOf("\n");
      while (cut >= 0) {
        note(pending.slice(0, cut));
        pending = pending.slice(cut + 1);
        cut = pending.indexOf("\n");
      }
    }
  };
  void pump()
    .catch((e: unknown) => {
      console.error(`handoff spike: the event stream broke: ${e instanceof Error ? e.message : String(e)}`);
    })
    .finally(() => {
      ended = true;
      for (const check of [...wake]) check();
    });
  return {
    pid: proc.pid,
    position: () => seen.length,
    since: (from) => seen.slice(from),
    next: (match, from, boundMs) =>
      new Promise((settle) => {
        let cursor = from;
        const finish = (found: SessionEvent | null): void => {
          clearTimeout(timer);
          wake.delete(check);
          settle(found);
        };
        const check = (): void => {
          for (; cursor < seen.length; cursor += 1) {
            const event = seen[cursor];
            if (event !== undefined && match(event)) return finish(event);
          }
          if (ended) finish(null);
        };
        const timer = setTimeout(() => finish(null), boundMs);
        wake.add(check);
        check();
      }),
    close: () => proc.kill(),
  };
}

function connectedAs(pid: number): (event: SessionEvent) => boolean {
  return (event) =>
    event.kind === "client_connected" && recordGet(recordGet(event.data, "principal"), "pid") === pid;
}

// Reads the pane again and again until `seen` holds or the bound passes. Rex
// sends no event for terminal output and `rex block stream` is not
// implemented, so the screen is the only witness; the time it takes to show
// is the thing measured, counted from `since`.
async function captureUntil(
  block: string,
  seen: (screen: string) => boolean,
  since: number,
  boundMs: number,
): Promise<{ readonly ms: number; readonly screen: string } | null> {
  for (;;) {
    const shot = await rex(["capture", "-b", block, "--trim"]);
    const at = performance.now();
    if (shot.status !== 0) return null;
    if (seen(shot.stdout)) return { ms: Math.round(at - since), screen: shot.stdout };
    if (at - since >= boundMs) return null;
  }
}

// Part 1: the stand-in program every later hand-off test talks to.
async function standIn(sid: string, notes: string[]): Promise<StandIn> {
  let sendOk = false;
  let outputKind = "none";
  let closedExit: number | null = null;
  let closedStderr = "";
  let echoMs: number | null = null;
  let replyMs: number | null = null;
  let foundByLabel = false;
  let kinds: readonly string[] = [];

  const events = openEvents(sid);
  undo.push(async () => events.close());
  // The stream's first line is its own arrival in the session: it is live.
  const live = await events.next(connectedAs(events.pid), 0, EVENT_BOUND_MS);
  if (live === null) notes.push("the event stream never reported its own arrival; events may have been missed");

  const created = await rex([
    "run", "-s", sid, "--label", STANDIN_LABEL, "--focus=false", "--json", "--", "sh", "-c", STANDIN_SCRIPT,
  ]);
  const block = firstBlock(created);
  if (created.status !== 0 || block === null) {
    notes.push(`rex run of the stand-in failed (exit ${created.status}): ${withoutIds(created.stderr)}`);
  } else {
    // The login shell hands over to the program: the second process report.
    const running = await events.next(
      (event) =>
        event.kind === "block_event/process_changed" &&
        event.blockId === block &&
        Number(recordGet(recordGet(event.data, "payload"), "generation")) >= 2,
      0,
      EVENT_BOUND_MS,
    );
    if (running === null) notes.push("the stand-in's start was not reported before the send");

    const from = events.position();
    const typedAt = performance.now();
    const sent = await rex(["send", "-b", block, STANDIN_TEXT]);
    const echoed = sent.status === 0
      ? await captureUntil(block, (screen) => screen.includes(STANDIN_TEXT), typedAt, EVENT_BOUND_MS)
      : null;
    echoMs = echoed?.ms ?? null;
    const enteredAt = performance.now();
    const entered = await rex(["send-key", "-b", block, "enter"]);
    const replied = entered.status === 0
      ? await captureUntil(block, (screen) => screen.includes(`GOT:${STANDIN_TEXT}`), enteredAt, EVENT_BOUND_MS)
      : null;
    replyMs = replied?.ms ?? null;
    sendOk = sent.status === 0 && entered.status === 0 && replied !== null;
    if (!sendOk) {
      notes.push(
        `stand-in send failed: send exit ${sent.status}, send-key exit ${entered.status}, reply ${replied === null ? "not seen" : "seen"}: ${withoutIds(sent.stderr + entered.stderr)}`,
      );
    }

    // Finding the block by its label; this call's arrival in the session also
    // proves every event the output caused has been read.
    const listed = await rex(["block", "ls", "-s", sid, "--json"]);
    foundByLabel = list(parse(listed.stdout), "blocks").some(
      (entry) => text(entry, "label") === STANDIN_LABEL && text(entry, "block_id") === block,
    );
    const drained = await events.next(connectedAs(listed.pid), from, EVENT_BOUND_MS);
    if (drained === null) notes.push("the event stream did not report the block listing; the event kinds may be incomplete");
    kinds = [...new Set(events.since(from).filter((event) => event.blockId === block).map((event) => event.kind))];
    outputKind = kinds[0] ?? "none";

    const closed = await rex(["block", "close", block]);
    if (closed.status !== 0) notes.push(`rex block close failed (exit ${closed.status}): ${withoutIds(closed.stderr)}`);
    const after = await rex(["send", "-b", block, "after-close"]);
    closedExit = after.status;
    closedStderr = withoutIds(after.stderr);
  }
  return {
    send_ok: sendOk,
    output_event_kind: outputKind,
    closed_block_exit: closedExit,
    closed_block_stderr: closedStderr,
    standin_echo_ms: echoMs,
    reply_ms: replyMs,
    found_by_label: foundByLabel,
    block_event_kinds: kinds,
  };
}

// Field names of a JSON value, never its values.
function fieldNames(value: unknown, prefix: string): readonly string[] {
  if (Array.isArray(value)) {
    return [...new Set(value.flatMap((item: unknown) => fieldNames(item, `${prefix}[]`)))];
  }
  if (!isRecord(value)) return prefix === "" ? [] : [prefix];
  return Object.entries(value).flatMap(([key, inner]) => fieldNames(inner, prefix === "" ? key : `${prefix}.${key}`));
}

async function hyprPrefix(): Promise<readonly string[]> {
  const signature = process.env["HYPRLAND_INSTANCE_SIGNATURE"];
  if (signature === undefined || signature === "") return ["-i", "0"];
  // A signature inherited across a compositor restart names no live instance.
  const instances = parse((await run(["hyprctl", "-i", "0", "instances", "-j"])).stdout);
  const live = Array.isArray(instances) && instances.some((entry: unknown) => recordGet(entry, "instance") === signature);
  return live ? [] : ["-i", "0"];
}

function pidCandidates(client: unknown): ReadonlyArray<{ readonly path: string; readonly value: number }> {
  const out: Array<{ path: string; value: number }> = [];
  for (const group of ["principal", "info"]) {
    const fields = recordGet(client, group);
    if (!isRecord(fields)) continue;
    for (const [key, value] of Object.entries(fields)) {
      if (typeof value === "number") out.push({ path: `${group}.${key}`, value });
    }
  }
  return out;
}

async function rexClients(): Promise<readonly unknown[]> {
  return list(parse((await rex(["client", "ls", "--json"])).stdout), "clients");
}

// Part 2, third probe: which field of a client equals a window's pid. Names only.
async function pidFieldsOfWindows(hypr: readonly string[]): Promise<readonly string[]> {
  const windows = parse((await run(["hyprctl", ...hypr, "-j", "clients"])).stdout);
  const pids = new Set<number>();
  if (Array.isArray(windows)) {
    for (const window of windows) {
      const pid = recordGet(window, "pid");
      if (typeof pid === "number") pids.add(pid);
    }
  }
  const paths = new Set<string>();
  for (const client of await rexClients()) {
    if (text(recordGet(client, "info"), "kind") !== "app") continue;
    for (const field of pidCandidates(client)) {
      if (pids.has(field.value)) paths.add(field.path);
    }
  }
  return [...paths].sort();
}

function judge(view: View, place: Place): string {
  if (view.session === place.session && view.tab === place.tab) {
    return view.pane === undefined || view.pane === place.block ? "both" : "another pane";
  }
  if (view.session === null && view.tab === null) return "nothing";
  if (view.session === place.session) return view.tab === null ? "session only" : "another tab";
  return "another session";
}

function right(reader: Reader, saw: string): boolean {
  return saw === "both" || (!reader.namesTab && saw === "session only");
}

async function follow(reader: Reader, place: Place, since: number, windowMs: number): Promise<Reading> {
  for (;;) {
    const view = await reader.read();
    const at = performance.now();
    const saw = judge(view, place);
    if (right(reader, saw)) return { reader: reader.name, lag_ms: Math.max(0, Math.round(at - since)), saw };
    if (at - since >= windowMs) return { reader: reader.name, lag_ms: null, saw };
    if (reader.pause !== undefined) await reader.pause(windowMs - (at - since));
  }
}

async function holds(reader: Reader, place: Place, since: number, windowMs: number): Promise<Reading> {
  for (;;) {
    const view = await reader.read();
    const at = performance.now();
    const saw = judge(view, place);
    if (!right(reader, saw)) return { reader: reader.name, lag_ms: null, saw };
    if (at - since >= windowMs) return { reader: reader.name, lag_ms: 0, saw };
    if (reader.pause !== undefined) await reader.pause(windowMs - (at - since));
  }
}

function shownInState(path: string): View {
  let body: unknown;
  try {
    body = parse(readFileSync(path, "utf8"));
  } catch (e) {
    if (hasCode(e, "ENOENT")) return NOWHERE;
    throw e;
  }
  const shown = recordGet(body, "shown");
  if (!isRecord(shown)) return NOWHERE;
  const entry: unknown = Object.values(shown)[0];
  if (!Array.isArray(entry)) return NOWHERE;
  const session: unknown = entry[0];
  const tab: unknown = entry[1];
  return {
    session: typeof session === "string" && session !== "" ? session : null,
    tab: typeof tab === "string" && tab !== "" ? tab : null,
  };
}

// Rexy's own state file, found the way the plan names: through the state home
// in the process's environment. It is re-read when its directory changes.
function stateReader(pid: number, notes: string[]): Reader {
  let home: string | null = null;
  try {
    const entry = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").find((line) => line.startsWith("XDG_STATE_HOME="));
    home = entry === undefined ? null : entry.slice("XDG_STATE_HOME=".length);
  } catch (e) {
    if (!hasCode(e, "ENOENT") && !hasCode(e, "EACCES")) throw e;
  }
  if (home === null || home === "") {
    notes.push("the fixture's XDG_STATE_HOME could not be read from /proc; the state file was not cross-checked");
    return {
      name: STATE_READER,
      direct: false,
      namesTab: true,
      namesPane: false,
      read: async () => NOWHERE,
      pause: (boundMs) => new Promise((done) => setTimeout(done, boundMs)),
    };
  }
  const dir = join(home, "rexy");
  let version = 0;
  let readAt = -1;
  const waiting = new Set<() => void>();
  const watcher = watch(dir, () => {
    version += 1;
    for (const go of [...waiting]) go();
  });
  undo.push(async () => watcher.close());
  return {
    name: STATE_READER,
    direct: false,
    namesTab: true,
    namesPane: false,
    read: async () => {
      readAt = version;
      return shownInState(join(dir, "state.json"));
    },
    pause: (boundMs) =>
      new Promise((done) => {
        if (version !== readAt) return done();
        const go = (): void => {
          clearTimeout(timer);
          waiting.delete(go);
          done();
        };
        const timer = setTimeout(go, boundMs);
        waiting.add(go);
      }),
  };
}

async function ownedTabs(clientId: string, sessions: readonly string[]): Promise<readonly View[]> {
  const views = await Promise.all(sessions.map((sid) => rex(["api", "call", "-s", sid, "session.view"])));
  const out: View[] = [];
  for (let i = 0; i < sessions.length; i += 1) {
    const session = sessions[i];
    if (session === undefined) continue;
    for (const window of list(parse(views[i]?.stdout ?? ""), "windows")) {
      const owns = list(window, "layers").some((layer) =>
        list(layer, "blocks").some((block) => recordGet(block, "owner") === clientId),
      );
      if (owns) out.push({ session, tab: text(window, "window_id") });
    }
  }
  return out;
}

// The view the client itself reports, through the server: Rexy answers
// `client.view.shown` from the state its windows share, hidden or not.
async function shownByClient(clientId: string): Promise<View> {
  const reply = await rex(["api", "call", "client.perform", JSON.stringify({ client_id: clientId, action: SHOWN_ACTION })]);
  const shown = recordGet(parse(reply.stdout), "result");
  return { session: text(shown, "session_id"), tab: text(shown, "tab_id"), pane: text(shown, "pane_id") };
}

function readers(
  clientId: string,
  address: string,
  hypr: readonly string[],
  labels: ReadonlyMap<string, string>,
  blocks: readonly Place[],
  state: Reader,
): readonly Reader[] {
  const sessions = [...new Set(blocks.map((block) => block.session))];
  return [
    state,
    {
      // Set at once, and names the session alone.
      name: "Hyprland window title",
      direct: false,
      namesTab: false,
      namesPane: false,
      read: async () => {
        const windows = parse((await run(["hyprctl", ...hypr, "-j", "clients"])).stdout);
        const mine: unknown = Array.isArray(windows)
          ? windows.find((window: unknown) => recordGet(window, "address") === address)
          : undefined;
        const title = text(mine, "title") ?? "";
        const name = title.endsWith(TITLE_SUFFIX) ? title.slice(0, -TITLE_SUFFIX.length) : "";
        return { session: labels.get(name) ?? null, tab: null };
      },
    },
    {
      name: `api:client.perform:${SHOWN_ACTION}`,
      direct: true,
      namesTab: true,
      namesPane: true,
      read: () => shownByClient(clientId),
    },
    {
      // The sessions the client is attached to: one session only when it has shown no other.
      name: "api:client.inspect",
      direct: true,
      namesTab: false,
      namesPane: false,
      read: async () => {
        const reply = await rex(["api", "call", "client.inspect", JSON.stringify({ client_id: clientId })]);
        const attached = list(recordGet(parse(reply.stdout), "client"), "session_ids");
        const only: unknown = attached.length === 1 ? attached[0] : null;
        return { session: typeof only === "string" ? only : null, tab: null };
      },
    },
    {
      // Rexy takes the terminals of the tab it brings on show; the server lists owners.
      name: "api:session.view",
      direct: true,
      namesTab: true,
      namesPane: false,
      read: async () => {
        const owned = await ownedTabs(clientId, sessions);
        if (owned.length === 1) return owned[0] ?? NOWHERE;
        const held = new Set(owned.map((view) => view.session));
        return { session: held.size === 1 ? (owned[0]?.session ?? null) : null, tab: null };
      },
    },
    {
      // Of the terminals the client owns, the one whose size it asked for last.
      name: "api:com.superlogical.terminal.size",
      direct: true,
      namesTab: true,
      namesPane: false,
      read: async () => {
        const sizes = await Promise.all(blocks.map((block) => rex(["block", "call", "-b", block.block, "-s", block.session, "size"])));
        let newest: View = NOWHERE;
        let newestAt = "";
        for (let i = 0; i < blocks.length; i += 1) {
          const block = blocks[i];
          const size = parse(sizes[i]?.stdout ?? "");
          if (block === undefined || recordGet(size, "owner") !== clientId) continue;
          const asked = list(size, "desired").find((entry) => recordGet(entry, "client_id") === clientId);
          const at = text(asked, "updated_at") ?? "";
          if (at > newestAt) {
            newestAt = at;
            newest = { session: block.session, tab: block.tab };
          }
        }
        return newest;
      },
    },
    {
      // Whether naming the client makes Rex resolve the window that client shows.
      name: "rex -C <client_id> window inspect",
      direct: true,
      namesTab: true,
      namesPane: false,
      read: async () => {
        const reply = parse((await rex(["-C", clientId, "window", "inspect", "--json"])).stdout);
        return { session: text(reply, "session_id"), tab: text(reply, "window_id") };
      },
    },
  ];
}

async function clientByPid(pid: number): Promise<{ readonly clientId: string; readonly field: string } | null> {
  for (const client of await rexClients()) {
    const clientId = text(client, "client_id");
    const field = pidCandidates(client).find((candidate) => candidate.value === pid);
    if (clientId !== null && field !== undefined) return { clientId, field: field.path };
  }
  return null;
}

function namesIn(value: unknown): readonly string[] {
  if (Array.isArray(value)) return value.flatMap((item: unknown) => namesIn(item));
  if (!isRecord(value)) return [];
  const own = text(value, "name");
  return [...(own === null ? [] : [own]), ...Object.values(value).flatMap((inner) => namesIn(inner))];
}

async function change(n: number, switcher: Switcher, place: Place, pace: Pace, all: readonly Reader[]) {
  // Lags count from the start of the command that changes the view.
  const at = performance.now();
  const went = await switcher.go(place);
  const windowMs = pace === "rapid" ? DIRECT_LAG_MS : SETTLE_WINDOW_MS;
  const readings = went.status === 0 ? await Promise.all(all.map((reader) => follow(reader, place, at, windowMs))) : [];
  return { step: { n, to: place.name, pace, readings }, went, at };
}

// Part 2, fourth probe. Runs inside the guard: the Rexy fixture is a window.
async function viewProbe(): Promise<ViewProbe> {
  const notes: string[] = [];
  const empty = {
    view_actions: [], trials: [], switch_method: null, steps: [], round_trip_ms: null, server_moved: false,
    held: [], attached_both: false, readers: [], method: null, lag_ms: null, pane_accurate: false,
  } as const;

  const s1 = await scratch(`${SESSION_LABEL}-s1`, ["sh", "-c", "echo S1-T1-MARKER; exec cat"]);
  if (typeof s1 === "string") throw new SpikeError(s1);
  const second = await rex([
    "window", "new", "-s", s1.sid, `${SESSION_LABEL}-t2`, "--focus=false", "--json", "--", "sh", "-c", "echo S1-T2-MARKER; exec cat",
  ]);
  const secondWindow = text(parse(second.stdout), "window_id");
  const secondBlock = firstBlock(second);
  if (second.status !== 0 || secondWindow === null || secondBlock === null) {
    throw new SpikeError(`rex window new failed (exit ${second.status}): ${withoutIds(second.stderr)}`);
  }
  const s2 = await scratch(`${SESSION_LABEL}-s2`, ["sh", "-c", "echo S2-MARKER; exec cat"]);
  if (typeof s2 === "string") throw new SpikeError(s2);

  const tab1 = { name: "S1 tab 1", session: s1.sid, tab: s1.window, block: s1.block };
  const tab2 = { name: "S1 tab 2", session: s1.sid, tab: secondWindow, block: secondBlock };
  const other = { name: "S2", session: s2.sid, tab: s2.window, block: s2.block };
  const marked = await Promise.all(
    ([[tab1, "S1-T1-MARKER"], [tab2, "S1-T2-MARKER"], [other, "S2-MARKER"]] as const).map(([place, marker]) =>
      captureUntil(place.block, (screen) => screen.includes(marker), performance.now(), EVENT_BOUND_MS),
    ),
  );
  if (marked.some((shot) => shot === null)) notes.push("a scratch pane did not print its marker");

  const killSh = join(repoRoot, "test", "fixtures", "kill.sh");
  // A record left behind by a run that died would refuse the launch.
  await run([killSh, "--id", FIXTURE_ID], SCRIPT_BOUND_MS);
  const events = openEvents(s1.sid);
  undo.push(async () => events.close());
  await events.next(connectedAs(events.pid), 0, EVENT_BOUND_MS);
  const from = events.position();
  undo.push(async () => {
    const killed = await run([killSh, "--id", FIXTURE_ID], SCRIPT_BOUND_MS);
    if (killed.status !== 0) console.error(`handoff spike: kill.sh failed: ${killed.stderr.trim()}`);
  });
  const launched = await run(
    [join(repoRoot, "test", "fixtures", "launch.sh"), "rexy", "--id", FIXTURE_ID, "--session", s1.sid],
    SCRIPT_BOUND_MS,
  );
  const record = parse(firstNonEmptyLine(launched.stdout) ?? "");
  const pid = recordGet(record, "pid");
  const address = text(record, "address");
  if (launched.status !== 0 || typeof pid !== "number" || address === null) {
    throw new SpikeError(`the Rexy fixture did not open (launch.sh exit ${launched.status}): ${launched.stderr.trim()}`);
  }

  // The fixture's client is the one whose pid field is the window's pid; it
  // is looked for again each time a client arrives in the session it shows.
  let client = await clientByPid(pid);
  let cursor = from;
  while (client === null) {
    const arrived = await events.next((event) => event.kind === "client_connected", cursor, EVENT_BOUND_MS);
    if (arrived === null) break;
    cursor = arrived.index + 1;
    client = await clientByPid(pid);
  }
  if (client === null) {
    notes.push("no field under principal or info of any Rex client equals the fixture window's pid");
    return { ...empty, client_pid_field: null, notes };
  }
  const clientId = client.clientId;

  const hypr = await hyprPrefix();
  const labels = new Map([[`${SESSION_LABEL}-s1`, s1.sid], [`${SESSION_LABEL}-s2`, s2.sid]]);
  const all = readers(clientId, address, hypr, labels, [tab1, tab2, other], stateReader(pid, notes));

  const offered = namesIn(parse((await rex(["-C", clientId, "actions", "--json"])).stdout));
  const viewActions = offered.filter((name) => /^(session|client\.tab)\./.test(name)).sort();
  const selectArgs = (place: Place) => ({ session_id: place.session, window_id: place.tab });
  const switchers: readonly Switcher[] = [
    {
      name: "rex -C <client_id> focus",
      describe: "rex -C <client_id> focus <window_id> -s <session_id>",
      go: (place) => rex(["-C", clientId, "focus", place.tab, "-s", place.session]),
    },
    ...(offered.includes(SELECT_ACTION)
      ? [
          {
            name: `rex -C <client_id> do ${SELECT_ACTION}`,
            describe: `rex -C <client_id> do ${SELECT_ACTION} --args '{"session_id":…,"window_id":…}'`,
            go: (place: Place) =>
              rex(["-C", clientId, "do", SELECT_ACTION, "--args", JSON.stringify(selectArgs(place)), "--json"]),
          },
          {
            name: `api:client.perform:${SELECT_ACTION}`,
            describe: `rex api call client.perform '{"client_id":…,"action":"${SELECT_ACTION}","args":{"session_id":…,"window_id":…}}'`,
            go: (place: Place) =>
              rex(["api", "call", "client.perform", JSON.stringify({ client_id: clientId, action: SELECT_ACTION, args: selectArgs(place) })]),
          },
        ]
      : []),
  ];

  // The first change doubles as the trial of each way to switch, in order. A
  // way counts only when a reader that names tabs saw the fixture move: an
  // exit status of 0 says nothing about what is on show.
  const steps: Step[] = [];
  const trials: Trial[] = [];
  let switcher: Switcher | null = null;
  for (const candidate of switchers) {
    const first = await change(1, candidate, tab2, "settled", all);
    const saw = all.find(
      (reader) => reader.namesTab && (first.step.readings.find((reading) => reading.reader === reader.name)?.lag_ms ?? null) !== null,
    );
    const confirmedBy = first.went.status === 0 && saw !== undefined ? saw.name : "nothing";
    trials.push({ method: candidate.describe, status: first.went.status, confirmed_by: confirmedBy });
    if (confirmedBy !== "nothing") {
      switcher = candidate;
      steps.push(first.step);
      break;
    }
    notes.push(
      first.went.status === 0
        ? `${candidate.describe}: exit 0, but no reader saw the fixture show another tab`
        : `${candidate.describe}: exit ${first.went.status}: ${withoutIds(first.went.stderr)}`,
    );
  }
  if (switcher === null) {
    notes.push("no command made the fixture show another tab");
    return { ...empty, client_pid_field: client.field, view_actions: viewActions, trials, notes };
  }

  let serverMoved = false;
  let held: readonly Reading[] = [];
  let roundTripMs: number | null = null;
  let leftAt = 0;
  // Ten changes in all. The fifth and sixth are the round trip: tab 2 to
  // tab 1 and back, read after each step.
  const plan: ReadonlyArray<readonly [Place, Pace]> = [
    [other, "settled"], [tab1, "settled"], [tab2, "settled"], [tab1, "rapid"], [tab2, "rapid"],
    [other, "settled"], [tab1, "settled"], [tab2, "settled"], [other, "settled"],
  ];
  for (let i = 0; i < plan.length; i += 1) {
    const entry = plan[i];
    if (entry === undefined) continue;
    const n = i + 2;
    const done = await change(n, switcher, entry[0], entry[1], all);
    steps.push(done.step);
    if (done.went.status !== 0) {
      notes.push(`change ${n} failed (exit ${done.went.status}): ${withoutIds(done.went.stderr)}`);
      break;
    }
    if (n === 5) leftAt = done.at;
    if (n === 6) roundTripMs = Math.round(done.at - leftAt);
    if (n === 3) {
      // Another client moves the server's active window of the first session
      // to tab 2. The fixture must stay on tab 1, and a reader must say so.
      await rex(["window", "focus", "-s", s1.sid, tab2.tab]);
      const active = text(parse((await rex(["api", "call", "-s", s1.sid, "session.view"])).stdout), "active_window_id");
      serverMoved = active === tab2.tab;
      const since = performance.now();
      held = await Promise.all(all.map((reader) => holds(reader, tab1, since, SETTLE_WINDOW_MS)));
    }
  }

  const fixture = (await rexClients()).find((entry) => text(entry, "client_id") === clientId);
  const attached = list(fixture, "session_ids");
  const complete = steps.length === 10 && steps.every((step) => step.readings.length === all.length);
  const inTime = roundTripMs !== null && roundTripMs <= ROUND_TRIP_MS;
  if (complete && !inTime) notes.push("the round trip took longer than a second; no reader can be judged by it");
  const results = all.map((reader): ReaderResult => {
    const lags = steps.map((step) => step.readings.find((reading) => reading.reader === reader.name));
    const worst = lags.reduce<number | null>(
      (max, reading) => (reading === undefined || reading.lag_ms === null || max === null ? null : Math.max(max, reading.lag_ms)),
      0,
    );
    const stayed = held.find((reading) => reading.reader === reader.name)?.lag_ms === 0;
    const both = lags.every((reading) => reading?.saw === "both");
    return {
      name: reader.name,
      direct: reader.direct,
      names_pane: reader.namesPane,
      passed: complete && inTime && serverMoved && both && stayed && worst !== null && worst <= DIRECT_LAG_MS,
      worst_lag_ms: complete ? worst : null,
    };
  });
  const chosen = results.find((result) => result.direct && result.passed) ?? null;
  return {
    client_pid_field: client.field,
    view_actions: viewActions,
    trials,
    switch_method: switcher.name,
    steps,
    round_trip_ms: roundTripMs,
    server_moved: serverMoved,
    held,
    attached_both: attached.includes(s1.sid) && attached.includes(s2.sid),
    readers: results,
    method: chosen?.name ?? null,
    lag_ms: chosen?.worst_lag_ms ?? null,
    pane_accurate: chosen?.names_pane ?? false,
    notes,
  };
}

async function viewProbeMain(stage: string): Promise<number> {
  const probe = await viewProbe();
  writeFileSync(stage, `${JSON.stringify(probe)}\n`, "utf8");
  return EXIT.OK;
}

// Runs the fourth probe once through the guard. Nothing is decided from a
// run the guard did not pass.
async function guardedViewProbe(): Promise<GuardRun> {
  const stage = join(repoRoot, "spikes", "tmp", `handoff-view-${process.pid}.json`);
  mkdirSync(dirname(stage), { recursive: true });
  try {
    const guard = Bun.spawn(
      [join(repoRoot, "test", "live", "guard.sh"), "run", "--", process.execPath, "run", scriptPath, "--view-probe", stage],
      { cwd: repoRoot, stdin: "ignore", stdout: "pipe", stderr: "inherit", timeout: GUARD_BOUND_MS },
    );
    const [output, status] = await Promise.all([new Response(guard.stdout).text(), guard.exited]);
    process.stdout.write(output);
    const outcome = output.trimEnd().split("\n").pop() ?? "";
    if (outcome === "GUARD INCONCLUSIVE") {
      console.error("handoff spike: inconclusive, the guard did not let the view probe run; nothing was written");
      return { ran: false, exit: EXIT.INCONCLUSIVE };
    }
    if (outcome !== "GUARD PASS") {
      console.error("handoff spike: the guard did not pass; nothing was written");
      return { ran: false, exit: status === EXIT.GUARD_FAIL ? EXIT.GUARD_FAIL : EXIT.FAILURE };
    }
    if (status !== EXIT.OK) {
      console.error(`handoff spike: the view probe failed with exit ${status}; nothing was written`);
      return { ran: false, exit: EXIT.FAILURE };
    }
    // Written a moment ago by this same file.
    const probe = JSON.parse(readFileSync(stage, "utf8")) as ViewProbe;
    return { ran: true, probe };
  } finally {
    rmSync(stage, { force: true });
  }
}

// The highest number that ends a run of three or more consecutive numbers:
// the reply as far as it has come. The screen is read word by word, so the
// count is found whether the agent's renderer keeps one number per line or
// joins the lines into a paragraph. Frames, bullets and list dots around a
// number are ignored; any other word breaks the run, so a lone number
// elsewhere on the screen is not a reply.
function highestCounted(screen: string): number | null {
  let best: number | null = null;
  let previous: number | null = null;
  let length = 0;
  for (const word of screen.split(/\s+/)) {
    const core = word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    if (core === "") continue;
    const value = /^\d{1,3}$/.test(core) ? Number(core) : null;
    if (value === null) length = 0;
    else length = previous !== null && value === previous + 1 ? length + 1 : 1;
    previous = value;
    if (value !== null && length >= 3 && (best === null || value > best)) best = value;
  }
  return best;
}

async function outputAfterKey(block: string): Promise<"stopped" | "continues" | "finished" | "gone"> {
  const began = performance.now();
  let changedAt = began;
  let top: number | null | undefined;
  for (;;) {
    const shot = await rex(["capture", "-b", block, "--trim"]);
    const at = performance.now();
    if (shot.status !== 0) return "gone";
    const value = highestCounted(shot.stdout);
    if (value !== null && value >= LAST_NUMBER) return "finished";
    if (top !== undefined && value !== top) changedAt = at;
    top = value;
    if (at - changedAt >= QUIET_MS) return "stopped";
    if (at - began >= KEY_BOUND_MS) return "continues";
  }
}

const NOT_SENT: RealTurn = {
  attempted: false, available: false, first_turn_ms: null, echo_ms: null, midturn_typing: "not_visible", interrupt_key: null,
};

// Part 3: the one real request. Nothing here is retried.
async function realTurn(sid: string, notes: string[]): Promise<RealTurn> {
  // `--check` resolves the default agent and builds its command line, then
  // stops short of starting it: a launcher that cannot start an agent here
  // is found out without spending the request.
  const ready = await run([LAUNCHER, "--inline", "--check"]);
  if (ready.status !== 0) {
    notes.push(
      `not sent: \`${LAUNCHER} --inline --check\` exited ${ready.status} (${firstNonEmptyLine(ready.stderr) ?? "no message"}), so the launcher cannot start an agent on this machine`,
    );
    return NOT_SENT;
  }
  const unavailable: RealTurn = { ...NOT_SENT, attempted: true };
  const began = performance.now();
  const started = await rex([
    "run", "-s", sid, "--label", REAL_LABEL, "--focus=false", "-c", "/tmp", "--json", "--",
    LAUNCHER, "--inline", "--prompt", REAL_PROMPT,
  ]);
  const block = firstBlock(started);
  if (started.status !== 0 || block === null) {
    notes.push(`the real agent could not be started (rex run exit ${started.status}): ${withoutIds(started.stderr)}`);
    return unavailable;
  }
  const first = await captureUntil(block, (screen) => highestCounted(screen) !== null, began, REAL_FIRST_BOUND_MS);
  if (first === null) {
    notes.push("the real agent showed no number within 120 s, or its pane closed");
    return unavailable;
  }

  const typedAt = performance.now();
  const typed = await rex(["send", "-b", block, TYPED_MARKER]);
  const echoed = typed.status === 0
    ? await captureUntil(block, (screen) => screen.includes(TYPED_MARKER), typedAt, TYPING_BOUND_MS)
    : null;
  if (typed.status !== 0) notes.push(`rex send of the typed marker failed (exit ${typed.status}): ${withoutIds(typed.stderr)}`);

  let interrupt: string | null = null;
  const before = await rex(["capture", "-b", block, "--trim"]);
  if (before.status !== 0 || (highestCounted(before.stdout) ?? 0) >= LAST_NUMBER) {
    notes.push("the reply had ended before a key could be sent; no interrupt key was measured");
  } else {
    for (const key of INTERRUPT_KEYS) {
      const pressed = await rex(["send-key", "-b", block, key]);
      if (pressed.status !== 0) {
        notes.push(`rex send-key ${key} failed (exit ${pressed.status}): ${withoutIds(pressed.stderr)}`);
        break;
      }
      const after = await outputAfterKey(block);
      const alive = after === "stopped" && recordGet(parse((await rex(["block", "call", "-b", block, "-s", sid, "process"])).stdout), "last_exit") === null;
      notes.push(`after ${key} the output ${after}${after === "stopped" ? (alive ? ", the program still running" : ", the program gone") : ""}`);
      if (alive) interrupt = key;
      if (after !== "continues") break;
    }
  }
  return {
    attempted: true,
    available: true,
    first_turn_ms: first.ms,
    echo_ms: echoed?.ms ?? null,
    midturn_typing: echoed === null ? "not_visible" : "visible",
    interrupt_key: interrupt,
  };
}

// The real request an earlier live run sent, kept so that no run sends a second.
function earlierRealTurn(path: string): RealTurn | null {
  let source = "";
  try {
    source = readFileSync(path, "utf8");
  } catch (e) {
    if (!hasCode(e, "ENOENT")) throw e;
  }
  const earlier = recordGet(parse(source), "real_turn");
  if (recordGet(earlier, "attempted") !== true) return null;
  const count = (key: string): number | null => {
    const value = recordGet(earlier, key);
    return typeof value === "number" ? value : null;
  };
  return {
    attempted: true,
    available: recordGet(earlier, "available") === true,
    first_turn_ms: count("first_turn_ms"),
    echo_ms: count("echo_ms"),
    midturn_typing: recordGet(earlier, "midturn_typing") === "visible" ? "visible" : "not_visible",
    interrupt_key: text(earlier, "interrupt_key"),
  };
}

// Scratch sessions a run that died left behind; only this spike's labels.
async function clearStale(notes: string[]): Promise<void> {
  const stale = list(parse((await rex(["ls", "--json"])).stdout), "sessions").filter((entry) =>
    SCRATCH_LABELS.includes(text(entry, "label") ?? ""),
  );
  for (const entry of stale) {
    const sid = text(entry, "session_id");
    if (sid === null) continue;
    const killed = await rex(["kill", sid]);
    if (killed.status !== 0) notes.push(`a stale scratch session could not be removed: ${withoutIds(killed.stderr)}`);
  }
  if (stale.length > 0) notes.push(`${stale.length} scratch session(s) left by an earlier run were removed first`);
}

async function versionOrNull(argv: readonly string[], extract: (out: string) => string | null): Promise<string | null> {
  const res = await run(argv);
  return res.status === 0 ? extract(res.stdout) : null;
}

async function measureVersions(hypr: readonly string[]): Promise<MeasuredOn> {
  const group = (pattern: RegExp) => (out: string) => pattern.exec(out)?.[1] ?? null;
  const [hyprland, omarchy, sway, rexVersion] = await Promise.all([
    versionOrNull(["hyprctl", ...hypr, "version"], group(/Hyprland\s+(\S+)/)),
    versionOrNull(["omarchy", "version"], firstNonEmptyLine),
    versionOrNull(["sway", "--version"], group(/sway\s+version\s+(\S+)/i)),
    versionOrNull(["rex", "whoami", "--json"], (out) => text(parse(out), "rex_version")),
  ]);
  return { hyprland, omarchy, sway, rex: rexVersion, date: new Date().toISOString().slice(0, 10) };
}

function ms(value: number | null): string {
  return value === null ? "not measured" : `${value} ms`;
}

function viewLines(probe: ViewProbe | null): readonly string[] {
  if (probe === null) return ["- Not run: nothing live is started unless the stand-in send worked against the real Rex."];
  const names = probe.readers.map((reader) => reader.name);
  const cell = (step: Step, name: string): string => {
    const reading = step.readings.find((entry) => entry.reader === name);
    if (reading === undefined) return "not read";
    return reading.lag_ms === null ? `no (${reading.saw})` : `${reading.lag_ms} ms (${reading.saw})`;
  };
  return [
    `- Field of \`rex client ls --json\` equal to the fixture window's pid: ${probe.client_pid_field === null ? "none" : `\`${probe.client_pid_field}\``}.`,
    `- View actions the fixture's client lists (\`rex -C <client_id> actions --json\`): ${probe.view_actions.length > 0 ? probe.view_actions.map((name) => `\`${name}\``).join(", ") : "none"}.`,
    "- Ways to switch, tried in order on the first change:",
    ...probe.trials.map((trial) => `  - \`${trial.method}\`: exit ${trial.status}, confirmed by ${trial.confirmed_by}.`),
    `- Switch method: ${probe.switch_method === null ? "none worked" : `\`${probe.switch_method}\``}.`,
    `- Round trip (changes 5 and 6): ${ms(probe.round_trip_ms)} between the two changes; the rule allows ${ROUND_TRIP_MS} ms.`,
    `- A separate CLI client ran \`rex window focus\` on S1 tab 2 after change 3: the server's active window ${probe.server_moved ? "moved there" : "did not move"}. Readers that still named S1 tab 1 for ${SETTLE_WINDOW_MS} ms: ${probe.held.filter((reading) => reading.lag_ms === 0).map((reading) => reading.reader).join(", ") || "none"}.`,
    `- The fixture's client ended attached to both scratch sessions: ${probe.attached_both ? "yes" : "no"}.`,
    "",
    `Each cell is the time from the change to the first reading that named the view, or \`no\` with what the reader named when the window closed (${SETTLE_WINDOW_MS} ms after a settled change, ${DIRECT_LAG_MS} ms after a rapid one).`,
    "",
    `| # | To | Pace | ${names.join(" | ")} |`,
    `| --- | --- | --- | ${names.map(() => "---").join(" | ")} |`,
    ...probe.steps.map((step) => `| ${step.n} | ${step.to} | ${step.pace} | ${names.map((name) => cell(step, name)).join(" | ")} |`),
    "",
    "| Reader | Kind | Named session and tab within 200 ms of every change | Worst lag |",
    "| --- | --- | --- | --- |",
    ...probe.readers.map(
      (reader) => `| ${reader.name} | ${reader.direct ? "direct" : "cross-check"} | ${reader.passed ? "yes" : "no"} | ${ms(reader.worst_lag_ms)} |`,
    ),
    "",
    `- \`shown_view.method\`: ${probe.method === null ? "none qualifies" : `\`${probe.method}\` (worst lag ${ms(probe.lag_ms)})`}.`,
    `- The chosen method also named the focused pane of the tab on show (\`pane_id\` equal to that tab's \`focused_block_id\`) in every reading: ${probe.pane_accurate ? "yes" : "no"}.`,
    ...probe.notes.map((note) => `- Note: ${note}.`),
  ];
}

async function main(): Promise<number> {
  const rexPath = Bun.which("rex");
  // A command double stands in for Rex: nothing live may follow from its answers.
  const doubled = rexPath !== null && resolve(rexPath).startsWith(join(repoRoot, "test", "shims") + sep);
  const outDir = doubled ? join(repoRoot, "spikes", "tmp", "fault") : null;
  const jsonPath = outDir === null ? join(repoRoot, "config", "defaults", "handoff.json") : join(outDir, "handoff.json");
  const mdPath = outDir === null ? join(repoRoot, "spikes", "results", "handoff.md") : join(outDir, "handoff.md");
  const notes: string[] = [];
  const hypr = await hyprPrefix();

  if (!doubled) await clearStale(notes);
  const session = await scratch(SESSION_LABEL, []);
  let part1: StandIn = {
    send_ok: false, output_event_kind: "none", closed_block_exit: null, closed_block_stderr: "",
    standin_echo_ms: null, reply_ms: null, found_by_label: false, block_event_kinds: [],
  };
  if (typeof session === "string") notes.push(session);
  else part1 = await standIn(session.sid, notes);

  const whoami = fieldNames(parse((await rex(["whoami", "--json"])).stdout), "");
  const waited = typeof session === "string"
    ? null
    : await rex(["run", "-s", session.sid, "--wait", "--focus=false", "--", "sh", "-c", "exit 7"]);
  const waitPropagates = waited?.status === 7;
  const windowPidFields = await pidFieldsOfWindows(hypr);

  const live = part1.send_ok && !doubled && typeof session !== "string";
  let probe: ViewProbe | null = null;
  if (live) {
    const guarded = await guardedViewProbe();
    if (!guarded.ran) return guarded.exit;
    probe = guarded.probe;
  }
  const pidField = probe?.client_pid_field ?? (probe === null ? (windowPidFields[0] ?? null) : null);

  const blocked: string[] = [];
  if (!part1.send_ok) blocked.push("text sent to the stand-in program did not arrive (`send_ok` false)");
  if (probe !== null && pidField === null) {
    blocked.push("no field of `rex client ls --json` equals the pid of a graphical Rex client's window");
  }
  if (probe !== null && probe.client_pid_field !== null && probe.switch_method === null) {
    blocked.push("the Rexy fixture could not be made to show another tab and another session from outside");
  }
  if (probe !== null && probe.switch_method !== null && probe.method === null) {
    blocked.push("no direct method names both the session and the tab on show within 200 ms of every change, the round trip included");
  }

  const launcher = Bun.which(LAUNCHER);
  const launcherHasPrompt = launcher !== null && (await run(["grep", "-n", "--", "--prompt", launcher])).status === 0;
  let real: RealTurn = NOT_SENT;
  const realNotes: string[] = [];
  // A request an earlier run sent is kept whatever this run finds, so no run
  // ever sends a second one.
  const earlier = earlierRealTurn(jsonPath);
  if (earlier !== null) {
    real = earlier;
    realNotes.push("not sent again: an earlier live run already sent the one real request this todo allows; its measurements are kept");
    console.log("handoff spike: real agent request skipped: an earlier run already sent the one request; its measurements are kept");
  } else if (!live) {
    realNotes.push("not attempted: nothing live is started unless the stand-in send worked against the real Rex");
  } else if (blocked.length > 0) {
    // The plan allows one request. A blocked run is run again once the owner
    // has decided, so the request is kept for the run that can pass.
    realNotes.push("not attempted: the run was already blocked, and the one real request is kept for a run that can pass");
  } else if (!launcherHasPrompt) {
    realNotes.push("not attempted: the launcher takes no --prompt");
  } else if (typeof session !== "string") {
    try {
      real = await realTurn(session.sid, realNotes);
    } catch (e) {
      // The request may already be out: it counts as sent, so no later run sends another.
      real = { ...NOT_SENT, attempted: true };
      realNotes.push(`the real request broke off: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const degraded: string[] = [];
  if (!real.available) degraded.push("the real request was unavailable");
  else if (real.interrupt_key === null) degraded.push("no key stopped the real agent's output and left it running");
  const verdict: Verdict = blocked.length > 0 ? "BLOCKED" : degraded.length > 0 ? "DEGRADED" : "PASS";

  const measured = await measureVersions(hypr);
  const decision = {
    send_ok: part1.send_ok,
    output_event_kind: part1.output_event_kind,
    closed_block_exit: part1.closed_block_exit,
    standin_echo_ms: part1.standin_echo_ms,
    run_wait_propagates_exit: waitPropagates,
    client_pid_field: pidField,
    shown_view: {
      method: probe?.method ?? null,
      lag_ms: probe?.lag_ms ?? null,
      switch_method: probe?.switch_method ?? null,
    },
    launcher_has_prompt: launcherHasPrompt,
    real_turn: real,
    measured_on: measured,
  };
  const show = (value: string | null): string => value ?? "unknown";
  const lines: string[] = [
    "# Hand-off spike",
    "",
    doubled
      ? "- Fault run (a command double answers for `rex`): outputs written only under spikes/tmp/fault/; no window was opened and no agent was asked."
      : "- Live run: decision written to config/defaults/handoff.json.",
    "- No client or window value is recorded here: field names, timings and the names of the scratch places only.",
    "",
    `Measured on: hyprland=${show(measured.hyprland)}, omarchy=${show(measured.omarchy)}, sway=${show(measured.sway)}, rex=${show(measured.rex)}, date=${measured.date}`,
    "",
    "## Part 1: stand-in program",
    "",
    `- \`rex send\` then \`rex send-key enter\` to a labelled block; \`rex capture --trim\` showed the reply: ${part1.send_ok ? "yes" : "no"} (\`send_ok\`).`,
    `- Time until the typed text showed in \`rex capture\` (\`standin_echo_ms\`, counted from the start of \`rex send\`, so it includes that command and one capture): ${ms(part1.standin_echo_ms)}. Time from enter until the reply showed: ${ms(part1.reply_ms)}.`,
    `- Event kinds that named the block between the send and the reply, from \`rex events -s <sid> --json\`: ${part1.block_event_kinds.length > 0 ? part1.block_event_kinds.join(", ") : "none"} (\`output_event_kind\`: ${part1.output_event_kind}). Rex sends no event for terminal output, and \`rex block stream\` answers "not implemented"; the screen is read until the text shows.`,
    `- A block is found by its label with \`rex block ls -s <sid> --json\` (\`.blocks[] | select(.label == "<label>") | .block_id\`): ${part1.found_by_label ? "found" : "not found"}.`,
    `- \`rex send\` after \`rex block close\` (\`closed_block_exit\`): ${part1.closed_block_exit === null ? "not measured" : `exit ${part1.closed_block_exit}`}${part1.closed_block_stderr === "" ? "" : `, stderr \`${part1.closed_block_stderr}\``}.`,
    ...notes.map((note) => `- Note: ${note}.`),
    "",
    "## Part 2: probes",
    "",
    `- Field names of \`rex whoami --json\`: ${whoami.length > 0 ? whoami.map((name) => `\`${name}\``).join(", ") : "not read"}.`,
    `- \`rex run -s <sid> --wait --focus=false -- sh -c 'exit 7'\` ${waited === null ? "was not run" : `exited ${waited.status}`} (\`run_wait_propagates_exit\`: ${String(waitPropagates)}).`,
    `- Fields under \`principal\` or \`info\` of a graphical client in \`rex client ls --json\` that equal the pid of a Hyprland window: ${windowPidFields.length > 0 ? windowPidFields.map((name) => `\`${name}\``).join(", ") : "none found outside the fixture"}.`,
    "",
    "## Part 2, fourth probe: what a Rexy window has on show",
    "",
    ...viewLines(probe),
    "",
    "## Part 3: one real agent request",
    "",
    `- Launcher found through \`PATH\`: ${launcher === null ? "none" : `\`${launcher.replace(homedir(), "~")}\``}. It must be the one the Rex server's panes run: on this machine the desktop session (the systemd user manager and the Rex server) puts \`~/.local/share/omarchy-qt612/bin\` ahead of \`/usr/bin\`, whose older \`omarchy-agent\` does not know the default agent \`omo\`, so the spike is run with that same \`PATH\`.`,
    `- The launcher takes \`--prompt\`: ${launcherHasPrompt ? "yes" : "no"} (\`launcher_has_prompt\`).`,
    `- The one request was sent (\`attempted\`): ${real.attempted ? "yes" : "no"}.`,
    `- Available: ${real.available ? "yes" : "no"}. Time until the first number (\`first_turn_ms\`, counted from the start of \`rex run\`): ${ms(real.first_turn_ms)}.`,
    `- Typing while the reply streamed (\`midturn_typing\`): ${real.available ? real.midturn_typing : "not measured"}. Time until the typed marker showed (\`echo_ms\`): ${ms(real.echo_ms)}.`,
    `- Interrupt key: ${real.interrupt_key ?? "none"} (\`interrupt_key\`).`,
    ...realNotes.map((note) => `- Note: ${note}.`),
    "",
    "## Decision",
    "",
    ...(blocked.length > 0 ? blocked.map((reason) => `- Blocked: ${reason}.`) : ["- Nothing blocks."]),
    ...(blocked.length === 0 ? degraded.map((reason) => `- Degraded: ${reason}; the stop effect for the hand-off block is \`rex block close\`.`) : []),
    "",
    `VERDICT: ${verdict}`,
  ];

  mkdirSync(dirname(jsonPath), { recursive: true });
  mkdirSync(dirname(mdPath), { recursive: true });
  writeFileSync(jsonPath, `${JSON.stringify(decision, null, 2)}\n`, "utf8");
  writeFileSync(mdPath, `${lines.join("\n")}\n`, "utf8");
  console.log(`handoff spike: send_ok: ${String(part1.send_ok)}`);
  console.log(`VERDICT: ${verdict}`);
  return verdict === "BLOCKED" ? EXIT.BLOCKED : EXIT.OK;
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void unwind().finally(() => process.exit(130));
  });
}

const args = process.argv.slice(2);
const stage = args.length === 2 && args[0] === "--view-probe" && args[1] !== "" ? args[1] : undefined;
if (args.length > 0 && stage === undefined) {
  console.error("Usage: bun run spikes/handoff.ts");
  process.exit(EXIT.USAGE);
}

let exitCode: number = EXIT.FAILURE;
try {
  exitCode = stage === undefined ? await main() : await viewProbeMain(stage);
} catch (e) {
  if (!(e instanceof SpikeError)) throw e;
  console.error(`handoff spike: ${e.message}`);
} finally {
  await unwind();
}
process.exit(exitCode);
