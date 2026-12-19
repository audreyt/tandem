import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { appendAuditRecord } from "../core/audit.ts";
import { loadConfig, loadDecisionFile } from "../core/config.ts";
import { EXIT } from "../core/exit.ts";
import type { ExitCode } from "../core/exit.ts";
import { runtimeDir } from "../core/paths.ts";
import { classify, snapshotFrom } from "../core/policy.ts";

// The gate every accessibility call passes: the seat is up, the application
// is a window of the seat (never a host application), its app id is not a
// denied class, and its toolkit is proved for the op in ax.json. Behind the
// gate is helpers/atspi_helper.py, one JSON request in and one reply out.

export const HELPER = join(import.meta.dir, "..", "..", "helpers", "atspi_helper.py");

export type Env = Readonly<Record<string, string | undefined>>;

export interface Ran {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Everything outside this process: programs run with an explicit
 * environment, and files under /proc and <runtime>/seat. */
export interface AxIo {
  run(argv: readonly string[], env: Env): Promise<Ran>;
  readText(path: string): string | null;
}

export class AxError extends Error {
  constructor(
    readonly error: string,
    readonly exitCode: ExitCode,
    message: string,
  ) {
    super(message);
    this.name = "AxError";
  }
}

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface Seat {
  readonly display: string;
  readonly sock: string;
}

export interface SeatCon {
  readonly con_id: number;
  readonly pid: number;
  readonly app_id: string;
  readonly rect: Rect;
  readonly window_rect: Rect;
}

/** A reference as `tandem ax` prints it: `<snapshot>:<ref>`. The helper
 * names a snapshot `s<pid>-<hex>`, so the pid is known before it is asked. */
export interface AxRef {
  readonly snapshot: string;
  readonly ref: string;
  readonly pid: number;
}

export type Capability = "action_ok" | "text_ok" | "extents_ok";

const SNAPSHOT = /^s([1-9]\d*)-[0-9a-f]+$/;
const REF = /^r(\.\d+)*$/;
const MAX_ANCESTRY = 64;

export function parseAxRef(snapshot: string, ref: string): AxRef {
  const pid = SNAPSHOT.exec(snapshot)?.[1];
  if (pid === undefined || !REF.test(ref)) {
    throw new AxError("usage", EXIT.USAGE, `not an accessibility reference: ${JSON.stringify(`${snapshot}:${ref}`)}`);
  }
  return { snapshot, ref, pid: Number(pid) };
}

export function splitAxRef(text: string): AxRef {
  const colon = text.lastIndexOf(":");
  if (colon < 0) throw new AxError("usage", EXIT.USAGE, `not an accessibility reference: ${JSON.stringify(text)}`);
  return parseAxRef(text.slice(0, colon), text.slice(colon + 1));
}

function errnoOf(e: unknown): string | undefined {
  return e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : undefined;
}

// The environment is read at the call: a child sees this process's
// environment as it is now, not as it was when the process started.
export const realIo: AxIo = {
  async run(argv, env) {
    const proc = Bun.spawn([...argv], { env: { ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr };
  },
  readText(path) {
    try {
      return readFileSync(path, "utf8");
    } catch (e) {
      const code = errnoOf(e);
      if (code === "ENOENT" || code === "ESRCH") return null;
      throw e;
    }
  },
};

/** The seat as `seat up` recorded it under <runtime>/seat, or seat_down. */
export function seatOf(io: AxIo): Seat {
  const dir = join(runtimeDir(), "seat");
  const display = io.readText(join(dir, "display"))?.trim() ?? "";
  const sock = join(dir, "sway.sock");
  if (!/^[A-Za-z0-9._-]+$/.test(display) || display === process.env["WAYLAND_DISPLAY"] || !existsSync(sock)) {
    throw new AxError("seat_down", EXIT.UNSUPPORTED, "the seat is not up");
  }
  return { display, sock };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rectOf(value: unknown): Rect | null {
  if (!isRecord(value)) return null;
  const { x, y, width, height } = value;
  return typeof x === "number" && typeof y === "number" && typeof width === "number" && typeof height === "number"
    ? { x, y, width, height }
    : null;
}

function containers(node: unknown): SeatCon[] {
  if (!isRecord(node)) return [];
  const children = [node["nodes"], node["floating_nodes"]].flatMap((list) => (Array.isArray(list) ? list : []));
  const nested = children.flatMap(containers);
  const { id, pid, app_id: appId, window_properties: properties } = node;
  const rect = rectOf(node["rect"]);
  const windowRect = rectOf(node["window_rect"]);
  if (typeof id !== "number" || typeof pid !== "number" || rect === null || windowRect === null) return nested;
  const xClass = isRecord(properties) && typeof properties["class"] === "string" ? properties["class"] : "";
  return [{ con_id: id, pid, app_id: typeof appId === "string" ? appId : xClass, rect, window_rect: windowRect }, ...nested];
}

/** `pid` and its ancestors, nearest first, from field 4 of /proc/<pid>/stat. */
function lineage(io: AxIo, pid: number): number[] {
  const chain = [pid];
  for (let current = pid; chain.length < MAX_ANCESTRY; ) {
    const stat = io.readText(`/proc/${current}/stat`);
    const parent = Number(stat?.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    if (!Number.isSafeInteger(parent) || parent <= 1) break;
    chain.push(parent);
    current = parent;
  }
  return chain;
}

/** The seat window whose process is `pid` or one of its ancestors. A pid
 * outside the seat is refused before anything asks the application. */
export async function containerOf(io: AxIo, seat: Seat, pid: number): Promise<SeatCon> {
  const ran = await io.run(["swaymsg", "-s", seat.sock, "-r", "-t", "get_tree"], { ...process.env });
  let tree: unknown;
  try {
    tree = ran.code === 0 ? JSON.parse(ran.stdout) : null;
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    tree = null;
  }
  if (tree === null) throw new AxError("seat_down", EXIT.UNSUPPORTED, "the seat's sway did not answer get_tree");
  const cons = containers(tree);
  const con = lineage(io, pid)
    .map((candidate) => cons.find((entry) => entry.pid === candidate))
    .find((entry) => entry !== undefined);
  if (con === undefined) throw new AxError("not_in_seat", EXIT.REFUSED, `process ${pid} has no window in the seat`);
  return con;
}

/** Classifies `tool` on the seat application; a deny leaves an audit record. */
export function admit(tool: string, con: SeatCon): void {
  const snapshot = snapshotFrom(loadConfig(), loadDecisionFile("binds"), []);
  const verdict = classify({ kind: "tool", tool }, { kind: "seat", classes: [con.app_id] }, snapshot);
  switch (verdict.decision) {
    case "allow":
      return;
    case "deny":
      appendAuditRecord({ tool, target_kind: "seat", class: con.app_id, rule: verdict.rule, decision: "refuse" });
      throw new AxError("policy_denied", EXIT.REFUSED, `${tool} is refused for ${con.app_id} (${verdict.rule})`);
    case "confirm":
      throw new AxError("confirm_required", EXIT.REFUSED, `${tool} needs approval for ${con.app_id} (${verdict.rule})`);
    default: {
      const unreachable: never = verdict.decision;
      throw new Error(`unhandled decision ${String(unreachable)}`);
    }
  }
}

export async function gate(io: AxIo, tool: string, pid: number): Promise<{ seat: Seat; con: SeatCon }> {
  const seat = seatOf(io);
  const con = await containerOf(io, seat, pid);
  admit(tool, con);
  return { seat, con };
}

/** Toolkits whose ax.json entry proves `capability`. Without ax.json no
 * toolkit is proved, so every op that needs one exits 7 `unsupported`. */
export function provedToolkits(capability: Capability): string[] {
  const table = loadDecisionFile("ax");
  if (!isRecord(table)) return [];
  return Object.entries(table).flatMap(([toolkit, entry]) =>
    isRecord(entry) && entry[capability] === true ? [toolkit] : [],
  );
}

export function helperEnv(seat: Seat): Env {
  // The helper opens no display; should anything it loads try, it reaches
  // the seat, never the host.
  return { ...process.env, TANDEM_AX_STATE_DIR: join(runtimeDir(), "ax"), WAYLAND_DISPLAY: seat.display };
}

const EXIT_CODES: ReadonlySet<number> = new Set(Object.values(EXIT));

/** One helper call. A reply with `ok: false` is thrown as an AxError with
 * the helper's token and exit status. */
export async function askHelper(io: AxIo, seat: Seat, request: Record<string, unknown>): Promise<Record<string, unknown>> {
  const ran = await io.run(["python3", "-I", HELPER, JSON.stringify(request)], helperEnv(seat));
  let reply: unknown;
  try {
    reply = JSON.parse(ran.stdout);
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    reply = null;
  }
  if (!isRecord(reply)) {
    throw new AxError("helper_bad_reply", EXIT.FAILURE, `the accessibility helper exited ${ran.code}: ${ran.stderr.trim()}`);
  }
  if (ran.code === EXIT.OK && reply["ok"] === true) return reply;
  const error = typeof reply["error"] === "string" ? reply["error"] : "helper_failed";
  const code = EXIT_CODES.has(ran.code) && ran.code !== EXIT.OK ? (ran.code as ExitCode) : EXIT.FAILURE;
  throw new AxError(error, code, typeof reply["message"] === "string" ? reply["message"] : error);
}
