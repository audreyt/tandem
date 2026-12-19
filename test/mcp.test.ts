import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT } from "../src/core/exit.ts";
import { listLocks, retainedLocks } from "../src/core/lock.ts";
import { STUB_SERVER, call, inProcessClient, processClient, scripted, useMcpSandbox } from "./support/mcp-harness.ts";
import { stubInvoke } from "./support/mcp-stub.ts";

const sandbox = useMcpSandbox();

const TOOLS = [
  "tandem_arrange", "tandem_ax_find", "tandem_ax_press", "tandem_ax_set_text", "tandem_ax_tree",
  "tandem_caption", "tandem_close", "tandem_doctor", "tandem_key", "tandem_look", "tandem_open",
  "tandem_release", "tandem_return", "tandem_seat_click", "tandem_seat_down", "tandem_seat_drag",
  "tandem_seat_key", "tandem_seat_look", "tandem_seat_move", "tandem_seat_open", "tandem_seat_scroll",
  "tandem_seat_status", "tandem_seat_type", "tandem_seat_up", "tandem_seat_windows", "tandem_status",
  "tandem_wait", "tandem_windows",
];
const FORBIDDEN = [
  "listen", "say", "stop", "install", "uninstall", "tunnel", "config", "audit",
  "approve", "deny", "resume", "grant", "decide",
];
const CLICK = { con_id: 1, x: 2, y: 3 };

function stopLatch(): void {
  mkdirSync(sandbox().runtime, { recursive: true, mode: 0o700 });
  writeFileSync(join(sandbox().runtime, "ctl"), "4 1\n");
}

function liveLocks(): string[] {
  return listLocks()
    .filter((lock) => lock.live)
    .map((lock) => lock.key);
}

describe("tool inventory", () => {
  test("the server lists exactly the 28 tools and none of the forbidden ones", async () => {
    const client = await inProcessClient(scripted(EXIT.OK, {}));
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name).sort();
    expect(names).toEqual(TOOLS);
    for (const name of names) {
      const verb = name.replace(/^tandem_/, "");
      expect(FORBIDDEN.some((word) => verb === word || verb.startsWith(`${word}_`))).toBe(false);
      expect(verb.startsWith("_")).toBe(false);
    }
    for (const tool of tools) expect(tool.inputSchema.type).toBe("object");
  });
});

describe("named errors", () => {
  const cases: readonly [number, Record<string, unknown>, string][] = [
    [EXIT.REFUSED, { ok: false, error: "not_owned", code: 4 }, "not_owned"],
    [EXIT.REFUSED, { ok: false, error: "capture refused", code: 4, reason: "deny_class" }, "not_owned"],
    [EXIT.REFUSED, { ok: false, error: "timeout", code: 4 }, "timeout"],
    [EXIT.REFUSED, { ok: false, error: "approval_timeout", code: 4 }, "timeout"],
    [EXIT.REFUSED, { ok: false, error: "denied", code: 4 }, "denied"],
    [EXIT.TIMEOUT, { ok: false, error: "no event in time", code: 3 }, "timeout"],
    [EXIT.STALE_TARGET, { ok: false, error: "stale_target", code: 5 }, "stale_target"],
    [EXIT.STOPPED, { ok: false, error: "stopped", code: 6 }, "stopped"],
    [EXIT.UNSUPPORTED, { ok: false, error: "unsupported_toolkit", code: 7 }, "unsupported"],
    [EXIT.BUSY, { ok: false, error: "owner_typing", code: 8 }, "busy"],
    [EXIT.UNKNOWN_EFFECT, { ok: false, error: "unknown", code: 9 }, "unknown_effect"],
    [EXIT.USAGE, { ok: false, error: "usage", code: 2 }, "invalid_arguments"],
    [EXIT.FAILURE, { ok: false, error: "boom" }, "failure"],
  ];

  test.each(cases)("exit %d with %j surfaces as %s", async (exit, body, name) => {
    const client = await inProcessClient(scripted(exit, body));
    const reply = await call(client, "tandem_status");
    expect(reply.isError).toBe(true);
    expect(reply.body).toMatchObject({ error: name, code: exit, detail: body });
    expect(JSON.parse(reply.content[0]?.text ?? "")).toMatchObject({ error: name, code: exit });
  });

  test("arguments that break a tool's schema are invalid_arguments and run nothing", async () => {
    const calls: string[][] = [];
    const client = await inProcessClient(scripted(EXIT.OK, {}, calls));
    const wrong = [
      { con_id: 1, x: 2 }, { ...CLICK, z: 1 }, { ...CLICK, x: "2" }, { ...CLICK, con_id: 0 }, { ...CLICK, button: "side" },
      {}, { ...CLICK, ax: "s1:r2" }, { ax: "s1:r2", x: 1 }, { ax: 7 },
    ];
    for (const args of wrong) {
      expect((await call(client, "tandem_seat_click", args)).body).toMatchObject({ error: "invalid_arguments", code: EXIT.USAGE });
    }
    expect(calls).toEqual([]);
    expect(retainedLocks()).toEqual([]);
  });
});

describe("locks held by the server process", () => {
  test("a driving call keeps its lock until tandem_release, and the command reuses it", async () => {
    const client = await inProcessClient(stubInvoke);
    expect((await call(client, "tandem_seat_click", CLICK)).isError).toBe(false);
    expect((await call(client, "tandem_close", { stable_id: "owned-1" })).isError).toBe(false);
    expect(retainedLocks()).toEqual(["seat", "window:owned-1"]);
    expect(listLocks().map((lock) => lock.holder?.owner)).toEqual(["mcp:mcp-test", "mcp:mcp-test"]);
    expect((await call(client, "tandem_release", { key: "seat" })).body).toEqual({ ok: true, released: ["seat"], held: ["window:owned-1"] });
    expect((await call(client, "tandem_release")).body).toEqual({ ok: true, released: ["window:owned-1"], held: [] });
    expect(listLocks()).toEqual([]);
  });

  test.each([EXIT.USAGE, EXIT.REFUSED, EXIT.STALE_TARGET, EXIT.STOPPED, EXIT.UNSUPPORTED, EXIT.BUSY])(
    "a refusal (exit %d) gives back a lock the call newly took",
    async (exit) => {
      const client = await inProcessClient(scripted(exit, { ok: false, error: "refused", code: exit }));
      expect((await call(client, "tandem_seat_click", CLICK)).isError).toBe(true);
      expect(retainedLocks()).toEqual([]);
      expect(listLocks()).toEqual([]);
    },
  );

  test.each([EXIT.FAILURE, EXIT.TIMEOUT, EXIT.UNKNOWN_EFFECT])("exit %d may have acted, so the lock stays", async (exit) => {
    const client = await inProcessClient(scripted(exit, { ok: false, error: "after_dispatch", code: exit }));
    expect((await call(client, "tandem_look", { stable_id: "w1" })).isError).toBe(true);
    expect(retainedLocks()).toEqual(["window:w1"]);
  });

  test("a refusal leaves a lock retained by an earlier call in place", async () => {
    const outcomes = [EXIT.OK, EXIT.STALE_TARGET];
    const client = await inProcessClient((_command, _argv) => {
      console.log(JSON.stringify({ ok: true }));
      return Promise.resolve(outcomes.shift() ?? EXIT.FAILURE);
    });
    expect((await call(client, "tandem_seat_click", CLICK)).isError).toBe(false);
    expect((await call(client, "tandem_seat_click", CLICK)).body).toMatchObject({ error: "stale_target" });
    expect(retainedLocks()).toEqual(["seat"]);
  });

  test("while the latch reads stopped no driving tool takes a lock or runs", async () => {
    stopLatch();
    const calls: string[][] = [];
    const client = await inProcessClient(scripted(EXIT.OK, { ok: true }, calls));
    expect((await call(client, "tandem_seat_click", CLICK)).body).toMatchObject({ error: "stopped", code: EXIT.STOPPED });
    expect((await call(client, "tandem_open", { argv: ["true"] })).body).toMatchObject({ error: "stopped" });
    expect((await call(client, "tandem_status")).isError).toBe(false);
    expect(calls).toEqual([["status", "--json"]]);
    expect(listLocks()).toEqual([]);
  });

  test("tandem_open retains the lock of the window it opened", async () => {
    const client = await inProcessClient(stubInvoke);
    const reply = await call(client, "tandem_open", { argv: ["true"], workspace: "special:tandem-spike" });
    expect(reply.body).toMatchObject({ ok: true, stable_id: "hidden-1" });
    expect(retainedLocks()).toEqual(["window:hidden-1"]);
  });
});

describe("two server processes", () => {
  test("contend for the seat: busy until the first releases or exits", async () => {
    const first = await processClient(STUB_SERVER, "first");
    const second = await processClient(STUB_SERVER, "second");
    expect((await call(first, "tandem_seat_click", CLICK)).isError).toBe(false);
    const busy = await call(second, "tandem_seat_click", CLICK);
    expect(busy.body).toMatchObject({ error: "busy", code: EXIT.BUSY, detail: { key: "seat", holder: { owner: "mcp:first" } } });

    expect((await call(first, "tandem_release")).body).toMatchObject({ released: ["seat"] });
    expect((await call(second, "tandem_seat_click", CLICK)).isError).toBe(false);
    expect((await call(first, "tandem_seat_click", CLICK)).body).toMatchObject({ error: "busy" });

    await second.close();
    expect(liveLocks()).toEqual([]);
    expect((await call(first, "tandem_seat_click", CLICK)).isError).toBe(false);
    expect(liveLocks()).toEqual(["seat"]);
  });

  test("contend for one window lock the same way", async () => {
    const first = await processClient(STUB_SERVER, "first");
    const second = await processClient(STUB_SERVER, "second");
    expect((await call(first, "tandem_key", { stable_id: "w7", chord: "ctrl+s" })).isError).toBe(false);
    expect((await call(second, "tandem_close", { stable_id: "w7" })).body).toMatchObject({ error: "busy", detail: { key: "window:w7" } });
    expect((await call(second, "tandem_close", { stable_id: "w8" })).isError).toBe(false);

    expect((await call(first, "tandem_release", { key: "window:w7" })).body).toEqual({ ok: true, released: ["window:w7"], held: [] });
    expect((await call(second, "tandem_close", { stable_id: "w7" })).isError).toBe(false);
    expect(liveLocks()).toEqual(["window:w7", "window:w8"]);
  });
});
