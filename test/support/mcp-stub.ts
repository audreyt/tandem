import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendAuditRecord, sha256Hex } from "../../src/core/audit.ts";
import type { AuditTargetKind } from "../../src/core/audit.ts";
import { EXIT } from "../../src/core/exit.ts";
import { acquireLock } from "../../src/core/lock.ts";
import { ensureStateDir } from "../../src/core/paths.ts";
import { invokeCommand } from "../../src/mcp/invoke.ts";
import type { CommandInvoker } from "../../src/mcp/invoke.ts";

// Command doubles for the MCP tests. Each takes the lock its real command
// takes, in this process, so a lock the server retained is handed back to it;
// each prints the JSON its real command prints; the two look doubles store a
// PNG and write an audit record the way the real ones do. Windows named
// `unowned-*` are refused like a launch.sh fixture; `hidden-*` windows cannot
// be captured when TANDEM_STUB_HIDDEN=unsupported. status and caption are the
// real commands.

export const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

const WINDOW_COMMANDS: ReadonlySet<string> = new Set(["arrange", "return", "close", "key", "look"]);
let opened = 0;

function reply(exit: number, body: unknown): number {
  console.log(JSON.stringify(body));
  return exit;
}

function capture(tool: string, kind: AuditTargetKind, stableId?: string): { path: string; image_sha256: string } {
  const dir = join(ensureStateDir(), "captures");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${crypto.randomUUID()}.png`);
  writeFileSync(path, PNG, { mode: 0o600 });
  const image_sha256 = sha256Hex(PNG);
  appendAuditRecord({
    tool,
    target_kind: kind,
    ...(stableId === undefined ? {} : { stable_id: stableId }),
    rule: "stub",
    decision: "allow",
    image_sha256,
    bytes: PNG.length,
    path,
  });
  return { path, image_sha256 };
}

function refuse(stableId: string, exit: number, reason: string): number {
  appendAuditRecord({ tool: "look", target_kind: "window", stable_id: stableId, rule: reason, decision: "refuse" });
  return reply(exit, { ok: false, error: `look refused: ${reason}`, code: exit, reason });
}

function look(stableId: string): number {
  if (stableId.startsWith("unowned")) return refuse(stableId, EXIT.REFUSED, "not_owned");
  if (stableId.startsWith("hidden") && process.env["TANDEM_STUB_HIDDEN"] === "unsupported") {
    return refuse(stableId, EXIT.UNSUPPORTED, "hidden_capture_unsupported");
  }
  const { path, image_sha256 } = capture("look", "window", stableId);
  return reply(EXIT.OK, { ok: true, path, sha256: image_sha256, width: 1, height: 1 });
}

function windowCommand(command: string, argv: readonly string[]): number {
  const stableId = argv.find((arg) => !arg.startsWith("-")) ?? "";
  const lock = acquireLock(`window:${stableId}`, `tandem ${command}`);
  try {
    if (command === "look") return look(stableId);
    return reply(EXIT.OK, { ok: true, tool: command, stable_id: stableId, error: null, code: EXIT.OK });
  } finally {
    lock.release();
  }
}

function seat(argv: readonly string[]): number {
  const [verb = ""] = argv;
  if (verb === "status") return reply(EXIT.OK, { up: false });
  const lock = acquireLock("seat", `seat ${verb}`);
  try {
    if (verb !== "look") return reply(EXIT.OK, { ok: true, verb });
    const { path, image_sha256 } = capture("seat.look", "seat");
    const rect = { x: 0, y: 0, width: 1, height: 1 };
    return reply(EXIT.OK, { ok: true, action_id: "seat-stub", path, latest: path, bytes: PNG.length, image_sha256, rect });
  } finally {
    lock.release();
  }
}

function open(argv: readonly string[]): number {
  opened += 1;
  const stableId = `${argv.includes("special:tandem-spike") ? "hidden" : "visible"}-${opened}`;
  return reply(EXIT.OK, { ok: true, tool: "open", stable_id: stableId, error: null, code: EXIT.OK, label: "" });
}

export const stubInvoke: CommandInvoker = (command, argv) => {
  if (command === "seat") return Promise.resolve(seat(argv));
  if (command === "open") return Promise.resolve(open(argv));
  if (WINDOW_COMMANDS.has(command)) return Promise.resolve(windowCommand(command, argv));
  return invokeCommand(command, argv);
};
