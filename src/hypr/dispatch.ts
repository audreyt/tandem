import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ensureDir, ensureRuntimeDir, runtimeDir } from "../core/paths.ts";
import type { WindowRef } from "../core/target.ts";
import { loadHyprDecision } from "./decision.ts";
import { HyprError, dispatch, resolveInstance } from "./ipc.ts";
import type { DispatchReply, GuardedExpression, IpcOptions } from "./ipc.ts";

// Work that runs inside the compositor. One dispatched expression does the
// work under pcall, writes what happened to a file, and returns a harmless
// dispatcher. Whether the work ran, raised or found its target stale is read
// from that file, never from the text of the compositor's reply.
//
// A Lua body is program text written in this repository. Data reaches Lua
// only as a number through luaInteger or as a string through
// escapeLuaString; there is no other way to put a value into Lua.

/** The one function that turns a string into Lua source: a double-quoted
 * literal of printable ASCII. Every other byte of the UTF-8 form, and the
 * quote and the backslash, is written as an escape, so the literal cannot
 * end early and reads back as exactly the bytes that went in. */
export function escapeLuaString(value: string): string {
  let out = '"';
  for (const byte of Buffer.from(value, "utf8")) {
    if (byte === 0x22 || byte === 0x5c) out += `\\${String.fromCharCode(byte)}`;
    else if (byte < 0x20 || byte > 0x7e) out += `\\${String(byte).padStart(3, "0")}`;
    else out += String.fromCharCode(byte);
  }
  return `${out}"`;
}

export function luaInteger(value: number): string {
  if (!Number.isSafeInteger(value)) throw new HyprError("invalid_lua", `not an integer: ${value}`);
  return String(value);
}

const STALE = "__tandem_stale";

/** Lua that finds the window by stable id and compares pid and initial
 * class. On a match the window is the local `target`; otherwise the work
 * ends here and reports stale, so nothing after it acts. */
export function targetAssertLua(ref: WindowRef): string {
  return (
    `local target = nil ` +
    `for _, candidate in ipairs(hl.get_windows()) do ` +
    `if tostring(candidate.stable_id) == ${escapeLuaString(ref.stable_id)} then target = candidate break end end ` +
    `if target == nil or target.pid ~= ${luaInteger(ref.fingerprint.pid)} ` +
    `or target.initial_class ~= ${escapeLuaString(ref.fingerprint.initial_class)} then return ${STALE} end`
  );
}

export interface CompositorRequest {
  /** Whether the value the body returns is read back. */
  readonly result: boolean;
  /** The window the body acts on. Its assertion runs first, in the same call. */
  readonly target?: WindowRef;
}

export type CompositorValue = string | number | boolean | null;

export type CompositorResult =
  | { readonly status: "ok"; readonly value: CompositorValue }
  | { readonly status: "stale" }
  | { readonly status: "error"; readonly message: string };

// The dispatchers that act on no window. Any other use of the dispatcher
// table, and anything that can reach it out of sight (indexing `hl` by a
// computed key, loading code), counts as a window action. The check reads
// code only: string literals are blanked first.
const LITERAL = /"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'/g;
const TARGETLESS = /\bhl\.dsp\.(?:exec_cmd|event|no_op)\b/g;
const WINDOW_ACTION = /\bdsp\b|\bhl\s*\[|\b(?:load|loadstring|dofile|require)\b/;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

function actsOnWindows(lua: string): boolean {
  return WINDOW_ACTION.test(lua.replace(LITERAL, '""').replace(TARGETLESS, ""));
}

// The only place a GuardedExpression is made.
function guard(expression: string, body: string, target: WindowRef | undefined): GuardedExpression {
  if (CONTROL_CHARACTER.test(body)) {
    throw new HyprError("invalid_lua", "Lua for the compositor must be one line with no control character");
  }
  if (target === undefined && actsOnWindows(body)) {
    throw new HyprError("unasserted_action", "refusing to dispatch a window action without a target assertion");
  }
  return expression as GuardedExpression;
}

/** A bare dispatcher expression that acts on no window, such as an event. */
export function targetlessExpression(lua: string): GuardedExpression {
  return guard(lua, lua, undefined);
}

const REPORT_VALUE =
  `local kind = type(__tandem_value) ` +
  `if kind == "string" or kind == "number" or kind == "boolean" or kind == "nil" ` +
  `then __tandem_out:write("ok ", kind, "\\n", tostring(__tandem_value)) ` +
  `else __tandem_out:write("error\\n", "unsupported result type ", kind) end`;

// The result file is opened before the work: when it cannot be opened the
// work does not run, so a missing file always means nothing happened.
export function buildExpression(luaBody: string, request: CompositorRequest, resultPath: string): GuardedExpression {
  const work = request.target === undefined ? luaBody : `${targetAssertLua(request.target)} ${luaBody}`;
  return guard(
    `(function() local __tandem_out = io.open(${escapeLuaString(resultPath)}, "w") ` +
      `if __tandem_out == nil then error("tandem: cannot open the result file") end ` +
      `local ${STALE} = {} ` +
      `local __tandem_ok, __tandem_value = pcall(function() ${work} end) ` +
      `if not __tandem_ok then __tandem_out:write("error\\n", tostring(__tandem_value)) ` +
      `elseif __tandem_value == ${STALE} then __tandem_out:write("stale\\n") ` +
      `else ${request.result ? REPORT_VALUE : `__tandem_out:write("ok nil\\n")`} end ` +
      `__tandem_out:close() return hl.dsp.exec_cmd("true") end)()`,
    luaBody,
    request.target,
  );
}

function parseResult(text: string): CompositorResult | null {
  const split = text.indexOf("\n");
  if (split < 0) return null;
  const payload = text.slice(split + 1);
  switch (text.slice(0, split)) {
    case "stale":
      return { status: "stale" };
    case "error":
      return { status: "error", message: payload };
    case "ok nil":
      return { status: "ok", value: null };
    case "ok string":
      return { status: "ok", value: payload };
    case "ok boolean":
      return { status: "ok", value: payload === "true" };
    case "ok number": {
      const value = Number(payload);
      return Number.isFinite(value) ? { status: "ok", value } : { status: "error", message: `not a finite number: ${payload}` };
    }
    default:
      return null;
  }
}

function readResult(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/** Runs `luaBody` inside the compositor in one call. With `target` the
 * assertion and the body are that one call, and a reference from another
 * instance is stale without anything being sent. A body that raises is an
 * `error` result. This throws only when the call itself went wrong:
 * `dispatch_rejected` when the work did not run, `unknown_effect` (exit 9)
 * when it cannot be told whether it ran. */
export async function runInCompositor(
  luaBody: string,
  request: CompositorRequest,
  options: IpcOptions = {},
): Promise<CompositorResult> {
  const decision = loadHyprDecision();
  if (!decision.expr_dispatch || decision.result_channel !== "file") {
    throw new HyprError(
      "unsupported",
      `in-compositor execution needs expression dispatch and the file result channel (measured: ${decision.result_channel})`,
    );
  }
  const instance = options.instance ?? resolveInstance();
  if (request.target !== undefined && request.target.instance !== instance.signature) return { status: "stale" };
  const path = join(runtimeDir(), "dispatch", `${crypto.randomUUID()}.out`);
  const expression = buildExpression(luaBody, request, path);
  ensureDir(join(ensureRuntimeDir(), "dispatch"));
  try {
    let reply: DispatchReply | HyprError;
    try {
      reply = await dispatch(expression, { ...options, instance });
    } catch (e) {
      if (!(e instanceof HyprError)) throw e;
      reply = e;
    }
    const text = readResult(path);
    const result = text === null ? null : parseResult(text);
    if (result !== null) return result;
    if (reply instanceof HyprError && reply.code === "unreachable") throw reply;
    if (text === null && !(reply instanceof HyprError) && !reply.ok) {
      throw new HyprError("dispatch_rejected", `the compositor rejected the expression: ${reply.error}`);
    }
    throw new HyprError("unknown_effect", "the compositor call left no readable result; its effect is unknown");
  } finally {
    rmSync(path, { force: true });
  }
}
