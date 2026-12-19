// allow: SIZE_OK — the plan names this one file for the seat lifecycle, the drawer rule and the seat command
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runSeat } from "../src/commands/seat.ts";
import { seatConfigPath } from "../src/core/config.ts";
import { DrawerError } from "../src/core/drawer.ts";
import { EXIT } from "../src/core/exit.ts";
import { BusyError, acquireLock, listLocks } from "../src/core/lock.ts";
import { readOwned } from "../src/core/ownership.ts";
import { runtimeDir } from "../src/core/paths.ts";
import { readState, startTicks } from "../src/core/state.ts";
import { SeatError } from "../src/seat/error.ts";
import { seatDown, seatUp } from "../src/seat/lifecycle.ts";
import { seatPaths, seatStatus } from "../src/seat/status.ts";
import { FakeHypr, fixtureClients } from "./support/fake-hypr.ts";
import type { FakeAction } from "./support/fake-hypr.ts";
import { FakeSeat, HELPER_PID, HOST_KEYBOARD, HOST_POINTER, HOST_STABLE_ID, VIRTUAL_POINTER, seatsReply } from "./support/fake-seat.ts";
import { rejection } from "./support/rejection.ts";

// Nothing in this file starts sway, swaymsg, systemctl, systemd-run,
// inotifywait or python3. In-process tests drive the lifecycle through
// FakeSeat; a test that starts a child process gives it an explicit
// environment whose PATH begins with a directory of doubles.

const repoRoot = join(import.meta.dir, "..");
const BIN = join(repoRoot, "bin", "tandem");
const SHIMS = join(import.meta.dir, "shims", "bin");
const SEAT_DOUBLES = join(import.meta.dir, "fixtures", "seat", "bin");
const HELPER = join(repoRoot, "helpers", "seat_input.py");
const SPIKE = "special:tandem-spike";
const DRAWER = "special:scratchpad";
const SCOPE = "tandem-seat.scope";
const IS_ACTIVE = ["systemctl", "--user", "is-active", SCOPE];
/** Environment that would change what the code under test resolves. */
const AMBIENT = ["TANDEM_SEAT_CONFIG", "TANDEM_SEAT_JSON", "TANDEM_SEAT_BACKEND", "TANDEM_DRAWER_WORKSPACE", "TANDEM_DRAWER_SEED"] as const;

interface ShimCall {
  readonly cmd: string;
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | null>>;
  readonly matched: boolean;
}

const savedEnv = new Map<string, string | undefined>();

function setEnv(name: string, value: string | undefined): void {
  if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function restoreEnv(): void {
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  savedEnv.clear();
}

/** The shipped seat configuration with its two seat declarations swapped. */
function swappedSeatConfig(dir: string): string {
  const shipped = readFileSync(join(repoRoot, "seat", "sway.config"), "utf8");
  const swapped = shipped
    .replace("seat owner fallback false", "seat @first fallback")
    .replace("seat tandem fallback true", "seat owner fallback false")
    .replace("seat @first fallback", "seat tandem fallback true");
  const path = join(dir, "swapped.config");
  writeFileSync(path, swapped);
  return path;
}

function windowOn(workspace: string): unknown {
  return { ...fixtureClients()[0], workspace: { address: workspace, type: "special", name: workspace } };
}

describe("seat lifecycle", () => {
  let hypr: FakeHypr;
  let seat: FakeSeat;
  let scratch = "";

  beforeEach(async () => {
    hypr = await FakeHypr.start({ clients: [] });
    scratch = join(hypr.runtimeDir, "scratch");
    mkdirSync(scratch);
    for (const name of AMBIENT) setEnv(name, undefined);
    setEnv("TANDEM_CONFIG", join(scratch, "config.toml"));
    setEnv("TANDEM_STATE_DIR", join(scratch, "state"));
    setEnv("WAYLAND_DISPLAY", "host-0");
    seat = new FakeSeat();
    seat.attach(hypr);
  });

  afterEach(async () => {
    restoreEnv();
    await hypr.stop();
  });

  function up(workspace: string = SPIKE): ReturnType<typeof seatUp> {
    return seatUp({ workspace }, seat.system);
  }

  function execs(): FakeAction[] {
    return hypr.dispatches.flatMap((sent) => sent.actions).filter((action) => action.name === "exec_cmd");
  }

  function useDecision(change: Readonly<Record<string, unknown>>): void {
    const measured: unknown = JSON.parse(readFileSync(join(repoRoot, "config", "defaults", "seat.json"), "utf8"));
    const path = join(scratch, "seat.json");
    writeFileSync(path, JSON.stringify({ ...(measured as Record<string, unknown>), ...change }));
    setEnv("TANDEM_SEAT_JSON", path);
  }

  function useSeed(): void {
    setEnv("TANDEM_DRAWER_SEED", JSON.stringify(["~/bin/drawer agent", "--inline"]));
  }

  function pendingBound(ms: number): boolean {
    return seat.timers.pending.some((timer) => timer.ms === ms);
  }

  // Runs a command line of the seat for real, with every program it could
  // reach replaced by a double that records how it was called.
  async function throughDoubles(argv: readonly string[]): Promise<{ readonly pid: number; readonly calls: ShimCall[] }> {
    const log = join(scratch, `calls-${crypto.randomUUID()}.jsonl`);
    const rules = join(scratch, "rules.json");
    writeFileSync(rules, JSON.stringify([{ match: ["systemd-run"] }, { match: ["python3"] }]));
    const proc = Bun.spawn([...argv], {
      env: {
        PATH: `${SEAT_DOUBLES}:${dirname(process.execPath)}:/usr/bin:/bin`,
        // What a child of the seat's sway has in its environment.
        WAYLAND_DISPLAY: "wayland-7",
        TANDEM_SHIM_LOG: log,
        TANDEM_SHIM_SCRIPT: rules,
        TANDEM_SHIM_ENV: "WAYLAND_DISPLAY",
      },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    });
    const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    const calls = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as ShimCall);
    return { pid: proc.pid, calls };
  }

  function expectBroughtDown(): void {
    const paths = seatPaths();
    expect(seat.calls).toContainEqual(["swaymsg", "-s", paths.swaySock, "--", "exit"]);
    expect(seat.calls.at(-1)).toEqual(IS_ACTIVE);
    expect(seat.scope).toBe("inactive");
    expect([paths.display, paths.swaySock, paths.inputSock, paths.swayPid].filter((path) => existsSync(path))).toEqual([]);
    expect(readOwned()).toEqual([]);
    expect(readState().seat.up).toBe(false);
  }

  describe("up", () => {
    test("starts sway in the compositor under the measured window rule and dispatches nothing else", async () => {
      const report = await up();

      expect(execs().map((action) => action.args[1])).toEqual([
        { workspace: `${SPIKE} silent`, float: true, no_initial_focus: true, size: [1280, 800], render_unfocused: true },
      ]);
      const dispatched = hypr.dispatches.flatMap((sent) => sent.actions.map((action) => action.name));
      expect(dispatched.filter((name) => name !== "event")).toEqual(["exec_cmd"]);
      expect(report).toEqual({
        up: true,
        backend: "wayland",
        display: "wayland-7",
        sock: seatPaths().swaySock,
        width: 1264,
        height: 790,
        windows: 2,
        already_up: false,
      });
    });

    test("leaves render_unfocused out of the rule when the measurement does not need it", async () => {
      useDecision({ needs_render_unfocused: false });

      await up();

      expect(execs().map((action) => action.args[1])).toEqual([
        { workspace: `${SPIKE} silent`, float: true, no_initial_focus: true, size: [1280, 800] },
      ]);
    });

    test("records the host window as owned and the seat as up", async () => {
      await up();

      expect(readOwned()).toEqual([
        {
          instance: hypr.instance,
          stable_id: HOST_STABLE_ID,
          fingerprint: { pid: process.pid, start_ticks: startTicks(process.pid) ?? "", initial_class: "wlroots" },
          label: "seat",
        },
      ]);
      expect(readState().seat).toEqual({ up: true, backend: "wayland" });
    });

    test("owns the host window even when it opens after sway wrote its display", async () => {
      seat.hostWindow = "manual";
      const pending = up();
      await hypr.when(() => execs().length === 1 && hypr.requests.includes("j/clients"));
      expect(readOwned()).toEqual([]);

      seat.openHostWindow();

      expect((await pending).up).toBe(true);
      expect(readOwned().map((entry) => entry.stable_id)).toEqual([HOST_STABLE_ID]);
    });

    test("clears away a seat that died, unit and files, before it starts a new one", async () => {
      const paths = seatPaths();
      mkdirSync(paths.dir, { recursive: true });
      writeFileSync(paths.display, "wayland-3\n");
      writeFileSync(paths.swaySock, "");
      seat.scope = "active";

      const report = await up();

      expect(report).toMatchObject({ up: true, already_up: false, display: "wayland-7" });
    });

    test("reports already_up for a seat that is up and starts nothing more", async () => {
      await up();

      const again = await up();

      expect(again).toMatchObject({ up: true, already_up: true, width: 1264 });
      expect(execs()).toHaveLength(1);
      expect(seat.calls.filter((call) => call.at(-1)?.startsWith("exec ") === true)).toHaveLength(1);
    });

    for (const backend of ["wayland", "headless"] as const) {
      test(`the ${backend} launch line, run by a shell, becomes sway in the scope unit with the seat's environment`, async () => {
        setEnv("TANDEM_RUNTIME_DIR", join(hypr.runtimeDir, "run time's"));
        useDecision({ backend });
        await up();
        const paths = seatPaths();
        const launched = backend === "wayland" ? ["sh", "-c", String(execs()[0]?.args[0])] : (seat.calls.find((call) => call[0] === "setsid") ?? []);

        const { pid, calls } = await throughDoubles(launched);

        expect(calls).toEqual([
          {
            cmd: "systemd-run",
            argv: [
              "--user",
              "--scope",
              "--unit=tandem-seat",
              "--collect",
              "--quiet",
              "env",
              `WLR_BACKENDS=${backend}`,
              `SWAYSOCK=${paths.swaySock}`,
              `TANDEM_RUNTIME_DIR=${runtimeDir()}`,
              "GTK_A11Y=atspi",
              "QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1",
              `PATH=${process.env["PATH"] ?? ""}`,
              "sway",
              "-c",
              seatConfigPath(),
            ],
            env: { WAYLAND_DISPLAY: "wayland-7" },
            matched: true,
          },
        ]);
        // The pid the line records is the pid of the process that became systemd-run.
        expect(readFileSync(paths.swayPid, "utf8").trim()).toBe(String(pid));
      });
    }

    test("starts the helper through sway, so in its scope, on the seat's display and off the host's", async () => {
      setEnv("TANDEM_RUNTIME_DIR", join(hypr.runtimeDir, "run time's"));
      await up();
      const paths = seatPaths();
      const command = seat.helperExec() ?? "";

      const { calls } = await throughDoubles(["sh", "-c", command.slice("exec ".length)]);

      expect(seat.calls).toContainEqual(["swaymsg", "-s", paths.swaySock, "-r", "--", command]);
      // sway splits a command on `;` and `,` and rewrites `$$` before any shell sees it.
      expect(command).not.toMatch(/[$;,]/);
      expect(calls).toEqual([
        {
          cmd: "python3",
          argv: ["-I", HELPER, "--display", "wayland-7", "--seat", "tandem", "--socket", paths.inputSock, "--keyboard"],
          env: { WAYLAND_DISPLAY: "host-0" },
          matched: true,
        },
      ]);
    });

    test("starts the helper with no keyboard and no display of its own when neither applies", async () => {
      useDecision({ helper_keyboard: false });
      setEnv("WAYLAND_DISPLAY", undefined);
      await up();

      const { calls } = await throughDoubles(["sh", "-c", (seat.helperExec() ?? "").slice("exec ".length)]);

      expect(calls.map((call) => [call.argv, call.env])).toEqual([
        [["-I", HELPER, "--display", "wayland-7", "--seat", "tandem", "--socket", seatPaths().inputSock], { WAYLAND_DISPLAY: null }],
      ]);
    });

    test("a headless seat has no host window, never asks the compositor, and is seen through stills", async () => {
      useDecision({ backend: "headless" });

      const report = await seatUp({}, seat.system);

      const status = { up: true, backend: "headless", display: "wayland-7", sock: seatPaths().swaySock, width: 1264, height: 790, windows: 2, viewer: "stills" } as const;
      expect(report).toEqual({ ...status, already_up: false });
      expect(await seatStatus(seat.system)).toEqual(status);
      expect(hypr.requests).toEqual([]);
      expect(readOwned()).toEqual([]);
    });

    test("holds the seat lock while it starts and releases it afterwards", async () => {
      let during: unknown;
      hypr.onDispatch(() => {
        during ??= listLocks().find((lock) => lock.key === "seat");
      });

      await up();

      expect(during).toMatchObject({ holder: { pid: process.pid, owner: "seat up" }, live: true });
      expect(listLocks().map((lock) => lock.key)).not.toContain("seat");
    });

    test("up and down report busy while another driver holds the seat lock", async () => {
      const held = acquireLock("seat", "another driver");
      try {
        for (const drive of [() => up(), () => seatDown(seat.system)]) {
          const failure = await rejection(drive());
          expect(failure).toBeInstanceOf(BusyError);
          expect(failure).toMatchObject({ exitCode: EXIT.BUSY });
        }
      } finally {
        held.release();
      }
      expect(seat.calls).toEqual([]);
      expect(execs()).toEqual([]);
    });
  });

  describe("the drawer rule", () => {
    test("an explicit workspace other than the drawer is used without seeding", async () => {
      useSeed();

      await up(SPIKE);

      expect(execs().map((action) => action.args[1])).toMatchObject([{ workspace: `${SPIKE} silent` }]);
    });

    test("an empty drawer with no seed is refused with drawer_not_seeded before anything runs", async () => {
      const failure = await rejection(seatUp({}, seat.system));

      expect(failure).toBeInstanceOf(DrawerError);
      expect(failure).toMatchObject({ code: "drawer_not_seeded", exitCode: EXIT.UNSUPPORTED });
      expect(seat.calls).toEqual([]);
      expect(execs()).toEqual([]);
    });

    test("an empty drawer is seeded on the drawer, silently, and the seat waits for the seed's window", async () => {
      useSeed();
      const pending = seatUp({}, seat.system);
      // The first 15 s bound of a run that seeds is the wait for the seed's
      // window; in a run that did not wait it would be the seat's own start.
      await seat.timers.when(() => pendingBound(15_000));
      expect(execs().map((action) => action.args)).toEqual([[`'${homedir()}/bin/drawer agent' --inline`, { workspace: `${DRAWER} silent` }]]);
      expect(seat.calls).toEqual([]);

      const agent = windowOn(DRAWER);
      seat.clients = [agent];
      hypr.setClients([agent]);
      hypr.emit(`openwindow>>aaabb0bf1340,${DRAWER},agent,agent`);

      expect((await pending).up).toBe(true);
      expect(execs().map((action) => action.args[1])).toMatchObject([{}, { workspace: `${DRAWER} silent`, float: true }]);
    });

    test("a drawer that already holds a window is not seeded", async () => {
      useSeed();
      const agent = windowOn(DRAWER);
      seat.clients = [agent];
      hypr.setClients([agent]);

      await seatUp({}, seat.system);

      expect(execs().map((action) => action.args[1])).toMatchObject([{ workspace: `${DRAWER} silent`, float: true }]);
    });
  });

  describe("the seat configuration", () => {
    const CHANGED = [
      { what: "a missing file", path: (): string => "/nonexistent", code: "seat_config_unreadable" },
      { what: "swapped seat declarations", path: (): string => swappedSeatConfig(scratch), code: "seat_config_changed" },
    ] as const;

    for (const row of CHANGED) {
      test(`${row.what} is refused with ${row.code} and nothing is started`, async () => {
        setEnv("TANDEM_SEAT_CONFIG", row.path());

        const failure = await rejection(up());

        expect(failure).toBeInstanceOf(SeatError);
        expect(failure).toMatchObject({ code: row.code, exitCode: EXIT.FAILURE });
        expect(seat.calls).toEqual([]);
        expect(execs()).toEqual([]);
      });
    }
  });

  describe("isolation", () => {
    const REACHED = [
      { seat: "the keyboard seat", decision: { keyboard_seat: "typing" }, seats: seatsReply([], { typing: [HOST_KEYBOARD] }) },
      { seat: "the pointer seat", decision: {}, seats: seatsReply([HOST_POINTER]) },
      { seat: "a driven seat, by a device no list names", decision: {}, seats: seatsReply([{ identifier: "1133:49291:usb-mouse", type: "pointer" }]) },
    ] as const;

    for (const row of REACHED) {
      test(`a host-backed device on ${row.seat} fails with seat_not_isolated and the seat is brought down`, async () => {
        useDecision(row.decision);
        seat.seats = row.seats;

        const failure = await rejection(up());

        expect(failure).toBeInstanceOf(SeatError);
        expect(failure).toMatchObject({ code: "seat_not_isolated", exitCode: EXIT.FAILURE });
        expect(seat.helperExec()).toBeUndefined();
        expectBroughtDown();
      });
    }

    test("a host-backed device that reaches the seat while the helper attaches fails the same way", async () => {
      seat.seatsWithHelper = seatsReply([VIRTUAL_POINTER, HOST_KEYBOARD]);

      const failure = await rejection(up());

      expect(failure).toMatchObject({ code: "seat_not_isolated", exitCode: EXIT.FAILURE });
      expectBroughtDown();
    });
  });

  describe("readiness", () => {
    test("up is not reported until get_seats shows the helper's pointer on the seat", async () => {
      seat.helper = "manual";
      const pending = up();
      await seat.timers.when(() => seat.helperExec() !== undefined && pendingBound(15_000));
      expect(readState().seat.up).toBe(false);

      seat.helperStarts();

      expect((await pending).up).toBe(true);
      expect(readState().seat.up).toBe(true);
    });

    test("a helper that serves without a pointer on the seat fails with seat_helper_not_attached", async () => {
      seat.helper = "serves_without_devices";

      const failure = await rejection(up());

      expect(failure).toMatchObject({ code: "seat_helper_not_attached", exitCode: EXIT.FAILURE });
      expectBroughtDown();
    });

    test("a helper that never starts times out after its bound and the seat is brought down", async () => {
      seat.helper = "never_starts";
      const failure = rejection(up());
      await seat.timers.when(() => seat.helperExec() !== undefined && pendingBound(15_000));

      seat.timers.fireOnly(15_000);

      expect(await failure).toMatchObject({ code: "seat_helper_timeout", exitCode: EXIT.TIMEOUT });
      expectBroughtDown();
    });

    test("a sway that writes no display times out after 15 s and the seat is brought down", async () => {
      seat.display = null;
      const failure = rejection(up());
      await seat.timers.when(() => execs().length === 1 && pendingBound(15_000));

      seat.timers.fireOnly(15_000);

      expect(await failure).toMatchObject({ code: "seat_start_timeout", exitCode: EXIT.TIMEOUT });
      expectBroughtDown();
    });

    test("a sway that records the display Tandem itself runs on is refused and brought down", async () => {
      seat.display = "host-0";

      const failure = await rejection(up());

      expect(failure).toMatchObject({ code: "seat_start_failed", exitCode: EXIT.FAILURE });
      expect(seat.helperExec()).toBeUndefined();
      expectBroughtDown();
    });

    test("a host window that opens on another workspace fails and the seat is brought down", async () => {
      seat.hostWorkspace = "1";

      const failure = await rejection(up());

      expect(failure).toMatchObject({ code: "seat_window_misplaced", exitCode: EXIT.FAILURE });
      expectBroughtDown();
    });
  });

  describe("down", () => {
    test("stops the helper, then sway, then the scope, and confirms the scope inactive", async () => {
      await up();
      const paths = seatPaths();
      const mark = seat.calls.length;

      await seatDown(seat.system);

      const during = seat.calls.slice(mark).map((call) => call.join(" "));
      // Only the helper is signalled, though sway is in the same control group.
      expect(during.filter((call) => call.startsWith("signal "))).toEqual([`signal ${HELPER_PID} SIGTERM`]);
      const order = [`signal ${HELPER_PID} SIGTERM`, `swaymsg -s ${paths.swaySock} -- exit`, `systemctl --user stop ${SCOPE}`, IS_ACTIVE.join(" ")].map((call) =>
        during.indexOf(call),
      );
      expect(order).not.toContain(-1);
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expectBroughtDown();
      expect(await seatStatus(seat.system)).toEqual({ up: false });
    });

    test("goes on to stop sway and the scope when the helper ignores its signal for the bound", async () => {
      await up();
      seat.helperHeedsSigterm = false;
      const down = seatDown(seat.system);
      await seat.timers.when(() => seat.calls.some((call) => call[0] === "signal") && pendingBound(5_000));

      seat.timers.fireOnly(5_000);

      await down;
      expect(seat.scope).toBe("inactive");
    });

    test("is safe when the seat is already down: nothing is signalled and sway is not asked", async () => {
      await seatDown(seat.system);

      const programs = seat.calls.map((call) => call[0]);
      expect(programs).not.toContain("signal");
      expect(programs).not.toContain("swaymsg");
      expect(seat.calls.at(-1)).toEqual(IS_ACTIVE);
    });

    test("fails with seat_still_active when the scope survives its stop", async () => {
      await up();
      seat.stopLeaves = "active";

      const failure = await rejection(seatDown(seat.system));

      expect(failure).toMatchObject({ code: "seat_still_active", exitCode: EXIT.FAILURE });
    });
  });

  describe("status", () => {
    test("with no display recorded the seat is down and nothing is asked", async () => {
      expect(await seatStatus(seat.system)).toEqual({ up: false });
      expect(seat.calls).toEqual([]);
    });

    const GONE = [
      { what: "its scope is not active", lose: (lost: FakeSeat): void => void (lost.scope = "inactive") },
      { what: "its sway no longer answers", lose: (lost: FakeSeat): void => void (lost.swayAnswers = false) },
      { what: "its pointer is gone from the seat", lose: (lost: FakeSeat): void => void (lost.seats = seatsReply([])) },
    ] as const;

    for (const row of GONE) {
      test(`a seat that recorded its display is down once ${row.what}`, async () => {
        await up();
        row.lose(seat);

        expect(await seatStatus(seat.system)).toEqual({ up: false });
      });
    }
  });

  describe("the seat command", () => {
    async function command(argv: readonly string[]): Promise<{ readonly code: number; readonly out: string[]; readonly err: string[] }> {
      const out: string[] = [];
      const err: string[] = [];
      const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => void out.push(args.join(" ")));
      const error = spyOn(console, "error").mockImplementation((...args: unknown[]) => void err.push(args.join(" ")));
      try {
        return { code: await runSeat(argv, seat.system), out, err };
      } finally {
        log.mockRestore();
        error.mockRestore();
      }
    }

    const UP = { up: true, backend: "wayland", display: "wayland-7", width: 1264, height: 790, windows: 2 };

    test("up prints the seat as JSON, and already_up for a seat that is up", async () => {
      const first = await command(["up", "--workspace", SPIKE, "--json"]);
      const second = await command(["up", "--workspace", SPIKE, "--json"]);
      const plain = await command(["up", "--workspace", SPIKE]);

      const sock = seatPaths().swaySock;
      expect([first.code, second.code, plain.code]).toEqual([EXIT.OK, EXIT.OK, EXIT.OK]);
      expect(first.out.map((line) => JSON.parse(line) as unknown)).toEqual([{ ok: true, already_up: false, ...UP, sock }]);
      expect(second.out.map((line) => JSON.parse(line) as unknown)).toEqual([{ ok: true, already_up: true, ...UP, sock }]);
      expect(plain.out).toEqual(["already_up"]);
    });

    test("status --json prints up, backend, display, sock, width, height and windows; down ends it", async () => {
      await up();

      const status = await command(["status", "--json"]);
      const down = await command(["down", "--json"]);
      const after = await command(["status", "--json"]);

      expect(status.out.map((line) => JSON.parse(line) as unknown)).toEqual([{ ...UP, sock: seatPaths().swaySock }]);
      expect(down.out.map((line) => JSON.parse(line) as unknown)).toEqual([{ ok: true, up: false }]);
      expect(after.out).toEqual(['{"up":false}']);
      expect([status.code, down.code, after.code]).toEqual([EXIT.OK, EXIT.OK, EXIT.OK]);
    });

    const FAILURES = [
      { error: "drawer_not_seeded", code: EXIT.UNSUPPORTED, argv: ["up", "--json"], given: (): void => undefined },
      { error: "seat_not_isolated", code: EXIT.FAILURE, argv: ["up", "--workspace", SPIKE, "--json"], given: (): void => void (seat.seats = seatsReply([HOST_POINTER])) },
      { error: "seat_config_changed", code: EXIT.FAILURE, argv: ["up", "--workspace", SPIKE, "--json"], given: (): void => setEnv("TANDEM_SEAT_CONFIG", swappedSeatConfig(scratch)) },
    ] as const;

    for (const row of FAILURES) {
      test(`${row.error} exits ${row.code} and names itself on both streams`, async () => {
        row.given();

        const ran = await command(row.argv);

        expect(ran.code).toBe(row.code);
        expect(ran.out.map((line) => JSON.parse(line) as unknown)).toMatchObject([{ ok: false, error: row.error, code: row.code }]);
        expect(ran.err.map((line) => line.split(":")[0])).toEqual([row.error]);
      });
    }

    test("a held seat lock exits 8", async () => {
      const held = acquireLock("seat", "another driver");
      try {
        expect((await command(["down"])).code).toBe(EXIT.BUSY);
      } finally {
        held.release();
      }
    });

    const MISUSED = [[], ["bogus"], ["up", "--workspace"], ["down", "--workspace", "x"], ["status", "extra"], ["up", "--workspace", "a b"]] as const;

    for (const argv of MISUSED) {
      test(`\`seat ${argv.join(" ")}\` exits 2 and starts nothing`, async () => {
        const ran = await command(argv);

        expect(ran.code).toBe(EXIT.USAGE);
        expect(seat.calls).toEqual([]);
        expect(execs()).toEqual([]);
      });
    }
  });
});

describe("tandem seat, as a program", () => {
  let base = "";

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "tandem-seat-cli-"));
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  const runtime = (): string => join(base, "runtime");
  const shimLog = (): string => join(base, "calls.jsonl");

  // An environment of its own: the doubles first on PATH, Tandem's
  // directories in scratch space, and no compositor to find.
  function sandbox(extra: Readonly<Record<string, string>>): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined || key.startsWith("TANDEM_") || key === "HYPRLAND_INSTANCE_SIGNATURE") continue;
      env[key] = value;
    }
    return {
      ...env,
      PATH: `${SHIMS}:${env["PATH"] ?? ""}`,
      XDG_RUNTIME_DIR: join(base, "xdg"),
      WAYLAND_DISPLAY: "host-0",
      TANDEM_RUNTIME_DIR: runtime(),
      TANDEM_STATE_DIR: join(base, "state"),
      TANDEM_CONFIG: join(base, "config.toml"),
      TANDEM_SHIM_LOG: shimLog(),
      ...extra,
    };
  }

  async function tandem(args: readonly string[], extra: Readonly<Record<string, string>> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
    const proc = Bun.spawn([BIN, ...args], { cwd: repoRoot, env: sandbox(extra), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, stdout, stderr };
  }

  test("seat status --json while down prints {\"up\":false}, exits 0 and runs nothing", async () => {
    const ran = await tandem(["seat", "status", "--json"]);

    expect(ran).toMatchObject({ code: EXIT.OK, stdout: '{"up":false}\n' });
    expect(existsSync(shimLog())).toBe(false);
  });

  const REFUSED = [
    { what: "TANDEM_SEAT_CONFIG=/nonexistent", config: (): string => "/nonexistent", token: "seat_config_unreadable" },
    { what: "a config with the seat declarations swapped", config: (): string => swappedSeatConfig(base), token: "seat_config_changed" },
  ] as const;

  for (const row of REFUSED) {
    test(`seat up with ${row.what} prints ${row.token}, exits 1 and runs no sway, swaymsg or systemctl`, async () => {
      const ran = await tandem(["seat", "up", "--workspace", SPIKE], { TANDEM_SEAT_CONFIG: row.config() });

      expect(ran.code).toBe(EXIT.FAILURE);
      expect(ran.stderr.split(":")[0]).toBe(row.token);
      expect(ran.stdout).toBe("");
      expect(existsSync(shimLog())).toBe(false);
    });
  }

  test("seat status --json reads an up seat from systemctl and swaymsg on the seat's socket", async () => {
    const sock = join(runtime(), "seat", "sway.sock");
    mkdirSync(join(runtime(), "seat"), { recursive: true });
    writeFileSync(join(runtime(), "seat", "display"), "wayland-7\n");
    const ask = (query: string): string[] => ["swaymsg", "-s", sock, "-r", "-t", query];
    const rules = [
      { match: IS_ACTIVE, stdout: "active\n" },
      { match: ask("get_outputs"), stdout: JSON.stringify([{ name: "WL-1", active: true, current_mode: { width: 1264, height: 790 } }]) },
      { match: ask("get_seats"), stdout: JSON.stringify(seatsReply([VIRTUAL_POINTER])) },
      { match: ask("get_tree"), stdout: JSON.stringify({ nodes: [{ pid: 501 }], floating_nodes: [] }) },
    ];
    writeFileSync(join(base, "rules.json"), JSON.stringify(rules));

    const ran = await tandem(["seat", "status", "--json"], { TANDEM_SHIM_SCRIPT: join(base, "rules.json") });

    expect(ran.code).toBe(EXIT.OK);
    expect(JSON.parse(ran.stdout) as unknown).toEqual({ up: true, backend: "wayland", display: "wayland-7", sock, width: 1264, height: 790, windows: 1 });
  });
});
