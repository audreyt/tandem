// allow: SIZE_OK — the plan names this one file for the ax commands, their seat gate and seat click --ax
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run as runAxCommand, runAx } from "../src/commands/ax.ts";
import { tailAuditLog } from "../src/core/audit.ts";
import { EXIT } from "../src/core/exit.ts";
import { digest, readJournal } from "../src/core/journal.ts";
import { listLocks } from "../src/core/lock.ts";
import { helperEnv, realIo } from "../src/seat/ax-seat.ts";
import type { AxIo, Env } from "../src/seat/ax-seat.ts";
import { runSeatAction } from "../src/seat/commands.ts";
import { FakeHelper, FakeSeatHost } from "./support/fake-seat-input.ts";

const repoRoot = join(import.meta.dir, "..");
const ENV_NAMES = ["TANDEM_RUNTIME_DIR", "TANDEM_STATE_DIR", "TANDEM_CONFIG", "TANDEM_AX_JSON", "TANDEM_AX_TEST_PROBE"];
const DISPLAY = "wayland-tandem-ax-test";
const APP = 500;
const DENIED = 600;
const SNAPSHOT = `s${APP}-00000000002a`;
const GTK4_PROVED = { gtk4: { node_count: 12, action_ok: true, text_ok: true, extents_ok: true }, measured_on: { date: "2026-12-18" } };

let base = "";
let runtime = "";
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "tandem-ax-"));
  runtime = join(base, "runtime");
  for (const name of ENV_NAMES) saved.set(name, process.env[name]);
  process.env["TANDEM_RUNTIME_DIR"] = runtime;
  process.env["TANDEM_STATE_DIR"] = join(base, "state");
  process.env["TANDEM_CONFIG"] = join(base, "config");
  process.env["TANDEM_AX_JSON"] = join(base, "ax.json");
  writeAxJson(GTK4_PROVED);
  mkdirSync(join(runtime, "seat"), { recursive: true });
  writeFileSync(join(runtime, "seat", "display"), `${DISPLAY}\n`);
  writeFileSync(join(runtime, "seat", "sway.sock"), "");
});

afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(base, { recursive: true, force: true });
});

function writeAxJson(table: unknown): void {
  writeFileSync(join(base, "ax.json"), JSON.stringify(table));
}

const rect = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });

const SEAT_TREE = {
  id: 1,
  nodes: [
    {
      id: 3,
      nodes: [
        { id: 7, pid: APP, app_id: "org.tandem.fixture", rect: rect(10, 20, 800, 600), window_rect: rect(2, 30, 796, 568) },
      ],
      floating_nodes: [
        { id: 9, pid: DENIED, app_id: "org.tandem.pinentryfixture", rect: rect(0, 0, 320, 200), window_rect: rect(0, 0, 320, 200) },
      ],
    },
  ],
};

interface Reply {
  readonly code: number;
  readonly reply: Record<string, unknown>;
}

type Helper = (request: Record<string, unknown>) => Reply;

const TREE_REPLY = {
  ok: true,
  snapshot: SNAPSHOT,
  pid: APP,
  nodes: [{ ref: "r.0.0", role: "push button", name: "Toggle", extents_window: rect(24, 72, 592, 34) }],
};

const helperDouble: Helper = (request) => {
  const toolkits = Array.isArray(request["toolkits"]) ? request["toolkits"] : [];
  switch (request["op"]) {
    case "tree":
    case "find":
      return { code: 0, reply: TREE_REPLY };
    case "press":
    case "set_text":
    case "extents":
      if (!toolkits.includes("gtk4")) return { code: EXIT.UNSUPPORTED, reply: { ok: false, error: "unsupported", message: "gtk4" } };
      return { code: 0, reply: { ok: true, snapshot: request["snapshot"], ref: request["ref"], pressed: true, extents_window: rect(24, 72, 592, 34) } };
    default:
      return { code: EXIT.USAGE, reply: { ok: false, error: "usage", message: "op" } };
  }
};

interface Fake {
  readonly io: AxIo;
  readonly helperRequests: Record<string, unknown>[];
  readonly helperEnvs: Env[];
  readonly swayCalls: (readonly string[])[];
}

function fake(helper: Helper = helperDouble, options: { swayExit?: number; parents?: Record<number, number> } = {}): Fake {
  const helperRequests: Record<string, unknown>[] = [];
  const helperEnvs: Env[] = [];
  const swayCalls: (readonly string[])[] = [];
  const io: AxIo = {
    async run(argv, env) {
      if (argv[0] === "swaymsg") {
        swayCalls.push(argv);
        return options.swayExit === undefined
          ? { code: 0, stdout: JSON.stringify(SEAT_TREE), stderr: "" }
          : { code: options.swayExit, stdout: "", stderr: "no sway" };
      }
      const request = JSON.parse(argv[3] ?? "{}") as Record<string, unknown>;
      helperRequests.push(request);
      helperEnvs.push(env);
      const { code, reply } = helper(request);
      return { code, stdout: `${JSON.stringify(reply)}\n`, stderr: "" };
    },
    readText(path) {
      const proc = /^\/proc\/(\d+)\/stat$/.exec(path);
      if (proc === null) return realIo.readText(path);
      const parent = options.parents?.[Number(proc[1])];
      return parent === undefined ? null : `${proc[1]} (fixture app) S ${parent} 1 1 0 -1`;
    },
  };
  return { io, helperRequests, helperEnvs, swayCalls };
}

function journalKinds(): string[] {
  return readJournal().map((record) => record.kind);
}

interface Printed {
  readonly code: number;
  /** Every line printed on stdout, each parsed as JSON. */
  readonly json: Record<string, unknown>[];
}

async function printed(command: () => Promise<number>): Promise<Printed> {
  const lines: string[] = [];
  const log = spyOn(console, "log").mockImplementation((line: unknown) => {
    lines.push(String(line));
  });
  const error = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const code = await command();
    return { code, json: lines.map((line) => JSON.parse(line) as Record<string, unknown>) };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

const USAGE_JSON = { ok: false, error: "usage", message: expect.any(String), code: EXIT.USAGE };

describe("ax tree and find", () => {
  test("tree asks the helper about the seat application only", async () => {
    const double = fake();
    const result = await runAx(["tree", "--pid", String(APP), "--json"], double.io);
    expect(result.code).toBe(EXIT.OK);
    expect(result.body["snapshot"]).toBe(SNAPSHOT);
    expect(double.swayCalls).toEqual([["swaymsg", "-s", join(runtime, "seat", "sway.sock"), "-r", "-t", "get_tree"]]);
    expect(double.helperRequests).toEqual([{ op: "tree", pid: APP }]);
    expect(double.helperEnvs[0]?.["TANDEM_AX_STATE_DIR"]).toBe(join(runtime, "ax"));
    expect(double.helperEnvs[0]?.["WAYLAND_DISPLAY"]).toBe(DISPLAY);
  });

  test("find passes role and name", async () => {
    const double = fake();
    const result = await runAx(["find", "--pid", String(APP), "--role", "button", "--name", "Toggle"], double.io);
    expect(result.code).toBe(EXIT.OK);
    expect(double.helperRequests).toEqual([{ op: "find", pid: APP, role: "button", name: "Toggle" }]);
  });

  test("a child process of a seat window is in the seat", async () => {
    const double = fake(helperDouble, { parents: { 501: APP, [APP]: 1 } });
    expect((await runAx(["tree", "--pid", "501"], double.io)).code).toBe(EXIT.OK);
  });

  test("no_tree exits 7", async () => {
    const double = fake(() => ({ code: EXIT.UNSUPPORTED, reply: { ok: false, error: "no_tree", message: "bare" } }));
    const result = await runAx(["tree", "--pid", String(APP)], double.io);
    expect([result.code, result.body["error"]]).toEqual([EXIT.UNSUPPORTED, "no_tree"]);
  });
});

describe("ax refusals", () => {
  test("a process outside the seat is refused and never asked", async () => {
    const double = fake(helperDouble, { parents: { 777: 1 } });
    const result = await runAx(["tree", "--pid", "777"], double.io);
    expect([result.code, result.body["error"]]).toEqual([EXIT.REFUSED, "not_in_seat"]);
    expect(double.helperRequests).toEqual([]);
  });

  test("a denied class is refused, audited and never asked", async () => {
    for (const argv of [["tree", "--pid", String(DENIED)], ["press", `s${DENIED}-0a:r.0`]]) {
      const double = fake();
      const result = await runAx(argv, double.io);
      expect([result.code, result.body["error"]]).toEqual([EXIT.REFUSED, "policy_denied"]);
      expect(double.helperRequests).toEqual([]);
      const [record] = tailAuditLog(1);
      expect([record?.tool, record?.class, record?.decision, record?.target_kind]).toEqual([
        `ax.${argv[0]}`,
        "org.tandem.pinentryfixture",
        "refuse",
        "seat",
      ]);
    }
  });

  test("a seat that is down exits 7 before anything is asked", async () => {
    rmSync(join(runtime, "seat", "display"));
    const double = fake();
    const result = await runAx(["find", "--pid", String(APP)], double.io);
    expect([result.code, result.body["error"]]).toEqual([EXIT.UNSUPPORTED, "seat_down"]);
    expect([double.swayCalls, double.helperRequests]).toEqual([[], []]);
  });

  test("a seat whose sway does not answer is down", async () => {
    const double = fake(helperDouble, { swayExit: 1 });
    const result = await runAx(["tree", "--pid", String(APP)], double.io);
    expect([result.code, result.body["error"]]).toEqual([EXIT.UNSUPPORTED, "seat_down"]);
    expect(double.helperRequests).toEqual([]);
  });

  test("bad arguments exit 2", async () => {
    for (const argv of [["tree"], ["press"], ["bogus"], ["tree", "--pid", "1"], ["press", "not-a-ref"], ["set-text", `${SNAPSHOT}:r.0`]]) {
      expect((await runAx(argv, fake().io)).code).toBe(EXIT.USAGE);
    }
  });

  test.each<[string[]]>([
    [["tree", "--pid", "--json"]],
    [["tree", "--pid", "--json", String(APP)]],
    [["find", "--pid", String(APP), "--name", "--json"]],
    [["find", "--pid", String(APP), "--role", "--json"]],
    [["find", "--pid", String(APP), "--name", "--role", "push button", "--json"]],
    [["set-text", `${SNAPSHOT}:r.0.1`, "--text", "--json"]],
    [["press", "--snapshot", SNAPSHOT, "--ref", "--json"]],
    [["press", `${SNAPSHOT}:r.0.0`, "--pid", "--json"]],
    [["tree", "--pid", String(APP), "--bogus", "--json"]],
    [["find", "--json"]],
  ])("ax %p is a usage error and asks nothing", async (argv) => {
    const double = fake();
    const result = await runAx(argv, double.io);
    expect([result.code, result.body["error"]]).toEqual([EXIT.USAGE, "usage"]);
    expect([double.swayCalls, double.helperRequests]).toEqual([[], []]);
  });

  test("--json before the subcommand still selects it", async () => {
    const double = fake();
    expect((await runAx(["--json", "tree", "--pid", String(APP)], double.io)).code).toBe(EXIT.OK);
  });

  test("tandem ax --json prints one JSON object for a usage error", async () => {
    const ran = await printed(() => runAxCommand(["tree", "--pid", "--json"]));
    expect(ran.code).toBe(EXIT.USAGE);
    expect(ran.json).toEqual([USAGE_JSON]);
  });
});

describe("ax press and set-text", () => {
  test("press dispatches once with the proved toolkits and journals the action", async () => {
    const double = fake();
    const result = await runAx(["press", `${SNAPSHOT}:r.0.0`, "--json"], double.io);
    expect([result.code, result.body["pressed"], result.body["con_id"]]).toEqual([EXIT.OK, true, 7]);
    expect(double.helperRequests).toEqual([{ op: "press", snapshot: SNAPSHOT, ref: "r.0.0", pid: APP, toolkits: ["gtk4"] }]);
    const records = readJournal();
    expect(records.map((record) => record.kind)).toEqual(["action.dispatching", "action.applied"]);
    expect(records[0]?.action_id).toBe(records[1]?.action_id ?? "");
    expect(listLocks().filter((lock) => lock.live)).toEqual([]);
  });

  test("set-text accepts --snapshot and --ref and keeps the text out of the journal", async () => {
    const double = fake();
    const args = ["set-text", "--snapshot", SNAPSHOT, "--ref", "r.0.1", "--text", "ax-text", "--pid", String(APP)];
    expect((await runAx(args, double.io)).code).toBe(EXIT.OK);
    expect(double.helperRequests).toEqual([
      { op: "set_text", text: "ax-text", snapshot: SNAPSHOT, ref: "r.0.1", pid: APP, toolkits: ["gtk4"] },
    ]);
    expect(readJournal()[0]?.payload_sha256).toBe(digest("ax-text").sha256);
    const journal = readdirSync(join(base, "state", "journal")).map((file) => readFileSync(join(base, "state", "journal", file), "utf8"));
    expect(journal.join("")).not.toContain("ax-text");
  });

  test("a stale snapshot exits 5 and the action is not applied", async () => {
    const double = fake(() => ({ code: EXIT.STALE_TARGET, reply: { ok: false, error: "stale_ref", message: "old" } }));
    const result = await runAx(["press", `${SNAPSHOT}:r.0.0`], double.io);
    expect([result.code, result.body["error"]]).toEqual([EXIT.STALE_TARGET, "stale_ref"]);
    expect(journalKinds()).toEqual(["action.dispatching", "action.not_applied"]);
  });

  test("a --pid that is not the snapshot's exits 5 before the helper", async () => {
    const double = fake();
    const result = await runAx(["press", `${SNAPSHOT}:r.0.0`, "--pid", "501"], double.io);
    expect([result.code, result.body["error"]]).toEqual([EXIT.STALE_TARGET, "stale_ref"]);
    expect(double.helperRequests).toEqual([]);
  });

  test("an error after the dispatch is an unknown effect", async () => {
    const double = fake(() => ({ code: EXIT.FAILURE, reply: { ok: false, error: "atspi_error", message: "bus" } }));
    const result = await runAx(["press", `${SNAPSHOT}:r.0.0`], double.io);
    expect(result.code).toBe(EXIT.UNKNOWN_EFFECT);
    expect(journalKinds()).toEqual(["action.dispatching", "action.unknown"]);
  });

  test("the stop latch refuses with exit 6 and nothing dispatched", async () => {
    writeFileSync(join(runtime, "ctl"), "3 1\n");
    for (const argv of [["press", `${SNAPSHOT}:r.0.0`], ["set-text", `${SNAPSHOT}:r.0.1`, "--text", "x"]]) {
      const double = fake();
      const result = await runAx(argv, double.io);
      expect([result.code, result.body["error"]]).toEqual([EXIT.STOPPED, "stopped"]);
      expect(double.helperRequests).toEqual([]);
    }
    expect(journalKinds()).toEqual([]);
  });

  test("without ax.json no toolkit is proved and the helper's refusal exits 7", async () => {
    rmSync(join(base, "ax.json"));
    const double = fake();
    const result = await runAx(["press", `${SNAPSHOT}:r.0.0`], double.io);
    expect([result.code, result.body["error"]]).toEqual([EXIT.UNSUPPORTED, "unsupported"]);
    expect(double.helperRequests[0]?.["toolkits"]).toEqual([]);
  });
});

// The seat command runs against FakeSeatHost (sway, /proc and the status
// probe) with the seat input helper as a double on its real Unix socket; the
// accessibility helper and the gate's get_tree are the `fake()` doubles.
describe("seat click --ax", () => {
  const REF = `${SNAPSHOT}:r.0.0`;
  const AT = { x: 10 + 2 + 24 + 296, y: 20 + 30 + 72 + 17 };
  let host: FakeSeatHost;
  let pointer: FakeHelper;

  beforeEach(() => {
    host = new FakeSeatHost();
    host.windows = [{ id: 7, pid: APP, app_id: "org.tandem.fixture", rect: rect(10, 20, 800, 600) }];
    host.ticks.set(APP, "4242");
    pointer = FakeHelper.start(join(runtime, "seat", "input.sock"));
  });

  afterEach(() => {
    pointer.stop();
  });

  const click = (io: AxIo, ...args: string[]): Promise<Printed> => printed(() => runSeatAction("click", args, host, io));
  const clickKinds = (): string[] => readJournal().filter((record) => record.tool === "seat.click").map((record) => record.kind);

  test("the node's centre in seat coordinates goes to the virtual pointer as one journaled click", async () => {
    const double = fake();
    const ran = await click(double.io, "--ax", REF, "--json");
    expect([ran.code, ran.json]).toEqual([EXIT.OK, [{ ok: true, con_id: 7, units: 3 }]]);
    expect(double.helperRequests).toEqual([{ op: "extents", snapshot: SNAPSHOT, ref: "r.0.0", pid: APP, toolkits: ["gtk4"] }]);
    expect(pointer.requests).toEqual([
      { cmd: "move", ...AT },
      { cmd: "button", button: "left", state: "pressed" },
      { cmd: "button", button: "left", state: "released" },
    ]);
    expect(clickKinds()).toEqual(Array(3).fill(["action.dispatching", "action.applied"]).flat());
    expect(listLocks().filter((lock) => lock.live)).toEqual([]);
  });

  test("--button and --double apply to an --ax click", async () => {
    expect((await click(fake().io, "--ax", REF, "--button", "right", "--double", "--json")).code).toBe(EXIT.OK);
    const press = { cmd: "button", button: "right", state: "pressed" };
    const release = { cmd: "button", button: "right", state: "released" };
    expect(pointer.requests).toEqual([{ cmd: "move", ...AT }, press, release, press, release]);
  });

  test.each<[string, string[]]>([
    ["--ax with --con", ["--ax", REF, "--con", "7"]],
    ["--ax with coordinates", ["--ax", REF, "100", "200"]],
    ["--ax with --json in its value position", ["--ax", "--json"]],
    ["a reference without a snapshot", ["--ax", "r.0.0"]],
    ["a reference without a ref", ["--ax", `${SNAPSHOT}:`]],
  ])("%s exits 2 with one JSON object and nothing run", async (_name, args) => {
    const double = fake();
    const ran = await click(double.io, ...args, "--json");
    expect([ran.code, ran.json]).toEqual([EXIT.USAGE, [USAGE_JSON]]);
    expect([host.calls, double.swayCalls, double.helperRequests, pointer.requests]).toEqual([[], [], [], []]);
  });

  test("a set stop latch exits 6 before the accessibility helper is asked", async () => {
    writeFileSync(join(runtime, "ctl"), "3 1\n");
    const double = fake();
    const ran = await click(double.io, "--ax", REF, "--json");
    expect([ran.code, ran.json[0]?.["error"]]).toEqual([EXIT.STOPPED, "stopped"]);
    expect([double.swayCalls, double.helperRequests, pointer.requests, clickKinds()]).toEqual([[], [], [], []]);
  });

  test("a denied class exits 4 with an audit refuse record and no input", async () => {
    const double = fake();
    const ran = await click(double.io, "--ax", `s${DENIED}-0a:r.0`, "--json");
    expect([ran.code, ran.json[0]?.["error"]]).toEqual([EXIT.REFUSED, "policy_denied"]);
    expect([double.helperRequests, pointer.requests]).toEqual([[], []]);
    expect(tailAuditLog(1)[0]).toMatchObject({ tool: "seat.click", class: "org.tandem.pinentryfixture", decision: "refuse", target_kind: "seat" });
  });

  test("a toolkit without extents_ok exits 7 and nothing is sent", async () => {
    writeAxJson({ gtk4: { ...GTK4_PROVED.gtk4, extents_ok: false } });
    const double = fake();
    const ran = await click(double.io, "--ax", REF, "--json");
    expect([ran.code, ran.json[0]?.["error"]]).toEqual([EXIT.UNSUPPORTED, "unsupported"]);
    expect(double.helperRequests[0]?.["toolkits"]).toEqual([]);
    expect([pointer.requests, clickKinds()]).toEqual([[], []]);
  });

  test("a stale reference exits 5 and nothing is sent", async () => {
    const double = fake(() => ({ code: EXIT.STALE_TARGET, reply: { ok: false, error: "stale_ref", message: "old" } }));
    const ran = await click(double.io, "--ax", REF, "--json");
    expect([ran.code, ran.json[0]?.["error"]]).toEqual([EXIT.STALE_TARGET, "stale_ref"]);
    expect([pointer.requests, clickKinds()]).toEqual([[], []]);
  });
});

describe("real process runner", () => {
  test("a child sees this process's environment as it is now", async () => {
    process.env["TANDEM_AX_TEST_PROBE"] = "set-in-process";
    const env = helperEnv({ display: DISPLAY, sock: join(runtime, "seat", "sway.sock") });
    const ran = await realIo.run(["sh", "-c", 'printf "%s|%s" "$TANDEM_AX_TEST_PROBE" "$TANDEM_AX_STATE_DIR"'], env);
    expect([ran.code, ran.stdout]).toEqual([0, `set-in-process|${join(runtime, "ax")}`]);
  });

  test("bin/tandem ax exits 7 when the seat is down", async () => {
    rmSync(join(runtime, "seat"), { recursive: true });
    const proc = Bun.spawn([join(repoRoot, "bin", "tandem"), "ax", "tree", "--pid", "4242", "--json"], {
      env: { ...process.env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    expect([code, JSON.parse(stdout)["error"]]).toEqual([EXIT.UNSUPPORTED, "seat_down"]);
  });
});
