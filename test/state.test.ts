import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LAST_MAX,
  StateError,
  defaultState,
  holderName,
  lockDir,
  readState,
  startTicks,
  stateFile,
  update,
  updateState,
  validateState,
} from "../src/core/state.ts";

const stateModule = join(import.meta.dir, "..", "src", "core", "state.ts");

let runtime = "";
let savedRuntimeDir: string | undefined;

beforeEach(() => {
  savedRuntimeDir = process.env["TANDEM_RUNTIME_DIR"];
  runtime = join(mkdtempSync(join(tmpdir(), "tandem-state-")), "runtime");
  process.env["TANDEM_RUNTIME_DIR"] = runtime;
});

afterEach(() => {
  if (savedRuntimeDir === undefined) delete process.env["TANDEM_RUNTIME_DIR"];
  else process.env["TANDEM_RUNTIME_DIR"] = savedRuntimeDir;
  rmSync(join(runtime, ".."), { recursive: true, force: true });
});

function entry(tool: string): { t: string; tool: string; outcome: string } {
  return { t: "2026-12-18T00:00:00.000Z", tool, outcome: "applied" };
}

describe("update", () => {
  test("20 concurrent processes each adding one entry lose none", async () => {
    const tokens = Array.from({ length: 20 }, (_, index) => `w${index}`);
    const code = `
      import { updateState } from ${JSON.stringify(stateModule)};
      const token = process.env.WRITER_TOKEN;
      await updateState((state) => ({
        ...state,
        caption: { ...state.caption, text: state.caption.text === "" ? token : state.caption.text + "," + token },
        last: [...state.last, { t: new Date().toISOString(), tool: token, outcome: "applied" }],
      }));`;
    const children = tokens.map((token) =>
      Bun.spawn(["bun", "-e", code], {
        env: { ...process.env, TANDEM_RUNTIME_DIR: runtime, WRITER_TOKEN: token },
        stderr: "pipe",
      }),
    );
    const exits = await Promise.all(children.map((child) => child.exited));
    expect(exits).toEqual(tokens.map(() => 0));

    const state = readState();
    const written = state.caption.text.split(",");
    expect([...written].sort()).toEqual([...tokens].sort());
    expect(state.last.length).toBe(LAST_MAX);
    expect(state.last.map((item) => item.tool)).toEqual(written.slice(-LAST_MAX));
    expect(validateState(state).ok).toBe(true);
    expect(readdirSync(runtime)).toEqual(["state.json"]);
  });

  test("last keeps the five most recent entries and the files are private", async () => {
    for (const tool of ["a", "b", "c", "d", "e", "f", "g"]) {
      await update((state) => ({ ...state, last: [...state.last, entry(tool)] }));
    }
    expect(readState().last.map((item) => item.tool)).toEqual(["c", "d", "e", "f", "g"]);
    expect(statSync(runtime).mode & 0o777).toBe(0o700);
    expect(statSync(stateFile()).mode & 0o777).toBe(0o600);
  });

  test("a mutex directory left by a dead pid is taken over", async () => {
    const child = Bun.spawn(["true"]);
    await child.exited;
    expect(startTicks(child.pid)).toBeNull();
    mkdirSync(lockDir(), { recursive: true });
    writeFileSync(join(lockDir(), holderName(child.pid, "12345")), "");
    mkdirSync(`${lockDir()}.${holderName(child.pid, "12345")}`);

    const state = await updateState((current) => ({ ...current, phase: "busy" }));
    expect(state.phase).toBe("busy");
    expect(readState().phase).toBe("busy");
    expect(readdirSync(runtime)).toEqual(["state.json"]);
  });

  test("a live pid whose start time differs from the recorded one counts as dead", async () => {
    mkdirSync(lockDir(), { recursive: true });
    writeFileSync(join(lockDir(), holderName(process.pid, "1")), "");
    const state = await updateState((current) => ({ ...current, phase: "routing" }));
    expect(state.phase).toBe("routing");
    expect(existsSync(lockDir())).toBe(false);
  });

  test("an empty mutex directory and a stray file inside one do not block", async () => {
    mkdirSync(lockDir(), { recursive: true });
    await updateState((current) => ({ ...current, phase: "listening" }));
    mkdirSync(lockDir(), { recursive: true });
    writeFileSync(join(lockDir(), "pid"), "not a holder name");
    await updateState((current) => ({ ...current, phase: "transcribing" }));
    expect(readState().phase).toBe("transcribing");
  });

  test("a mutex held by a live process is not taken over", async () => {
    mkdirSync(lockDir(), { recursive: true });
    const held = join(lockDir(), holderName(process.pid, startTicks(process.pid) ?? ""));
    writeFileSync(held, "");

    const pending = updateState((current) => ({ ...current, phase: "busy" }));
    expect(existsSync(held)).toBe(true);
    expect(existsSync(stateFile())).toBe(false);

    rmSync(held);
    expect((await pending).phase).toBe("busy");
  });

  test("an invalid result is refused, the old state stays and the mutex is released", async () => {
    await updateState((current) => ({ ...current, phase: "listening" }));
    const invalid = { ...defaultState(), stopped: true };
    let thrown: unknown;
    try {
      await updateState(() => invalid);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(StateError);
    expect((thrown as StateError).code).toBe("invalid");
    expect(readState().phase).toBe("listening");
    expect(readdirSync(runtime)).toEqual(["state.json"]);
  });

  test("a state file that is not valid is reported, not replaced by defaults", () => {
    mkdirSync(runtime, { recursive: true });
    writeFileSync(stateFile(), '{"v":1,"phase":"idle"');
    expect(() => readState()).toThrow(StateError);
  });
});

describe("schema", () => {
  test("the default state and a full state validate", () => {
    expect(readState()).toEqual(defaultState());
    expect(validateState(defaultState()).ok).toBe(true);
    const full = {
      ...defaultState(),
      phase: "awaiting_approval",
      pending_approval: {
        id: "ap-1",
        summary: "close window",
        payload_text: "close",
        payload_sha256: "0".repeat(64),
        epoch: 3,
        expires_at: "2026-12-18T00:01:00.000Z",
      },
      last: Array.from({ length: LAST_MAX }, (_, index) => entry(`t${index}`)),
      seat: { up: true, backend: "sway" },
    };
    expect(validateState(full).ok).toBe(true);
  });

  test("invalid states are rejected", () => {
    const base = defaultState();
    const { seat: _seat, ...withoutSeat } = base;
    const invalid: readonly unknown[] = [
      { ...base, phase: "stopped" },
      withoutSeat,
      { ...base, last: Array.from({ length: LAST_MAX + 1 }, (_, index) => entry(`t${index}`)) },
      { ...base, stopped: false },
      { ...base, v: 2 },
      { ...base, caption: { text: "x", ts: "t" } },
      { ...base, caption: { ...base.caption, done: "yes" } },
      { ...base, pending_approval: { id: "ap-1" } },
      { ...base, pending_approval: { ...{ id: "a", summary: "s", payload_text: "p", payload_sha256: "h", expires_at: "e" }, epoch: 1.5 } },
      { ...base, last: [{ t: "t", tool: "x" }] },
      { ...base, seat: { up: true, backend: "sway", stopped: true } },
      null,
      [],
    ];
    for (const value of invalid) expect(validateState(value).ok).toBe(false);
  });
});
