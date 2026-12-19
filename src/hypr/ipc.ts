import { readdirSync, statSync } from "node:fs";
import { connect } from "node:net";
import type { Socket } from "node:net";
import { join } from "node:path";
import { EXIT } from "../core/exit.ts";
import type { ExitCode } from "../core/exit.ts";

// Client for the compositor's two sockets under
// <XDG_RUNTIME_DIR>/hypr/<instance>/. A request is one connection: the
// request `<flags>/<command>` is written once and the reply is everything up
// to the end of the stream. Nothing here starts another program.

const EXIT_BY_CODE = {
  no_runtime_dir: EXIT.UNSUPPORTED,
  no_instance: EXIT.UNSUPPORTED,
  ambiguous_instance: EXIT.USAGE,
  invalid_instance: EXIT.USAGE,
  unreachable: EXIT.UNSUPPORTED,
  unsupported: EXIT.UNSUPPORTED,
  io: EXIT.FAILURE,
  bad_reply: EXIT.FAILURE,
  invalid_lua: EXIT.FAILURE,
  unasserted_action: EXIT.FAILURE,
  dispatch_rejected: EXIT.FAILURE,
  closed: EXIT.FAILURE,
  aborted: EXIT.FAILURE,
  timeout: EXIT.TIMEOUT,
  unknown_effect: EXIT.UNKNOWN_EFFECT,
} as const satisfies Record<string, ExitCode>;

export type HyprErrorCode = keyof typeof EXIT_BY_CODE;

export class HyprError extends Error {
  readonly exitCode: ExitCode;

  constructor(
    readonly code: HyprErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "HyprError";
    this.exitCode = EXIT_BY_CODE[code];
  }
}

export interface HyprInstance {
  readonly signature: string;
  /** <XDG_RUNTIME_DIR>/hypr/<signature> */
  readonly dir: string;
}

/** Starts a timer and returns the function that cancels it. */
export type Schedule = (callback: () => void, ms: number) => () => void;

export const realSchedule: Schedule = (callback, ms) => {
  const timer = setTimeout(callback, ms);
  return () => clearTimeout(timer);
};

export interface IpcOptions {
  readonly instance?: HyprInstance;
  readonly schedule?: Schedule;
}

// A signature becomes one path component.
const SIGNATURE = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

/** The compositor instance to talk to: $HYPRLAND_INSTANCE_SIGNATURE, or the
 * only directory under <XDG_RUNTIME_DIR>/hypr that holds a request socket.
 * A directory without one is left over from a compositor that has exited
 * and is not an instance. Several instances without the variable is an
 * error; none is picked. */
export function resolveInstance(env: Readonly<Record<string, string | undefined>> = process.env): HyprInstance {
  const runtime = env["XDG_RUNTIME_DIR"];
  if (runtime === undefined || runtime === "") {
    throw new HyprError("no_runtime_dir", "XDG_RUNTIME_DIR is not set, so no compositor socket can be found");
  }
  const root = join(runtime, "hypr");
  const named = env["HYPRLAND_INSTANCE_SIGNATURE"];
  if (named !== undefined && named !== "") {
    if (!SIGNATURE.test(named)) {
      throw new HyprError("invalid_instance", "HYPRLAND_INSTANCE_SIGNATURE is not a plain instance name");
    }
    return { signature: named, dir: join(root, named) };
  }
  const present = instanceDirs(root);
  const [only] = present;
  if (only === undefined) throw new HyprError("no_instance", `no compositor instance under ${root}`);
  if (present.length > 1) {
    throw new HyprError(
      "ambiguous_instance",
      `${present.length} compositor instances under ${root} (${present.join(", ")}); set HYPRLAND_INSTANCE_SIGNATURE to choose one`,
    );
  }
  return { signature: only, dir: join(root, only) };
}

function instanceDirs(root: string): string[] {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  return entries
    .filter((entry) => entry.isDirectory() && isSocket(join(root, entry.name, ".socket.sock")))
    .map((entry) => entry.name)
    .sort();
}

function isSocket(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isSocket() ?? false;
}

function connectTo(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    const refuse = (e: Error): void => {
      reject(new HyprError("unreachable", `cannot connect to the compositor socket ${path}: ${e.message}`));
    };
    socket.once("error", refuse);
    socket.once("connect", () => {
      socket.off("error", refuse);
      resolve(socket);
    });
  });
}

/** A connection to the event socket. It only ever sends lines to us. */
export function connectEvents(instance: HyprInstance): Promise<Socket> {
  return connectTo(join(instance.dir, ".socket2.sock"));
}

// The bound hyprctl itself puts on a reply.
const REQUEST_BOUND_MS = 5000;

async function request(command: string, options: IpcOptions): Promise<string> {
  const socket = await connectTo(join((options.instance ?? resolveInstance()).dir, ".socket.sock"));
  return new Promise((resolve, reject) => {
    let reply = "";
    const settle = (outcome: string | HyprError): void => {
      cancel();
      socket.destroy();
      if (typeof outcome === "string") resolve(outcome);
      else reject(outcome);
    };
    const cancel = (options.schedule ?? realSchedule)(
      () => settle(new HyprError("timeout", `the compositor did not reply within ${REQUEST_BOUND_MS} ms`)),
      REQUEST_BOUND_MS,
    );
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      reply += chunk;
    });
    socket.once("end", () => settle(reply));
    socket.once("error", (e) => settle(new HyprError("io", `the compositor request failed: ${e.message}`)));
    socket.once("close", () => settle(new HyprError("io", "the compositor closed the request before replying")));
    // One write: the compositor reads a request as the bytes that are there.
    socket.write(command);
  });
}

export const JSON_QUERIES = ["clients", "activewindow", "monitors", "layers", "binds", "configerrors", "version"] as const;
export type JsonQuery = (typeof JSON_QUERIES)[number];

/** One read-only query, answered as parsed JSON. */
export async function queryJson(query: JsonQuery, options: IpcOptions = {}): Promise<unknown> {
  const reply = await request(`j/${query}`, options);
  try {
    const parsed: unknown = JSON.parse(reply);
    return parsed;
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    throw new HyprError("bad_reply", `the compositor's ${query} reply is not JSON: ${e.message}`);
  }
}

declare const guarded: unique symbol;

/** A dispatch expression that passed the check in dispatch.ts: it reaches
 * no window action unless the target assertion runs first, in the same
 * compositor call. Only dispatch.ts makes one. */
export type GuardedExpression = string & { readonly [guarded]: true };

export type DispatchReply = { readonly ok: true } | { readonly ok: false; readonly error: string };

/** Sends one dispatch. The reply only says whether the expression was
 * evaluated without raising; results travel through dispatch.ts. */
export async function dispatch(expression: GuardedExpression, options: IpcOptions = {}): Promise<DispatchReply> {
  const reply = (await request(`/dispatch ${expression}`, options)).trim();
  return reply === "ok" ? { ok: true } : { ok: false, error: reply };
}
