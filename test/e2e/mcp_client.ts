// QA client for plan todo 32: an MCP SDK client over stdio to `tandem mcp`.
//
//   bun run test/e2e/mcp_client.ts [--server-argv JSON] [--launch-argv JSON]
//       [--kill-argv JSON] [--monitors-argv JSON] [--branch auto|hidden|visible]
//
// Each *-argv flag takes a JSON array of strings; the defaults are this
// checkout's `bin/tandem mcp`, test/fixtures/launch.sh and kill.sh, and
// `hyprctl -j monitors`. The scenario: the tool list is exactly the 28 tools;
// a gtk4 fixture opened with tandem_open on special:tandem-spike is captured
// with tandem_look (C11: when hidden capture is unsupported, look on it must
// fail `unsupported` and a visible 320x200 fixture in the bottom-right corner
// of the active workspace is captured instead); tandem_look on a launch.sh
// fixture fails `not_owned`; after each of those looks, `tandem audit tail`
// shows its record (allow with the image's sha256, or refuse) with this
// client's name as `consumer`; a second server on a temporary runtime
// directory whose latch reads stopped answers tandem_seat_click with `stopped`.
// Prints one JSON line. Exit 0 passed, 1 a step failed, 2 usage.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { sha256Hex } from "../../src/core/audit.ts";
import { loadDecisionFile } from "../../src/core/config.ts";

const REPO = join(import.meta.dir, "..", "..");
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CLIENT_NAME = "tandem-e2e";
export const EXPECTED_TOOLS = [
  "tandem_arrange", "tandem_ax_find", "tandem_ax_press", "tandem_ax_set_text", "tandem_ax_tree",
  "tandem_caption", "tandem_close", "tandem_doctor", "tandem_key", "tandem_look", "tandem_open",
  "tandem_release", "tandem_return", "tandem_seat_click", "tandem_seat_down", "tandem_seat_drag",
  "tandem_seat_key", "tandem_seat_look", "tandem_seat_move", "tandem_seat_open", "tandem_seat_scroll",
  "tandem_seat_status", "tandem_seat_type", "tandem_seat_up", "tandem_seat_windows", "tandem_status",
  "tandem_wait", "tandem_windows",
];

type Branch = "auto" | "hidden" | "visible";

interface Options {
  readonly server: readonly string[];
  readonly launch: readonly string[];
  readonly kill: readonly string[];
  readonly monitors: readonly string[];
  readonly branch: Branch;
}

class UsageError extends Error {}
class StepFailure extends Error {}

function argvValue(flag: string, text: string | undefined): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text ?? "");
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((item) => typeof item === "string")) {
    throw new UsageError(`${flag} takes a JSON array of strings`);
  }
  return parsed;
}

export function parseOptions(argv: readonly string[]): Options {
  const hypr = process.env["HYPRLAND_INSTANCE_SIGNATURE"] ? ["hyprctl"] : ["hyprctl", "-i", "0"];
  const options = {
    server: [join(REPO, "bin", "tandem"), "mcp"],
    launch: [join(REPO, "test", "fixtures", "launch.sh")],
    kill: [join(REPO, "test", "fixtures", "kill.sh")],
    monitors: [...hypr, "-j", "monitors"],
    branch: "auto" as Branch,
  };
  for (let at = 0; at < argv.length; at += 2) {
    const [flag, value] = [argv[at] ?? "", argv[at + 1]];
    if (flag === "--server-argv") options.server = argvValue(flag, value);
    else if (flag === "--launch-argv") options.launch = argvValue(flag, value);
    else if (flag === "--kill-argv") options.kill = argvValue(flag, value);
    else if (flag === "--monitors-argv") options.monitors = argvValue(flag, value);
    else if (flag === "--branch" && (value === "auto" || value === "hidden" || value === "visible")) options.branch = value;
    else throw new UsageError(`unknown or incomplete argument: ${flag}`);
  }
  return options;
}

export interface Reply {
  readonly isError: boolean;
  readonly body: Record<string, unknown>;
  readonly content: readonly { readonly type: string; readonly mimeType?: string; readonly data?: string }[];
}

export async function connect(server: readonly string[], env: Record<string, string> = {}): Promise<Client> {
  const [command = "", ...args] = server;
  const client = new Client({ name: CLIENT_NAME, version: "1.0.0" });
  const inherited = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  await client.connect(new StdioClientTransport({ command, args, env: { ...inherited, ...env }, stderr: "inherit" }));
  return client;
}

export async function call(client: Client, name: string, args: Record<string, unknown>): Promise<Reply> {
  const result = await client.callTool({ name, arguments: args });
  const body = typeof result.structuredContent === "object" && result.structuredContent !== null ? result.structuredContent : {};
  return { isError: result.isError === true, body: body as Record<string, unknown>, content: result.content as Reply["content"] };
}

function expectOk(reply: Reply, step: string): void {
  if (reply.isError) throw new StepFailure(`${step}: ${JSON.stringify(reply.body)}`);
}

function expectError(reply: Reply, error: string, step: string): void {
  if (!reply.isError || reply.body["error"] !== error) throw new StepFailure(`${step}: expected ${error}, got ${JSON.stringify(reply.body)}`);
}

function expectPng(reply: Reply, step: string): void {
  expectOk(reply, step);
  const image = reply.content.find((item) => item.type === "image");
  if (image?.mimeType !== "image/png" || image.data === undefined) throw new StepFailure(`${step}: no image/png content`);
  const bytes = Buffer.from(image.data, "base64");
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) throw new StepFailure(`${step}: the image is not a PNG`);
  if (sha256Hex(bytes) !== reply.body["sha256"]) throw new StepFailure(`${step}: the image does not match its audit sha256`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function output(argv: readonly string[], step: string): Promise<string> {
  const proc = Bun.spawn([...argv], { stdin: "ignore", stdout: "pipe", stderr: "inherit", env: { ...process.env } });
  const [text, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  if (code !== 0) throw new StepFailure(`${step}: ${argv[0]} exited ${code}`);
  return text;
}

// The newest audit record, read through the CLI the owner uses.
async function expectAudit(expected: Record<string, unknown>, step: string): Promise<void> {
  const tail: unknown = JSON.parse(await output([join(REPO, "bin", "tandem"), "audit", "tail", "-n", "1", "--json"], step));
  const records = isRecord(tail) ? tail["records"] : undefined;
  const record: unknown = Array.isArray(records) ? records[0] : undefined;
  if (!isRecord(record) || Object.entries(expected).some(([key, value]) => record[key] !== value)) {
    throw new StepFailure(`${step}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(record)}`);
  }
}

async function lookAudited(client: Client, stableId: string, step: string): Promise<void> {
  const reply = await call(client, "tandem_look", { stable_id: stableId });
  expectPng(reply, step);
  await expectAudit({ decision: "allow", image_sha256: reply.body["sha256"], consumer: CLIENT_NAME }, `audit of ${step}`);
}

// C11: Tandem opened the window itself, so it carries render_unfocused when
// capture.json asks for it, and hidden capture works exactly when it is fresh.
function hiddenCapturable(): boolean {
  const capture = loadDecisionFile("capture");
  return typeof capture === "object" && capture !== null && (capture as Record<string, unknown>)["hidden_fresh"] === true;
}

interface Monitor {
  readonly focused: boolean;
  readonly transform: number;
  readonly width: number;
  readonly height: number;
  readonly scale: number;
  readonly x: number;
  readonly y: number;
  readonly reserved: readonly number[];
  readonly activeWorkspace: { readonly id: number };
}

// The same corner test/fixtures/launch.sh uses for --visible.
async function visiblePlacement(monitorsArgv: readonly string[]): Promise<{ workspace: string; pos: string }> {
  const monitors = JSON.parse(await output(monitorsArgv, "read monitors")) as readonly Monitor[];
  const focused = monitors.find((monitor) => monitor.focused);
  if (focused === undefined) throw new StepFailure("no focused monitor for the visible fixture");
  const [w, h] = focused.transform % 2 === 1 ? [focused.height, focused.width] : [focused.width, focused.height];
  const x = Math.floor(focused.x + w / focused.scale - (focused.reserved[2] ?? 0) - 336);
  const y = Math.floor(focused.y + h / focused.scale - (focused.reserved[3] ?? 0) - 216);
  return { workspace: String(focused.activeWorkspace.id), pos: `${x},${y}` };
}

async function openFixture(client: Client, id: string, temp: string, placement: Record<string, unknown>): Promise<string> {
  const app = join(REPO, "test", "fixtures", "apps", "gtk4_fixture.py");
  const argv = ["python3", app, "--id", id, "--log", join(temp, `${id}.log`), "--app-id", "org.tandem.fixture"];
  const reply = await call(client, "tandem_open", { argv, label: id, float: true, ...placement });
  expectOk(reply, `open ${id}`);
  const stableId = reply.body["stable_id"];
  if (typeof stableId !== "string") throw new StepFailure(`open ${id}: no stable_id`);
  return stableId;
}

async function stoppedCheck(server: readonly string[], temp: string): Promise<void> {
  const runtime = join(temp, "runtime");
  mkdirSync(runtime, { mode: 0o700 });
  writeFileSync(join(runtime, "ctl"), "1 1\n", { mode: 0o600 });
  const client = await connect(server, { TANDEM_RUNTIME_DIR: runtime });
  try {
    expectError(await call(client, "tandem_seat_click", { con_id: 1, x: 0, y: 0 }), "stopped", "seat click while stopped");
  } finally {
    await client.close();
  }
}

export async function scenario(options: Options): Promise<Record<string, unknown>> {
  const temp = mkdtempSync(join(tmpdir(), "tandem-mcp-e2e-"));
  const client = await connect(options.server);
  const opened: string[] = [];
  let launched: string | undefined;
  try {
    const names = (await client.listTools()).tools.map((item) => item.name).sort();
    if (JSON.stringify(names) !== JSON.stringify(EXPECTED_TOOLS)) throw new StepFailure(`tool list: ${names.join(",")}`);
    const hidden = await openFixture(client, "mcp-e2e-hidden", temp, { workspace: "special:tandem-spike" });
    opened.push(hidden);
    const branch = options.branch === "auto" ? (hiddenCapturable() ? "hidden" : "visible") : options.branch;
    if (branch === "hidden") {
      await lookAudited(client, hidden, "look hidden fixture");
    } else {
      expectError(await call(client, "tandem_look", { stable_id: hidden }), "unsupported", "look hidden fixture");
      const placement = await visiblePlacement(options.monitors);
      const visible = await openFixture(client, "mcp-e2e-visible", temp, { ...placement, size: "320x200" });
      opened.push(visible);
      await lookAudited(client, visible, "look visible fixture");
    }
    launched = "mcp-e2e-unowned";
    const record = JSON.parse(await output([...options.launch, "gtk4", "--id", launched], "launch.sh")) as Record<string, unknown>;
    expectError(await call(client, "tandem_look", { stable_id: String(record["stableId"]) }), "not_owned", "look launch.sh fixture");
    await expectAudit({ decision: "refuse", consumer: CLIENT_NAME }, "audit of look launch.sh fixture");
    await stoppedCheck(options.server, temp);
    return { ok: true, tools: names.length, branch, image: "image/png", not_owned: true, stopped: true, consumer: CLIENT_NAME };
  } finally {
    for (const stableId of opened) expectOk(await call(client, "tandem_close", { stable_id: stableId }), `close ${stableId}`);
    if (launched !== undefined) await output([...options.kill, "--id", launched], "kill.sh");
    await client.close();
    rmSync(temp, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await scenario(parseOptions(process.argv.slice(2)))));
  } catch (e) {
    if (e instanceof UsageError) {
      console.error(e.message);
      process.exit(2);
    }
    if (!(e instanceof StepFailure)) throw e;
    console.log(JSON.stringify({ ok: false, failed: e.message }));
    process.exitCode = 1;
  }
}
