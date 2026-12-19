// allow: SIZE_OK — the plan names this one file for open, arrange, return and close and their shared C7 sequence
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolDeps } from "../src/commands/_attempt.ts";
import { procProcesses } from "../src/commands/_process.ts";
import { UsageError } from "../src/commands/_window.ts";
import { arrange, parseArgs as parseArrange } from "../src/commands/arrange.ts";
import { CLOSE_BOUND_MS, closeWindow } from "../src/commands/close.ts";
import { launchCommand, openWindow, parseArgs as parseOpen } from "../src/commands/open.ts";
import type { OpenRequest } from "../src/commands/open.ts";
import { returnWindow } from "../src/commands/return.ts";
import { OPEN_BOUND_MS } from "../src/core/drawer.ts";
import { EXIT } from "../src/core/exit.ts";
import { DISPATCHING, readJournal } from "../src/core/journal.ts";
import { stop } from "../src/core/latch.ts";
import { HANDED_TAG, readOwned, recordOwned } from "../src/core/ownership.ts";
import { ensureRuntimeDir } from "../src/core/paths.ts";
import { readState } from "../src/core/state.ts";
import type { TandemState } from "../src/core/state.ts";
import { mintRef, observeWorld } from "../src/core/target.ts";
import type { WindowRef } from "../src/core/target.ts";
import { targetAssertLua } from "../src/hypr/dispatch.ts";
import { FakeHypr, fixtureClients } from "./support/fake-hypr.ts";
import type { FakeAction, FakeDispatch } from "./support/fake-hypr.ts";
import { manualTimers } from "./support/manual-timers.ts";
import type { ManualTimers } from "./support/manual-timers.ts";
import { putDecision } from "./tools/approval-demo.ts";

type Client = Record<string, unknown>;
type Pending = NonNullable<TandemState["pending_approval"]>;

const repoRoot = join(import.meta.dir, "..");
// Windows need a live pid to have a fingerprint; the launched program's
// window is the test runner's parent, every other window the runner itself.
const LIVE = process.pid;
const APP_PID = process.ppid;
const ROOT = 424242;
const DEAD = 999_999_999;
const [OWNED, HANDED, STRANGER, APP, SEED] = ["5001", "5002", "5003", "6001", "6002"] as const;
const SPIKE = "special:tandem-spike";
const DRAWER = "special:scratchpad";
const ENV_NAMES = [
  "TANDEM_STATE_DIR", "TANDEM_CONFIG", "TANDEM_DRAWER_SEED", "TANDEM_DRAWER_WORKSPACE", "TANDEM_CAPTURE_JSON",
] as const;

const [template] = fixtureClients() as [Client];

function workspace(name: string): Client {
  return { address: name, type: name.startsWith("special:") ? "special" : "normal", name };
}

function client(stableId: string, change: Client = {}): Client {
  const address = `0x${Number(stableId).toString(16)}`;
  return { ...template, stableId, address, pid: LIVE, tags: [], at: [0, 0], size: [640, 480], ...change };
}

let base = "";
let fake: FakeHypr;
let timers: ManualTimers;
let deps: ToolDeps;
let clients: Client[] = [];
const killed: number[] = [];
const savedEnv = new Map<string, string | undefined>();

function setClients(next: Client[]): void {
  clients = next;
  fake.setClients(next);
}

function change(stableId: string, patch: Client): void {
  setClients(clients.map((entry) => (entry["stableId"] === stableId ? { ...entry, ...patch } : entry)));
}

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), "tandem-tools-window-"));
  for (const name of ENV_NAMES) savedEnv.set(name, process.env[name]);
  for (const name of ENV_NAMES) delete process.env[name];
  Object.assign(process.env, { TANDEM_STATE_DIR: join(base, "state"), TANDEM_CONFIG: join(base, "config") });
  clients = [client(OWNED), client(HANDED, { tags: [HANDED_TAG] }), client(STRANGER)];
  fake = await FakeHypr.start({ clients });
  timers = manualTimers();
  killed.length = 0;
  deps = {
    ipc: { schedule: timers.schedule },
    approval: { clock: { now: () => new Date(0), after: () => () => undefined }, timeoutMs: 60_000 },
    processes: {
      launchedRoot: procProcesses.launchedRoot,
      descends: (pid, root) => pid === APP_PID && root === ROOT,
      killGroup: (root) => void killed.push(root),
    },
  };
});

afterEach(async () => {
  const actions = fake.dispatches.flatMap((sent) => sent.actions);
  await fake.stop();
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(base, { recursive: true, force: true });
  // Nothing any tool sends may focus, go fullscreen, move the pointer or follow a window.
  const moving = actions.filter(
    (action) => /focus|fullscreen|cursor|toggle_special/.test(action.name) || (action.args[0] as Client | undefined)?.["follow"] === true,
  );
  expect(moving).toEqual([]);
});

async function own(stableId: string): Promise<WindowRef> {
  const world = await observeWorld(deps.ipc);
  const window = world.windows.find((candidate) => candidate.stable_id === stableId);
  const ref = window === undefined ? null : mintRef(window, world);
  if (ref === null) throw new Error(`window ${stableId} has no fingerprint`);
  recordOwned(ref, "t18");
  return ref;
}

function journal(tool: string): string[] {
  return readJournal()
    .filter((record) => record.tool === tool)
    .map((record) => [record.kind, record.outcome].filter(Boolean).join(" "));
}

function dispatchingRecords(): number {
  return readJournal().filter((record) => record.kind === DISPATCHING).length;
}

function actsOnWindow(sent: FakeDispatch): boolean {
  return sent.actions.some((action) => action.name.startsWith("window."));
}

function windowDispatches(): FakeDispatch[] {
  return fake.dispatches.filter(actsOnWindow);
}

interface Launch {
  readonly command: string;
  readonly rules: Client;
}

function launchOf(action: FakeAction): Launch | null {
  const [command, rules] = action.args;
  if (action.name !== "exec_cmd" || typeof command !== "string" || command === "true") return null;
  return { command, rules: (rules ?? {}) as Client };
}

function launches(): Launch[] {
  return fake.dispatches.flatMap((sent) => sent.actions.flatMap((action) => launchOf(action) ?? []));
}

function onLaunch(handle: (launch: Launch) => void): void {
  fake.onDispatch((sent) => {
    for (const action of sent.actions) {
      const launch = launchOf(action);
      if (launch !== null) handle(launch);
    }
  });
}

/** Plays the program `open` starts: it writes its pid file and, unless told otherwise, maps one window. */
function programRuns(where: string, opensWindow = true): void {
  onLaunch(({ command }) => {
    const pidFile = /echo \$\$ >(\S+\.pid);/.exec(command)?.[1];
    if (pidFile === undefined) return;
    writeFileSync(pidFile, `${ROOT}\n`);
    if (!opensWindow) return;
    setClients([...clients, client(APP, { pid: APP_PID, workspace: workspace(where) })]);
    fake.emit(`openwindow>>${Number(APP).toString(16)},${where},org.tandem.fixture,app`);
  });
}

/** Plays the owner's drawer seed: one window of her agent on the drawer. */
function seedRuns(): void {
  process.env["TANDEM_DRAWER_SEED"] = '["tandem-seed","--drawer"]';
  onLaunch(({ command }) => {
    if (command.startsWith("setsid ")) return;
    setClients([...clients, client(SEED, { pid: DEAD, workspace: workspace(DRAWER) })]);
    fake.emit(`openwindow>>${Number(SEED).toString(16)},${DRAWER},org.tandem.seed,agent`);
  });
}

function opening(change: Partial<OpenRequest> = {}): OpenRequest {
  return { ...parseOpen(["--workspace", SPIKE, "--", "python3", "app.py"]), ...change };
}

describe("open", () => {
  test("launches unfocused on the named workspace, journals dispatching first, and owns the one window", async () => {
    programRuns(SPIKE);
    const journalAtLaunch: string[][] = [];
    onLaunch(() => void journalAtLaunch.push(journal("open")));
    const request = parseOpen(["--label", "t18", "--workspace", SPIKE, "--float", "--size", "400x300", "--", "python3", "app.py"]);
    expect(await openWindow(request, deps)).toMatchObject({ exit: EXIT.OK, stable_id: APP, error: null });
    expect(readOwned().map((entry) => [entry.stable_id, entry.label])).toEqual([[APP, "t18"]]);
    const [launch, ...more] = launches();
    expect(more).toEqual([]);
    expect(launch?.command.startsWith("setsid bash -c ")).toBe(true);
    expect(launch?.rules).toEqual({ workspace: `${SPIKE} silent`, float: true, no_initial_focus: true, size: [400, 300] });
    expect(journalAtLaunch).toEqual([["action.dispatching"]]);
    expect(journal("open")).toEqual(["action.dispatching", "action.applied applied"]);
    expect(killed).toEqual([]);
  });

  test("adds render_unfocused when capture.json says hidden capture needs it", async () => {
    const capture = join(base, "capture.json");
    writeFileSync(capture, JSON.stringify({ hidden_fresh: true, needs_render_unfocused: true }));
    process.env["TANDEM_CAPTURE_JSON"] = capture;
    programRuns(SPIKE);
    expect((await openWindow(opening(), deps)).exit).toBe(EXIT.OK);
    expect(launches().map((launch) => launch.rules)).toEqual([
      { workspace: `${SPIKE} silent`, no_initial_focus: true, render_unfocused: true },
    ]);
  });

  test("places the window with one asserted compositor call under its own action id", async () => {
    programRuns(SPIKE);
    fake.onDispatch((sent) => {
      const moved = sent.actions.find((action) => action.name === "window.move")?.args[0] as Client | undefined;
      if (moved !== undefined) change(APP, { at: [moved["x"], moved["y"]] });
    });
    expect(await openWindow(opening({ pos: { x: 1200, y: 700 } }), deps)).toMatchObject({ exit: EXIT.OK, stable_id: APP });
    const [owned] = readOwned();
    const [placed, ...more] = windowDispatches();
    expect(more).toEqual([]);
    expect(owned !== undefined && placed?.expression.includes(targetAssertLua(owned))).toBe(true);
    expect(placed?.actions.map((action) => action.name)).toEqual(["window.move", "exec_cmd"]);
    expect(placed?.actions[0]?.args[0]).toMatchObject({ x: 1200, y: 700, relative: false });
    expect(journal("open")).toEqual(["action.dispatching", "action.applied applied", "action.dispatching", "action.applied applied"]);
    expect(new Set(readJournal().filter((record) => record.kind === DISPATCHING).map((record) => record.action_id)).size).toBe(2);
  });

  test("an empty drawer with no seed exits 7 drawer_not_seeded and dispatches nothing", async () => {
    expect(await openWindow(opening({ workspace: null }), deps)).toMatchObject({ exit: EXIT.UNSUPPORTED, error: "drawer_not_seeded" });
    expect(fake.dispatches).toEqual([]);
    expect(journal("open")).toEqual(["action.refused drawer_not_seeded"]);
  });

  test("an empty drawer is seeded the owner's way, and its window awaited, before the program opens there", async () => {
    seedRuns();
    programRuns(DRAWER);
    expect(await openWindow(opening({ workspace: null }), deps)).toMatchObject({ exit: EXIT.OK, stable_id: APP });
    const placed = launches().map((launch) => [launch.command.startsWith("setsid ") ? "program" : launch.command, launch.rules["workspace"]]);
    expect(placed).toEqual([
      ["tandem-seed --drawer", `${DRAWER} silent`],
      ["program", `${DRAWER} silent`],
    ]);
  });

  test("a drawer that already holds a window is not seeded again", async () => {
    seedRuns();
    setClients([...clients, client(SEED, { pid: DEAD, workspace: workspace(DRAWER) })]);
    programRuns(DRAWER);
    expect((await openWindow(opening({ workspace: null }), deps)).exit).toBe(EXIT.OK);
    expect(launches().map((launch) => launch.command.startsWith("setsid "))).toEqual([true]);
  });

  test("no window within the bound kills the launched process group and exits 3", async () => {
    programRuns(SPIKE, false);
    const outcome = openWindow(opening(), deps);
    await timers.when(() => timers.pending.some((timer) => timer.ms === OPEN_BOUND_MS));
    timers.fireOnly(OPEN_BOUND_MS);
    expect(await outcome).toMatchObject({ exit: EXIT.TIMEOUT, error: "timeout", stable_id: null });
    expect(killed).toEqual([ROOT]);
    expect(readOwned()).toEqual([]);
    expect(journal("open")).toEqual(["action.dispatching", "action.not_applied timeout"]);
  });

  test("a stop while the drawer is seeded ends the action before the program is launched", async () => {
    seedRuns();
    programRuns(DRAWER);
    onLaunch(({ command }) => {
      if (!command.startsWith("setsid ")) stop();
    });
    expect(await openWindow(opening({ workspace: null }), deps)).toMatchObject({ exit: EXIT.STOPPED, error: "stopped" });
    expect(launches().map((launch) => launch.command)).toEqual(["tandem-seed --drawer"]);
    expect(journal("open")).toEqual(["action.dispatching", "action.not_applied stopped"]);
  });

  test("a set latch refuses before anything is sent", async () => {
    stop();
    expect(await openWindow(opening(), deps)).toMatchObject({ exit: EXIT.STOPPED, error: "stopped" });
    expect(fake.dispatches).toEqual([]);
    expect(journal("open")).toEqual(["action.refused stopped"]);
  });
});

describe("arrange", () => {
  test("applies every change in one asserted compositor call, journalled before it is sent", async () => {
    const ref = await own(OWNED);
    const seen: number[] = [];
    fake.onDispatch((sent) => {
      if (!actsOnWindow(sent)) return;
      seen.push(dispatchingRecords());
      change(OWNED, { workspace: workspace("special:tandem-spike2"), floating: true, size: [400, 300], at: [10, 20] });
    });
    const request = parseArrange([OWNED, "--workspace", "special:tandem-spike2", "--float", "on", "--size", "400x300", "--pos", "10,20"]);
    expect(await arrange(request, deps)).toMatchObject({ exit: EXIT.OK, stable_id: OWNED, error: null });
    const [sent, ...more] = windowDispatches();
    expect(more).toEqual([]);
    expect(sent?.expression.includes(targetAssertLua(ref))).toBe(true);
    expect(sent?.actions.map((action) => action.name)).toEqual(["window.move", "window.float", "window.resize", "window.move", "exec_cmd"]);
    const args = sent?.actions.map((action) => action.args[0]) ?? [];
    expect(args[0]).toMatchObject({ workspace: "special:tandem-spike2", follow: false });
    expect(args[1]).toMatchObject({ action: "on" });
    expect(args[2]).toMatchObject({ x: 400, y: 300, relative: false });
    expect(args[3]).toMatchObject({ x: 10, y: 20, relative: false });
    expect(seen).toEqual([1]);
    expect(journal("arrange")).toEqual(["action.dispatching", "action.applied applied"]);
  });

  test("an effect the probe does not show is not_applied", async () => {
    await own(OWNED);
    expect(await arrange(parseArrange([OWNED, "--size", "400x300"]), deps)).toMatchObject({ exit: EXIT.FAILURE, error: "not_applied" });
    expect(windowDispatches()).toHaveLength(1);
    expect(journal("arrange")).toEqual(["action.dispatching", "action.not_applied not_applied"]);
  });

  test("a probe that cannot run leaves the effect unknown, exit 9", async () => {
    await own(OWNED);
    fake.onDispatch((sent) => {
      if (actsOnWindow(sent)) fake.setReply("clients", "not json");
    });
    expect(await arrange(parseArrange([OWNED, "--float", "off"]), deps)).toMatchObject({ exit: EXIT.UNKNOWN_EFFECT, error: "unknown_effect" });
    expect(journal("arrange")).toEqual(["action.dispatching", "action.unknown unknown_effect"]);
  });

  test.each([
    ["handed over", HANDED],
    ["neither owned nor handed over", STRANGER],
  ])("a window %s is refused with exit 4 and no dispatching record", async (_label, stableId) => {
    expect(await arrange(parseArrange([stableId, "--float", "on"]), deps)).toMatchObject({ exit: EXIT.REFUSED, error: "not_owned" });
    expect(fake.dispatches).toEqual([]);
    expect(dispatchingRecords()).toBe(0);
    expect(journal("arrange")).toEqual(["action.refused not_owned"]);
  });

  test("a closed window is a stale target, exit 5", async () => {
    await own(OWNED);
    setClients(clients.filter((entry) => entry["stableId"] !== OWNED));
    expect(await arrange(parseArrange([OWNED, "--float", "on"]), deps)).toMatchObject({ exit: EXIT.STALE_TARGET, error: "stale_target" });
    expect(fake.dispatches).toEqual([]);
  });

  test("moving a window onto the empty, unseeded drawer exits 7 and moves nothing", async () => {
    await own(OWNED);
    expect(await arrange(parseArrange([OWNED, "--workspace", DRAWER]), deps)).toMatchObject({ exit: EXIT.UNSUPPORTED, error: "drawer_not_seeded" });
    expect(fake.dispatches).toEqual([]);
    expect(dispatchingRecords()).toBe(0);
  });

  test("a set latch exits 6 without dispatching", async () => {
    await own(OWNED);
    stop();
    expect(await arrange(parseArrange([OWNED, "--float", "on"]), deps)).toMatchObject({ exit: EXIT.STOPPED, error: "stopped" });
    expect(fake.dispatches).toEqual([]);
  });
});

describe("return", () => {
  test("moves a handed-over window to the owner's workspace, unfollowed, and takes the tag off, once approved", async () => {
    const monitors = [
      { focused: false, activeWorkspace: { id: 1, name: "1" } },
      { focused: true, activeWorkspace: { id: 3, name: "3" } },
    ];
    fake.setReply("monitors", JSON.stringify(monitors));
    fake.onDispatch((sent) => {
      if (actsOnWindow(sent)) change(HANDED, { workspace: workspace("3"), tags: [] });
    });
    const shown = pendingApproval();
    const outcome = returnWindow({ stableId: HANDED, json: false }, deps);
    answer(await shown, "approve");
    expect(await outcome).toMatchObject({ exit: EXIT.OK, stable_id: HANDED });
    const [sent, ...more] = windowDispatches();
    expect(more).toEqual([]);
    expect(sent?.actions.map((action) => action.name)).toEqual(["window.move", "window.tag", "exec_cmd"]);
    expect(sent?.actions[0]?.args[0]).toMatchObject({ workspace: "3", follow: false });
    expect(sent?.actions[1]?.args[0]).toMatchObject({ tag: `-${HANDED_TAG}` });
    expect(journal("return")).toEqual(["action.dispatching", "action.applied applied"]);
  });

  test.each([
    ["owned", OWNED, "not_handed_over"],
    ["neither owned nor handed over", STRANGER, "not_owned"],
  ])("a window %s is refused with exit 4", async (_label, stableId, error) => {
    await own(OWNED);
    expect(await returnWindow({ stableId, json: false }, deps)).toMatchObject({ exit: EXIT.REFUSED, error });
    expect(fake.dispatches).toEqual([]);
    expect(dispatchingRecords()).toBe(0);
  });
});

function closes(stableId: string): void {
  fake.onDispatch((sent) => {
    if (!actsOnWindow(sent)) return;
    setClients(clients.filter((entry) => entry["stableId"] !== stableId));
    fake.emit(`closewindow>>${Number(stableId).toString(16)}`);
  });
}

/** Resolves with the approval state.json shows; the watch is in place before the first read. */
function pendingApproval(): Promise<Pending> {
  const watcher = watch(ensureRuntimeDir());
  return new Promise<Pending>((resolve, reject) => {
    const check = (): void => {
      const pending = readState().pending_approval;
      if (pending === null) return;
      watcher.close();
      resolve(pending);
    };
    watcher.on("change", check);
    watcher.on("error", reject);
    check();
  });
}

function answer(shown: Pending, decision: "approve" | "deny"): void {
  putDecision(JSON.stringify({ id: shown.id, decision, payload_sha256: shown.payload_sha256, epoch: shown.epoch }));
}

describe("close", () => {
  test("an owned window closes without approval, confirmed by its close event, and is no longer recorded", async () => {
    const ref = await own(OWNED);
    closes(OWNED);
    expect(await closeWindow({ stableId: OWNED, json: false }, deps)).toMatchObject({ exit: EXIT.OK, stable_id: OWNED });
    expect(readOwned()).toEqual([]);
    const [sent, ...more] = windowDispatches();
    expect(more).toEqual([]);
    expect(sent?.expression.includes(targetAssertLua(ref))).toBe(true);
    expect(sent?.actions.map((action) => action.name)).toEqual(["window.close", "exec_cmd"]);
    expect(readJournal().some((record) => record.kind.startsWith("approval."))).toBe(false);
    expect(journal("close")).toEqual(["action.dispatching", "action.applied applied"]);
  });

  test("a handed-over window closes only after the owner approves", async () => {
    closes(HANDED);
    const shown = pendingApproval();
    const outcome = closeWindow({ stableId: HANDED, json: false }, deps);
    answer(await shown, "approve");
    expect(await outcome).toMatchObject({ exit: EXIT.OK, stable_id: HANDED });
    expect(windowDispatches()).toHaveLength(1);
    expect(journal("close")).toEqual(["action.dispatching", "action.applied applied"]);
  });

  test("a denied close exits 4 with no dispatching record", async () => {
    const shown = pendingApproval();
    const outcome = closeWindow({ stableId: HANDED, json: false }, deps);
    answer(await shown, "deny");
    expect(await outcome).toMatchObject({ exit: EXIT.REFUSED, error: "denied" });
    expect(fake.dispatches.filter(actsOnWindow)).toEqual([]);
    expect(dispatchingRecords()).toBe(0);
    expect(journal("close")).toEqual(["action.refused denied"]);
  });

  test("a window neither owned nor handed over exits 4 not_owned", async () => {
    expect(await closeWindow({ stableId: STRANGER, json: false }, deps)).toMatchObject({ exit: EXIT.REFUSED, error: "not_owned" });
    expect(fake.dispatches).toEqual([]);
    expect(dispatchingRecords()).toBe(0);
  });

  test("a window still there when the bound ends is not_applied", async () => {
    await own(OWNED);
    const outcome = closeWindow({ stableId: OWNED, json: false }, deps);
    await timers.when(() => timers.pending.some((timer) => timer.ms === CLOSE_BOUND_MS));
    timers.fireOnly(CLOSE_BOUND_MS);
    expect(await outcome).toMatchObject({ exit: EXIT.FAILURE, error: "not_applied" });
    expect(journal("close")).toEqual(["action.dispatching", "action.not_applied not_applied"]);
  });
});

describe("arguments and the launched program", () => {
  test.each([[[]], [[OWNED]], [[OWNED, "--size", "400"]], [[OWNED, "--pos", "1;2"]], [[OWNED, "--float", "maybe"]], [[OWNED, "x", "--float", "on"]], [[OWNED, "--workspace", "--json"]]])(
    "arrange %j is a usage error",
    (argv) => {
      expect(() => parseArrange(argv)).toThrow(UsageError);
    },
  );

  test.each([[[]], [["app"]], [["--"]], [["--size", "0x3", "--", "app"]], [["--label"]], [["--label", "--json", "--", "app"]], [["--workspace", "--json", "--", "app"]]])("open %j is a usage error", (argv) => {
    expect(() => parseOpen(argv)).toThrow(UsageError);
  });

  test("open --label seat is reserved for the second seat: exit 2, nothing launched", () => {
    const marker = join(base, "seat-launched");
    const argv = ["--label", "seat", "--", "touch", marker];
    expect(() => parseOpen(argv)).toThrow(UsageError);
    expect(parseOpen(["--label", "Seat", "--", "true"]).label).toBe("Seat");
    const bin = join(repoRoot, "bin", "tandem");
    const usage = Bun.spawnSync([bin, "open", "--json", ...argv], { cwd: repoRoot });
    expect(usage.exitCode).toBe(EXIT.USAGE);
    expect(JSON.parse(usage.stdout.toString())).toEqual({ ok: false, tool: "open", error: "usage", code: EXIT.USAGE });
    expect(existsSync(marker)).toBe(false);
    expect(fake.dispatches).toEqual([]);
    expect(launches()).toEqual([]);
  });

  test("the commands are discovered and a usage error exits 2 with one JSON line", () => {
    const bin = join(repoRoot, "bin", "tandem");
    const help = JSON.parse(Bun.spawnSync([bin, "help", "--json"], { cwd: repoRoot }).stdout.toString());
    const names: string[] = help.commands.map((entry: { name: string }) => entry.name);
    expect(["arrange", "close", "open", "return"].every((name) => names.includes(name))).toBe(true);
    for (const argv of [["arrange", "--json"], ["arrange", OWNED, "--workspace", "--json"]]) {
      const usage = Bun.spawnSync([bin, ...argv], { cwd: repoRoot });
      expect(usage.exitCode).toBe(EXIT.USAGE);
      expect(JSON.parse(usage.stdout.toString())).toEqual({ ok: false, tool: "arrange", error: "usage", code: EXIT.USAGE });
    }
    const program = Bun.spawnSync([bin, "open", "--size", "bad", "--", "app", "--json"], { cwd: repoRoot });
    expect(program.exitCode).toBe(EXIT.USAGE);
    expect(program.stdout.toString()).toBe("");
  });

  test("the launch records its pid and runs the argv exactly, with no shell expansion", async () => {
    const pidFile = join(base, "launch.pid");
    const out = join(base, "out.txt");
    const literal = `it's "quoted" $HOME; $(false)`;
    const shell = Bun.spawn(["sh", "-c", launchCommand(["bash", "-c", 'printf "%s" "$1" > "$2"', "x", literal, out], pidFile)]);
    expect(await shell.exited).toBe(0);
    expect(readFileSync(out, "utf8")).toBe(literal);
    expect(procProcesses.launchedRoot(pidFile)).toBeGreaterThan(1);
  });

  test("lineage and pid files are read from /proc and the file as written", () => {
    expect(procProcesses.descends(process.pid, process.ppid)).toBe(true);
    expect(procProcesses.descends(process.ppid, process.pid)).toBe(false);
    const pidFile = join(base, "partial.pid");
    expect(procProcesses.launchedRoot(pidFile)).toBe(null);
    writeFileSync(pidFile, "123");
    expect(procProcesses.launchedRoot(pidFile)).toBe(null);
    writeFileSync(pidFile, "123\n");
    expect(procProcesses.launchedRoot(pidFile)).toBe(123);
  });
});
