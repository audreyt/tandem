// allow: SIZE_OK — the plan names this one file for escaping, in-compositor execution and the target-assertion invariant
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decisionFilePath } from "../src/core/config.ts";
import { EXIT } from "../src/core/exit.ts";
import { mintRef, observeWorld } from "../src/core/target.ts";
import type { WindowRef } from "../src/core/target.ts";
import { buildExpression, escapeLuaString, luaInteger, runInCompositor, targetAssertLua, targetlessExpression } from "../src/hypr/dispatch.ts";
import type { dispatch } from "../src/hypr/ipc.ts";
import { FakeHypr, fixtureClients } from "./support/fake-hypr.ts";
import { rejection } from "./support/rejection.ts";

const SRC = join(import.meta.dir, "..", "src");
const ADDRESS = '"address:0xaaabb0bf1340"';

let fake: FakeHypr;
let ref: WindowRef;
let savedDecision: string | undefined;

// Window 18000026 belongs to this process, so its fingerprint is real.
beforeEach(async () => {
  savedDecision = process.env["TANDEM_HYPR_JSON"];
  const [clientA, clientB] = fixtureClients();
  fake = await FakeHypr.start({ clients: [{ ...clientA, pid: process.pid }, clientB] });
  const world = await observeWorld();
  const window = world.windows.find((candidate) => candidate.stable_id === "18000026");
  const minted = window === undefined ? null : mintRef(window, world);
  if (minted === null) throw new Error("the fake lists window 18000026 for this live process");
  ref = minted;
});

afterEach(async () => {
  if (savedDecision === undefined) delete process.env["TANDEM_HYPR_JSON"];
  else process.env["TANDEM_HYPR_JSON"] = savedDecision;
  await fake.stop();
});

function resultFiles(): string[] {
  return readdirSync(join(fake.runtimeDir, "tandem", "dispatch"));
}

function actionNames(): string[] {
  return fake.dispatches.flatMap((sent) => sent.actions.map((action) => action.name));
}

function useDecision(change: Readonly<Record<string, unknown>>): void {
  const path = join(fake.runtimeDir, "hypr-decision.json");
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(decisionFilePath("hypr"), "utf8")), ...change }));
  process.env["TANDEM_HYPR_JSON"] = path;
}

// What a real Lua interpreter reads the literal as, byte for byte.
async function luaReads(literal: string): Promise<Buffer> {
  const lua = Bun.spawn(["lua", "-"], { stdin: Buffer.from(`io.stdout:write(${literal})`), stdout: "pipe", stderr: "inherit" });
  const [bytes, status] = await Promise.all([new Response(lua.stdout).arrayBuffer(), lua.exited]);
  expect(status).toBe(0);
  return Buffer.from(bytes);
}

// Compile-time proof, checked by `tsc --noEmit`: the socket's dispatch does
// not take plain text. If its parameter ever widens to `string`, the type of
// this constant becomes `true` and `false` no longer fits it.
type Accepts<Parameter, Value> = [Value] extends [Parameter] ? true : false;
export const dispatchAcceptsPlainText: Accepts<Parameters<typeof dispatch>[0], string> = false;

describe("escapeLuaString", () => {
  const SAMPLES = [
    "",
    "plain title",
    'say "hi"',
    "back\\slash",
    "trailing backslash\\",
    "line\nbreak",
    "carriage\rreturn",
    "nul\0byte",
    "nul\x001 before a digit",
    "tab\tbell\x07 escape\x1b del\x7f",
    "literal \\n is not a newline",
    "臺灣華語視窗標題",
    "混合 mixed 🪟 title — ok",
    '" .. os.exit(3) .. "',
    "]] .. os.exit(3) .. [[",
    '\\" .. os.exit(3) --',
    "\\\\\"\n\r\0\\",
  ];

  test("every sample reads back in Lua as the bytes that went in", async () => {
    for (const sample of SAMPLES) {
      const literal = escapeLuaString(sample);
      expect(literal).toMatch(/^"[\x20-\x7e]*"$/);
      expect(await luaReads(literal)).toEqual(Buffer.from(sample, "utf8"));
    }
  });

  test("two literals side by side stay two values", async () => {
    const joined = `${escapeLuaString('a"')} .. "|" .. ${escapeLuaString("\\")}`;
    expect((await luaReads(joined)).toString("utf8")).toBe('a"|\\');
  });

  test("numbers enter Lua only as safe integers", () => {
    expect(luaInteger(1170972)).toBe("1170972");
    expect(luaInteger(-3)).toBe("-3");
    for (const value of [1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 60]) {
      expect(() => luaInteger(value)).toThrow(expect.objectContaining({ code: "invalid_lua" }));
    }
  });
});

describe("runInCompositor", () => {
  test("the value the work returns comes back through the result file", async () => {
    expect(await runInCompositor(`return "a" .. ${escapeLuaString('b"\\\n中')}`, { result: true })).toEqual({
      status: "ok",
      value: 'ab"\\\n中',
    });
    expect(await runInCompositor("return 42", { result: true })).toEqual({ status: "ok", value: 42 });
    expect(await runInCompositor("return 1.5", { result: true })).toEqual({ status: "ok", value: 1.5 });
    expect(await runInCompositor("return #hl.get_windows() == 2", { result: true })).toEqual({ status: "ok", value: true });
    expect(await runInCompositor("local unused = 1", { result: true })).toEqual({ status: "ok", value: null });
    expect(resultFiles()).toEqual([]);
  });

  test("the expression is the work followed by a harmless dispatcher", async () => {
    await runInCompositor("return 1", { result: true });
    expect(fake.dispatches).toHaveLength(1);
    expect(fake.dispatches[0]).toMatchObject({ reply: "ok", actions: [{ name: "exec_cmd", args: ["true"] }] });
  });

  test("a Lua error is an error result even though the compositor replied ok", async () => {
    const result = await runInCompositor('error("tandem-" .. "boom")', { result: true });
    expect(result.status).toBe("error");
    expect(result).toHaveProperty("message", expect.stringContaining("tandem-boom"));
    expect(fake.dispatches[0]?.reply).toBe("ok");
    expect(await runInCompositor("local missing = nil return missing.field", { result: false })).toMatchObject({ status: "error" });
    expect(resultFiles()).toEqual([]);
  });

  test("without result the value is not read; with it, a value that cannot travel is an error", async () => {
    expect(await runInCompositor("return {}", { result: false })).toEqual({ status: "ok", value: null });
    expect(await runInCompositor("return {}", { result: true })).toMatchObject({ status: "error" });
    expect(await runInCompositor("return 1 / 0", { result: true })).toMatchObject({ status: "error" });
  });

  test("an expression the compositor cannot evaluate is rejected: the work did not run", async () => {
    expect(await rejection(runInCompositor("return (", { result: true }))).toMatchObject({
      code: "dispatch_rejected",
      exitCode: EXIT.FAILURE,
    });
    expect(fake.dispatches[0]?.reply).toStartWith("error:");
    expect(resultFiles()).toEqual([]);
  });

  test("an ok reply with no result is an unknown effect", async () => {
    fake.setReply("dispatch", "ok");
    expect(await rejection(runInCompositor("return 1", { result: true }))).toMatchObject({
      code: "unknown_effect",
      exitCode: EXIT.UNKNOWN_EFFECT,
    });
  });

  test("a result file that was opened but never written is an unknown effect", async () => {
    fake.onDispatch((sent) => {
      const path = /io\.open\("([^"]+)"/.exec(sent.expression)?.[1];
      if (path !== undefined) writeFileSync(path, "");
    });
    expect(await rejection(runInCompositor("return 1", { result: true }))).toMatchObject({ code: "unknown_effect" });
    expect(resultFiles()).toEqual([]);
  });

  test("an unreachable compositor is unreachable, not unknown: nothing was sent", async () => {
    const gone = { signature: "gone", dir: join(fake.runtimeDir, "hypr", "gone") };
    expect(await rejection(runInCompositor("return 1", { result: true }, { instance: gone }))).toMatchObject({
      code: "unreachable",
      exitCode: EXIT.UNSUPPORTED,
    });
  });

  test("it is unsupported unless the decision file records expression dispatch and the file channel", async () => {
    const before = fake.requests.length;
    for (const change of [{ expr_dispatch: false }, { result_channel: "none" }, { result_channel: "stdout" }]) {
      useDecision(change);
      expect(await rejection(runInCompositor("return 1", { result: true }))).toMatchObject({
        code: "unsupported",
        exitCode: EXIT.UNSUPPORTED,
      });
    }
    process.env["TANDEM_HYPR_JSON"] = join(fake.runtimeDir, "no-such-decision.json");
    expect(await rejection(runInCompositor("return 1", { result: true }))).toMatchObject({ code: "unsupported" });
    expect(fake.requests).toHaveLength(before);
  });

  test("Lua with a control character is refused before anything is sent", async () => {
    const before = fake.requests.length;
    for (const body of ["return 1\nreturn 2", "return\t1", "return 1\0"]) {
      expect(await rejection(runInCompositor(body, { result: true }))).toMatchObject({ code: "invalid_lua" });
    }
    expect(fake.requests).toHaveLength(before);
  });
});

describe("target assertion", () => {
  test("the snippet is one printable line whatever the reference holds, and takes only an integer pid", () => {
    const hostile: WindowRef = {
      instance: "i",
      stable_id: '1" or true or "',
      fingerprint: { pid: 4242, start_ticks: "9", initial_class: 'x"\n then return end --臺灣華語' },
    };
    expect(targetAssertLua(hostile)).toMatch(/^[\x20-\x7e]+$/);
    expect(() => targetAssertLua({ ...hostile, fingerprint: { ...hostile.fingerprint, pid: 1.5 } })).toThrow(
      expect.objectContaining({ code: "invalid_lua" }),
    );
  });

  test("a matching target runs the work on that window, in one call", async () => {
    const result = await runInCompositor("hl.dispatch(hl.dsp.window.close({ window = target })) return target.class", {
      result: true,
      target: ref,
    });
    expect(result).toEqual({ status: "ok", value: "org.tandem.fixture" });
    expect(fake.dispatches).toHaveLength(1);
    const [sent] = fake.dispatches;
    expect(sent?.actions.map((action) => action.name)).toEqual(["window.close", "exec_cmd"]);
    expect(sent?.actions[0]?.args[0]).toMatchObject({ window: { stable_id: "18000026", pid: process.pid } });
    const assertion = sent?.expression.indexOf(targetAssertLua(ref)) ?? -1;
    expect(assertion).toBeGreaterThan(0);
    expect(sent?.expression.indexOf("hl.dsp.window.close")).toBeGreaterThan(assertion);
  });

  test("a target that no longer matches is stale and the work does not act", async () => {
    const stale: WindowRef[] = [
      { ...ref, fingerprint: { ...ref.fingerprint, pid: ref.fingerprint.pid + 1 } },
      { ...ref, fingerprint: { ...ref.fingerprint, initial_class: "org.other.app" } },
      { ...ref, stable_id: "18000099" },
      { ...ref, stable_id: '18000026" or "1" == "1' },
      { ...ref, fingerprint: { ...ref.fingerprint, initial_class: 'org.tandem.fixture" or "1" == "1' } },
    ];
    for (const target of stale) {
      expect(await runInCompositor("hl.dispatch(hl.dsp.window.close({ window = target }))", { result: true, target })).toEqual({
        status: "stale",
      });
    }
    expect(fake.dispatches).toHaveLength(stale.length);
    expect(actionNames()).toEqual(stale.map(() => "exec_cmd"));
    expect(resultFiles()).toEqual([]);
  });

  test("a window that changed after the reference was made is stale at dispatch time", async () => {
    const [clientA, clientB] = fixtureClients();
    fake.setClients([{ ...clientA, pid: process.pid, initialClass: "org.other.app" }, clientB]);
    expect(await runInCompositor("hl.dispatch(hl.dsp.window.close({ window = target }))", { result: false, target: ref })).toEqual({
      status: "stale",
    });
    expect(actionNames()).toEqual(["exec_cmd"]);
  });

  test("a reference from another instance is stale and nothing is sent", async () => {
    const result = await runInCompositor("hl.dispatch(hl.dsp.window.close({ window = target }))", {
      result: false,
      target: { ...ref, instance: "an-earlier-instance" },
    });
    expect(result).toEqual({ status: "stale" });
    expect(fake.dispatches).toEqual([]);
  });
});

describe("no window action without the target assertion", () => {
  const WINDOW_ACTIONS = [
    `hl.dispatch(hl.dsp.window.close({ window = ${ADDRESS} }))`,
    `hl.dispatch(hl.dsp.window.move({ workspace = "special:tandem-spike", follow = false, window = ${ADDRESS} }))`,
    `hl.dispatch(hl.dsp.window.tag({ tag = "+tandem-handed", window = ${ADDRESS} }))`,
    `hl.dispatch(hl.dsp.window.float({ action = "toggle", window = ${ADDRESS} }))`,
    `hl.dispatch(hl.dsp.send_key_state({ mods = "", key = "a", state = "down", window = ${ADDRESS} }))`,
    `hl.dispatch(hl.dsp.send_shortcut({ mods = "CTRL", key = "w", window = ${ADDRESS} }))`,
    `hl.dispatch(hl.dsp.focus({ window = ${ADDRESS} }))`,
    `hl.dispatch(hl.dsp.workspace.toggle_special("tandem-spike"))`,
  ];
  const DISGUISED = [
    "local d = hl.dsp hl.dispatch(d.window.close({}))",
    "local h = hl hl.dispatch(h.dsp.window.close({}))",
    'hl.dispatch(hl["dsp"].window.close({}))',
    'hl.dispatch(hl ["dsp"].window.close({}))',
    'load("hl.dispatch(hl.dsp.window.close({}))")()',
    'hl.dispatch(hl.dsp.exec_cmd("true")) hl.dispatch(hl.dsp.window.close({}))',
    "return hl.dsp",
  ];

  test("every exported way to build or send a dispatch refuses an unasserted window action", async () => {
    for (const body of [...WINDOW_ACTIONS, ...DISGUISED]) {
      const refusal = expect.objectContaining({ code: "unasserted_action" });
      expect(() => targetlessExpression(body)).toThrow(refusal);
      expect(() => buildExpression(body, { result: false }, "/nowhere/result.out")).toThrow(refusal);
      expect(await rejection(runInCompositor(body, { result: false }))).toMatchObject({ code: "unasserted_action" });
      expect(await rejection(runInCompositor(body, { result: true }))).toMatchObject({ code: "unasserted_action" });
    }
    expect(fake.dispatches).toEqual([]);
  });

  test("the same actions run once each when the target assertion is part of the call", async () => {
    for (const body of WINDOW_ACTIONS) {
      expect(await runInCompositor(body, { result: false, target: ref })).toEqual({ status: "ok", value: null });
    }
    expect(fake.dispatches).toHaveLength(WINDOW_ACTIONS.length);
    for (const sent of fake.dispatches) {
      expect(sent.expression).toContain(targetAssertLua(ref));
      expect(sent.actions).toHaveLength(2);
    }
  });

  test("work that acts on no window needs no target, whatever its strings say", async () => {
    expect(await runInCompositor(`hl.dispatch(hl.dsp.exec_cmd(${escapeLuaString("true")}))`, { result: false })).toEqual({
      status: "ok",
      value: null,
    });
    expect(await runInCompositor(`hl.dispatch(hl.dsp.event(${escapeLuaString("tandem-note")}))`, { result: false })).toEqual({
      status: "ok",
      value: null,
    });
    const text = 'hl.dispatch(hl.dsp.window.close({})) -- load("x") hl["dsp"]';
    expect(await runInCompositor(`return ${escapeLuaString(text)}`, { result: true })).toEqual({ status: "ok", value: text });
    expect(actionNames()).toEqual(["exec_cmd", "exec_cmd", "event", "exec_cmd", "exec_cmd"]);
  });

  test("architecture invariant: one place makes a dispatch expression, one place sends it, none starts a program", () => {
    const sources = [...new Bun.Glob("**/*.ts").scanSync(SRC)].map((file) => ({
      file,
      text: readFileSync(join(SRC, file), "utf8"),
    }));
    const count = (text: string, needle: string): number => text.split(needle).length - 1;

    expect(sources.filter((source) => source.text.includes("as GuardedExpression")).map((source) => source.file)).toEqual([
      "hypr/dispatch.ts",
    ]);
    expect(count(readFileSync(join(SRC, "hypr", "dispatch.ts"), "utf8"), "as GuardedExpression")).toBe(1);

    expect(sources.filter((source) => source.text.includes("/dispatch ")).map((source) => source.file)).toEqual(["hypr/ipc.ts"]);

    const compositorFacing = sources.filter(
      (source) => source.file.startsWith("hypr/") || source.file === "core/target.ts" || source.file === "core/ownership.ts",
    );
    const scanned = compositorFacing.map((source) => source.file);
    for (const file of ["hypr/ipc.ts", "hypr/dispatch.ts", "core/target.ts", "core/ownership.ts"]) expect(scanned).toContain(file);
    for (const source of compositorFacing) {
      expect(source.text).not.toMatch(/Bun\.spawn|Bun\.\$|child_process|["'`]hyprctl["'`]/);
    }
  });
});
