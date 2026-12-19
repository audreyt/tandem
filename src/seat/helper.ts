import { createConnection } from "node:net";
import type { Schedule } from "../hypr/ipc.ts";
import { SeatFault } from "./fault.ts";

// The seat input helper (helpers/seat_input.py) on its control socket: one
// line of JSON per request, one line of JSON per reply. The helper sends a
// reply only after the compositor has processed the request.

export type Button = "left" | "right" | "middle";

export type HelperRequest =
  | { readonly cmd: "move"; readonly x: number; readonly y: number }
  | { readonly cmd: "button"; readonly button: Button; readonly state: "pressed" | "released" }
  | { readonly cmd: "axis"; readonly dy: number }
  | { readonly cmd: "release_all" };

export interface HelperLine {
  readonly sock: string;
  readonly schedule: Schedule;
  readonly boundMs: number;
}

function replyFault(line: string): SeatFault | null {
  let reply: unknown;
  try {
    reply = JSON.parse(line);
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    return new SeatFault("unknown_effect", "the seat input helper answered with a line that is not JSON");
  }
  if (typeof reply !== "object" || reply === null) {
    return new SeatFault("unknown_effect", "the seat input helper answered with something other than an object");
  }
  const { ok, error, message } = reply as Record<string, unknown>;
  if (ok === true) return null;
  return new SeatFault("input_refused", `the seat input helper refused the request: ${String(error)}: ${String(message)}`);
}

/** Sends one request. Resolves once the helper confirmed it; a helper that
 * cannot be reached is `input_unreachable` (nothing was sent), and one that
 * goes away or stays silent after the request went out leaves its effect
 * unknown. */
export function askHelper(line: HelperLine, request: HelperRequest): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(line.sock);
    socket.setEncoding("utf8");
    let connected = false;
    let settled = false;
    let received = "";
    const settle = (fault: SeatFault | null): void => {
      if (settled) return;
      settled = true;
      cancel();
      socket.destroy();
      if (fault === null) resolve();
      else reject(fault);
    };
    const cancel = line.schedule(
      () => settle(new SeatFault("input_timeout", `the seat input helper did not answer within ${line.boundMs} ms`)),
      line.boundMs,
    );
    socket.on("connect", () => {
      connected = true;
      socket.write(`${JSON.stringify(request)}\n`);
    });
    socket.on("data", (chunk: string) => {
      received += chunk;
      const end = received.indexOf("\n");
      if (end >= 0) settle(replyFault(received.slice(0, end)));
    });
    socket.on("error", (error) => {
      const code = connected ? "unknown_effect" : "input_unreachable";
      settle(new SeatFault(code, `the seat input helper on ${line.sock}: ${error.message}`));
    });
    socket.on("close", () => settle(new SeatFault("unknown_effect", "the seat input helper closed the connection without an answer")));
  });
}
