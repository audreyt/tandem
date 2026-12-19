import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { sha256Hex, tailAuditLog } from "../src/core/audit.ts";
import { EXIT } from "../src/core/exit.ts";
import { isSeatActionVerb, parseSeatAction } from "../src/seat/args.ts";
import { BIN_TANDEM, REPO, STUB_SERVER, call, currentEnv, inProcessClient, processClient, scripted, useMcpSandbox } from "./support/mcp-harness.ts";
import { PNG, stubInvoke } from "./support/mcp-stub.ts";

useMcpSandbox();

const MAPPING: readonly [string, Record<string, unknown>, string[]][] = [
  ["tandem_windows", { scope: "all" }, ["windows", "--all", "--json"]],
  ["tandem_wait", { event: "open", class: "^foot$", timeout: 2.5 }, ["wait", "--event", "open", "--class", "^foot$", "--timeout", "2.5", "--json"]],
  ["tandem_open", { argv: ["foot", "-e", "sh"], label: "x", float: true, size: "320x200", pos: "10,-5" },
    ["open", "--label", "x", "--float", "--size", "320x200", "--pos", "10,-5", "--json", "--", "foot", "-e", "sh"]],
  ["tandem_arrange", { stable_id: "w1", float: false, workspace: "3" }, ["arrange", "w1", "--workspace", "3", "--float", "off", "--json"]],
  ["tandem_return", { stable_id: "w1" }, ["return", "w1", "--json"]],
  ["tandem_close", { stable_id: "w1" }, ["close", "w1", "--json"]],
  ["tandem_key", { stable_id: "w1", chord: "ctrl+s" }, ["key", "w1", "ctrl+s", "--json"]],
  ["tandem_key", { stable_id: "w1", text: "--x" }, ["key", "w1", "--text", "--x", "--json"]],
  ["tandem_look", { stable_id: "w1", out: "/tmp/a.png" }, ["look", "w1", "--out", "/tmp/a.png", "--json"]],
  ["tandem_seat_up", { workspace: "9" }, ["seat", "up", "--workspace", "9", "--json"]],
  ["tandem_seat_down", {}, ["seat", "down", "--json"]],
  ["tandem_seat_status", {}, ["seat", "status", "--json"]],
  ["tandem_seat_open", { argv: ["gedit"], a11y: true }, ["seat", "open", "--a11y", "--json", "--", "gedit"]],
  ["tandem_seat_windows", {}, ["seat", "windows", "--json"]],
  ["tandem_seat_click", { con_id: 4, x: -1, y: 2, button: "right", double: true },
    ["seat", "click", "--con", "4", "-1", "2", "--button", "right", "--double", "--json"]],
  ["tandem_seat_click", { ax: "s77-ab12:r.0.3", button: "middle" }, ["seat", "click", "--ax", "s77-ab12:r.0.3", "--button", "middle", "--json"]],
  ["tandem_seat_move", { con_id: 4, x: 1, y: 2 }, ["seat", "move", "--con", "4", "1", "2", "--json"]],
  ["tandem_seat_drag", { con_id: 4, x1: 1, y1: 2, x2: 3, y2: 4 }, ["seat", "drag", "--con", "4", "1", "2", "3", "4", "--json"]],
  ["tandem_seat_scroll", { con_id: 4, x: 1, y: 2, dy: -3 }, ["seat", "scroll", "--con", "4", "1", "2", "-3", "--json"]],
  ["tandem_seat_type", { con_id: 4, text: "--json" }, ["seat", "type", "--con", "4", "--json", "--", "--json"]],
  ["tandem_seat_key", { con_id: 4, chord: "Return" }, ["seat", "key", "--con", "4", "Return", "--json"]],
  ["tandem_seat_look", { con_id: 4 }, ["seat", "look", "--con", "4", "--json"]],
  ["tandem_ax_tree", { pid: 77, max_depth: 0 }, ["ax", "tree", "--pid", "77", "--max-depth", "0", "--json"]],
  ["tandem_ax_find", { pid: 77, role: "button", name: "OK" }, ["ax", "find", "--pid", "77", "--role", "button", "--name", "OK", "--json"]],
  ["tandem_ax_press", { target: "s77-ab12:r.0.3" }, ["ax", "press", "s77-ab12:r.0.3", "--json"]],
  ["tandem_ax_set_text", { snapshot: "s77-ab12", ref: "r.0.3", pid: 77, text: "hi" },
    ["ax", "set-text", "--snapshot", "s77-ab12", "--ref", "r.0.3", "--pid", "77", "--text", "hi", "--json"]],
  ["tandem_caption", { text: "--done", done: true }, ["caption", "--done", "--json", "--", "--done"]],
  ["tandem_status", {}, ["status", "--json"]],
  ["tandem_doctor", { contracts: true }, ["doctor", "--contracts", "--json"]],
];

describe("each tool runs its CLI command line", () => {
  test.each(MAPPING)("%s %j", async (name, args, expected) => {
    const calls: string[][] = [];
    const client = await inProcessClient(scripted(EXIT.OK, { ok: true }, calls));
    await call(client, name, args);
    expect(calls).toEqual([expected]);
  });

  test("every seat action command line is accepted by the seat command's own parser", () => {
    const seatLines = MAPPING.map(([, , line]) => line).filter(([command, verb]) => command === "seat" && isSeatActionVerb(verb));
    expect(seatLines.map((line) => line[1])).toEqual(["open", "windows", "click", "click", "move", "drag", "scroll", "type", "key", "look"]);
    for (const [, verb = "", ...rest] of seatLines) {
      if (!isSeatActionVerb(verb)) throw new Error(`not a seat action: ${verb}`);
      expect(parseSeatAction(verb, rest)).toMatchObject({ verb, json: true });
    }
  });
});

describe("images and the audit consumer", () => {
  test("tandem_look returns the PNG, its audit sha256 and size, no store path, and audits the client name", async () => {
    const client = await inProcessClient(stubInvoke, "consumer-probe");
    const reply = await call(client, "tandem_look", { stable_id: "owned-1" });
    const image = reply.content.find((item) => item.type === "image");
    expect(image?.mimeType).toBe("image/png");
    expect(Buffer.from(image?.data ?? "", "base64").equals(PNG)).toBe(true);
    expect(reply.body).toEqual({ ok: true, sha256: sha256Hex(PNG), width: 1, height: 1 });
    expect(JSON.parse(reply.content.find((item) => item.type === "text")?.text ?? "")).toEqual(reply.body);
    expect(tailAuditLog(1)[0]).toMatchObject({ tool: "look", stable_id: "owned-1", image_sha256: sha256Hex(PNG), consumer: "consumer-probe" });
  });

  test("tandem_seat_look returns the PNG with its audit image_sha256", async () => {
    const client = await inProcessClient(stubInvoke, "seat-probe");
    const reply = await call(client, "tandem_seat_look", {});
    const image = reply.content.find((item) => item.type === "image");
    expect(image?.mimeType).toBe("image/png");
    expect(Buffer.from(image?.data ?? "", "base64").equals(PNG)).toBe(true);
    expect(reply.body).toMatchObject({ ok: true, image_sha256: sha256Hex(PNG), bytes: PNG.length });
    expect(Object.keys(reply.body)).not.toContain("path");
    expect(Object.keys(reply.body)).not.toContain("latest");
    expect(tailAuditLog(1)[0]).toMatchObject({ tool: "seat.look", consumer: "seat-probe" });
  });

  test("a refused look is not_owned and still leaves its audit record", async () => {
    const client = await inProcessClient(stubInvoke, "refusal-probe");
    expect((await call(client, "tandem_look", { stable_id: "unowned-1" })).body).toMatchObject({ error: "not_owned", reason: "not_owned" });
    expect(tailAuditLog(1)[0]).toMatchObject({ decision: "refuse", consumer: "refusal-probe" });
  });
});

async function runBin(argv: readonly string[]): Promise<{ code: number; stdout: string }> {
  const proc = Bun.spawn([...argv], { env: currentEnv(), stdout: "pipe", stderr: "pipe" });
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return { code, stdout };
}

describe("tandem mcp over real stdio", () => {
  test("--print-config prints the registration snippet and edits nothing", async () => {
    const { code, stdout } = await runBin([BIN_TANDEM, "mcp", "--print-config"]);
    expect(code).toBe(EXIT.OK);
    const config = JSON.parse(stdout) as { mcpServers: { tandem: { command: string; args: string[] } } };
    expect(config.mcpServers.tandem.args).toEqual(["mcp"]);
    expect(config.mcpServers.tandem.command).toMatch(/^\/.*\/tandem$/);
    expect((await runBin([BIN_TANDEM, "mcp", "--bogus"])).code).toBe(EXIT.USAGE);
  });

  test("bin/tandem mcp lists the tools and runs caption and status without corrupting stdout", async () => {
    const client = await processClient([BIN_TANDEM, "mcp"]);
    expect((await client.listTools()).tools).toHaveLength(28);
    expect((await call(client, "tandem_caption", { text: "hello over mcp" })).body).toMatchObject({ ok: true, length: 14, spoken: false });
    expect((await call(client, "tandem_status")).body).toMatchObject({ caption: { text: "hello over mcp" }, stopped: false, locks: [] });
  });

  test("the e2e client passes against the stub server on both capture branches", async () => {
    const launch = ["sh", "-c", `echo '{"stableId":"unowned-9","pid":1}'`, "launch"];
    const monitors = ["sh", "-c", `echo '[{"focused":true,"transform":0,"width":1920,"height":1080,"scale":1,"x":0,"y":0,"reserved":[0,0,0,0],"activeWorkspace":{"id":2}}]'`];
    const base = ["bun", "run", join(REPO, "test", "e2e", "mcp_client.ts"), "--server-argv", JSON.stringify(STUB_SERVER)];
    const flags = ["--launch-argv", JSON.stringify(launch), "--kill-argv", '["true"]', "--monitors-argv", JSON.stringify(monitors)];
    const hidden = await runBin([...base, ...flags, "--branch", "hidden"]);
    const passed = { ok: true, tools: 28, image: "image/png", not_owned: true, stopped: true, consumer: "tandem-e2e" };
    expect([hidden.code, JSON.parse(hidden.stdout)]).toEqual([0, { ...passed, branch: "hidden" }]);
    process.env["TANDEM_STUB_HIDDEN"] = "unsupported";
    const visible = await runBin([...base, ...flags, "--branch", "visible"]);
    expect([visible.code, JSON.parse(visible.stdout)]).toEqual([0, { ...passed, branch: "visible" }]);
    expect((await runBin([...base, "--branch", "sideways"])).code).toBe(EXIT.USAGE);
  });
});
