import type { Command } from "../cli.ts";
import { EXIT } from "../core/exit.ts";
import { DISPATCHING, appendJournal, digest } from "../core/journal.ts";
import { checkGate, readLatch, StoppedError } from "../core/latch.ts";
import { acquireLock, BusyError } from "../core/lock.ts";
import { askHelper, AxError, gate, parseAxRef, provedToolkits, realIo, splitAxRef } from "../seat/ax-seat.ts";
import type { AxIo, AxRef, Capability } from "../seat/ax-seat.ts";

export const name = "ax" as const;
export const summary = "Read and drive the accessibility tree of an application in the seat" as const;

const USAGE = [
  "usage: tandem ax tree --pid PID [--max-depth N] [--json]",
  "       tandem ax find --pid PID [--role ROLE] [--name NAME] [--json]",
  "       tandem ax press <snapshot>:<ref> [--pid PID] [--json]",
  "       tandem ax set-text <snapshot>:<ref> --text TEXT [--pid PID] [--json]",
].join("\n");

type Request =
  | { readonly kind: "tree"; readonly pid: number; readonly maxDepth: number | undefined }
  | { readonly kind: "find"; readonly pid: number; readonly role: string | undefined; readonly name: string | undefined }
  | { readonly kind: "press"; readonly target: AxRef }
  | { readonly kind: "set-text"; readonly target: AxRef; readonly text: string };

export interface AxReply {
  readonly code: number;
  readonly body: Readonly<Record<string, unknown>>;
}

const VALUE_FLAGS = ["--pid", "--max-depth", "--role", "--name", "--text", "--snapshot", "--ref"] as const;
type Flag = (typeof VALUE_FLAGS)[number];
const ALLOWED: Readonly<Record<Request["kind"], readonly Flag[]>> = {
  tree: ["--pid", "--max-depth"],
  find: ["--pid", "--role", "--name"],
  press: ["--pid", "--snapshot", "--ref"],
  "set-text": ["--pid", "--snapshot", "--ref", "--text"],
};

function usage(message: string): AxError {
  return new AxError("usage", EXIT.USAGE, message);
}

function isKind(word: string | undefined): word is Request["kind"] {
  return word !== undefined && word in ALLOWED;
}

function integer(text: string | undefined, flag: string, min: number): number | undefined {
  if (text === undefined) return undefined;
  const value = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(value) || value < min) throw usage(`${flag} must be an integer of at least ${min}`);
  return value;
}

function targetOf(flags: ReadonlyMap<Flag, string>, positional: string | undefined): AxRef {
  const snapshot = flags.get("--snapshot");
  const ref = flags.get("--ref");
  if ((positional === undefined) === (snapshot === undefined || ref === undefined)) {
    throw usage("give either <snapshot>:<ref> or both --snapshot and --ref");
  }
  const target = positional === undefined ? parseAxRef(snapshot ?? "", ref ?? "") : splitAxRef(positional);
  const pid = integer(flags.get("--pid"), "--pid", 2);
  if (pid !== undefined && pid !== target.pid) {
    throw new AxError("stale_ref", EXIT.STALE_TARGET, `snapshot ${target.snapshot} belongs to pid ${target.pid}, not ${pid}`);
  }
  return target;
}

function parse(argv: readonly string[]): Request {
  const at = argv.findIndex((arg) => arg !== "--json");
  const kind = argv[at];
  const rest = argv.slice(at + 1);
  if (!isKind(kind)) throw usage(`unknown ax command: ${kind ?? "(none)"}`);
  const flags = new Map<Flag, string>();
  const positionals: string[] = [];
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index] ?? "";
    if (arg === "--json") continue;
    const flag = VALUE_FLAGS.find((candidate) => candidate === arg);
    if (flag === undefined) {
      if (arg.startsWith("--")) throw usage(`unknown argument: ${arg}`);
      positionals.push(arg);
      continue;
    }
    const value = rest[index + 1];
    // A flag in value position (`--pid --json`) means the value is missing.
    if (value === undefined || value === "--json" || VALUE_FLAGS.some((candidate) => candidate === value)) {
      throw usage(`${flag} needs a value`);
    }
    if (!ALLOWED[kind].includes(flag) || flags.has(flag)) throw usage(`${flag} is not valid here`);
    flags.set(flag, value);
    index += 1;
  }
  const positional = positionals.length === 1 && (kind === "press" || kind === "set-text") ? positionals[0] : undefined;
  if (positionals.length > (positional === undefined ? 0 : 1)) throw usage(`unexpected argument: ${positionals[0]}`);
  switch (kind) {
    case "tree":
    case "find": {
      const pid = integer(flags.get("--pid"), "--pid", 2);
      if (pid === undefined) throw usage("--pid is required");
      return kind === "tree"
        ? { kind, pid, maxDepth: integer(flags.get("--max-depth"), "--max-depth", 0) }
        : { kind, pid, role: flags.get("--role"), name: flags.get("--name") };
    }
    case "press":
      return { kind, target: targetOf(flags, positional) };
    case "set-text": {
      const text = flags.get("--text");
      if (text === undefined) throw usage("--text is required");
      return { kind, target: targetOf(flags, positional), text };
    }
    default: {
      const unreachable: never = kind;
      throw new Error(`unhandled ax command ${String(unreachable)}`);
    }
  }
}

/** A press or a text change: one dispatched unit under the seat lock, with
 * the journal and the stop latch around it (plan convention C7). */
async function mutate(io: AxIo, request: Extract<Request, { target: AxRef }>): Promise<Record<string, unknown>> {
  const tool = `ax.${request.kind}`;
  const start = readLatch();
  if (start.stopped) throw new StoppedError(start, start.epoch);
  const capability: Capability = request.kind === "press" ? "action_ok" : "text_ok";
  const { target } = request;
  const lock = acquireLock("seat", tool);
  try {
    const { seat, con } = await gate(io, tool, target.pid);
    const record = {
      ctl_epoch: start.epoch,
      action_id: crypto.randomUUID(),
      tool,
      target: { con_id: con.con_id, pid: target.pid, snapshot: target.snapshot, ref: target.ref },
      ...(request.kind === "set-text" ? { payload_sha256: digest(request.text).sha256 } : {}),
    };
    appendJournal({ kind: DISPATCHING, ...record });
    try {
      checkGate(start.epoch);
    } catch (e) {
      appendJournal({ kind: "action.not_applied", ...record, outcome: "stopped" });
      throw e;
    }
    const op = request.kind === "press" ? { op: "press" } : { op: "set_text", text: request.text };
    const helperRequest = { ...op, snapshot: target.snapshot, ref: target.ref, pid: target.pid, toolkits: provedToolkits(capability) };
    try {
      const reply = await askHelper(io, seat, helperRequest);
      appendJournal({ kind: "action.applied", ...record });
      return { ...reply, con_id: con.con_id };
    } catch (e) {
      if (!(e instanceof AxError)) throw e;
      // atspi_error and an unreadable reply may come after the dispatch.
      const applied = e.error === "atspi_error" || e.error === "helper_bad_reply" ? "action.unknown" : "action.not_applied";
      appendJournal({ kind: applied, ...record, outcome: e.error });
      if (applied === "action.unknown") throw new AxError("unknown", EXIT.UNKNOWN_EFFECT, e.message);
      throw e;
    }
  } finally {
    lock.release();
  }
}

async function dispatch(io: AxIo, request: Request): Promise<Record<string, unknown>> {
  switch (request.kind) {
    case "tree": {
      const { seat } = await gate(io, "ax.tree", request.pid);
      return askHelper(io, seat, { op: "tree", pid: request.pid, ...(request.maxDepth === undefined ? {} : { max_depth: request.maxDepth }) });
    }
    case "find": {
      const { seat } = await gate(io, "ax.find", request.pid);
      const filters = { ...(request.role === undefined ? {} : { role: request.role }), ...(request.name === undefined ? {} : { name: request.name }) };
      return askHelper(io, seat, { op: "find", pid: request.pid, ...filters });
    }
    case "press":
    case "set-text":
      return mutate(io, request);
    default: {
      const unreachable: never = request;
      throw new Error(`unhandled ax request ${String(unreachable)}`);
    }
  }
}

export async function runAx(argv: readonly string[], io: AxIo = realIo): Promise<AxReply> {
  try {
    return { code: EXIT.OK, body: await dispatch(io, parse(argv)) };
  } catch (e) {
    if (e instanceof AxError) return { code: e.exitCode, body: { ok: false, error: e.error, message: e.message } };
    if (e instanceof StoppedError) return { code: e.exitCode, body: { ok: false, error: "stopped", message: e.message } };
    if (e instanceof BusyError) return { code: e.exitCode, body: { ok: false, error: "busy", message: e.message } };
    throw e;
  }
}

function lines(body: Readonly<Record<string, unknown>>): string {
  const nodes = Array.isArray(body["nodes"]) ? (body["nodes"] as Record<string, unknown>[]) : [];
  if (nodes.length === 0) return JSON.stringify(body);
  const snapshot = String(body["snapshot"]);
  return nodes.map((node) => `${snapshot}:${String(node["ref"])} ${String(node["role"])} ${JSON.stringify(node["name"])}`).join("\n");
}

export async function run(argv: readonly string[]): Promise<number> {
  const { code, body } = await runAx(argv);
  if (argv.includes("--json")) console.log(JSON.stringify({ ...body, ...(code === EXIT.OK ? {} : { code }) }));
  else if (code === EXIT.OK) console.log(lines(body));
  else console.error(code === EXIT.USAGE ? `${String(body["message"])}\n${USAGE}` : String(body["message"]));
  return code;
}

export const command: Command = { name, summary, run };
