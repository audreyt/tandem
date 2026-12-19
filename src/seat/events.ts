import { createConnection } from "node:net";
import type { Schedule } from "../hypr/ipc.ts";
import { SeatFault } from "./fault.ts";
import { CALL_BOUND_MS } from "./system.ts";

// sway's window events, read from its IPC socket. The seat spike measured
// that `swaymsg -t subscribe` prints nothing once a subscription is
// accepted, so only the socket itself shows when events have begun to flow:
// this subscribes there and resolves after sway's reply, which is what lets
// a caller trigger a window only once it cannot miss the event. A message is
// "i3-ipc", then payload length and type as 32-bit integers in the host's
// byte order, then the payload.

const MAGIC = Buffer.from("i3-ipc", "ascii");
const HEADER_BYTES = MAGIC.length + 8;
const SUBSCRIBE = 2;

export interface WindowEvents {
  /** The first event since the subscription began that `pick` accepts, or
   * null when none has arrived within `boundMs`. */
  next(pick: (event: unknown) => boolean, boundMs: number): Promise<unknown | null>;
  close(): void;
}

function message(type: number, payload: string): Buffer {
  const body = Buffer.from(payload, "utf8");
  return Buffer.concat([MAGIC, Buffer.from(new Uint32Array([body.length, type]).buffer), body]);
}

function isSuccess(type: number, reply: unknown): boolean {
  return type === SUBSCRIBE && typeof reply === "object" && reply !== null && (reply as Record<string, unknown>)["success"] === true;
}

export function subscribeWindows(sock: string, schedule: Schedule): Promise<WindowEvents> {
  return new Promise((ready, refuse) => {
    const socket = createConnection(sock);
    const events: unknown[] = [];
    const waiting = new Set<() => void>();
    let pending = Buffer.alloc(0);
    let subscribed = false;
    let failure: SeatFault | null = null;
    const fail = (fault: SeatFault): void => {
      failure ??= fault;
      cancelSubscribe();
      socket.destroy();
      if (!subscribed) refuse(fault);
      for (const wake of [...waiting]) wake();
    };
    const cancelSubscribe = schedule(
      () => fail(new SeatFault("events_failed", `sway did not accept a window subscription within ${CALL_BOUND_MS} ms`)),
      CALL_BOUND_MS,
    );
    const take = (type: number, body: string): void => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch (e) {
        if (!(e instanceof SyntaxError)) throw e;
        return fail(new SeatFault("events_failed", "sway sent a message that is not JSON"));
      }
      if (subscribed) {
        events.push(parsed);
        for (const wake of [...waiting]) wake();
        return;
      }
      if (!isSuccess(type, parsed)) return fail(new SeatFault("events_failed", `sway refused the window subscription: ${body}`));
      subscribed = true;
      cancelSubscribe();
      ready({
        next: (pick, boundMs) =>
          new Promise((resolve, reject) => {
            const check = (): void => {
              const found = events.find(pick);
              if (found === undefined && failure === null) return;
              cancel();
              waiting.delete(check);
              if (found !== undefined) resolve(found);
              else if (failure !== null) reject(failure);
            };
            const cancel = schedule(() => {
              waiting.delete(check);
              resolve(null);
            }, boundMs);
            waiting.add(check);
            check();
          }),
        close: () => socket.destroy(),
      });
    };
    socket.on("connect", () => socket.write(message(SUBSCRIBE, '["window"]')));
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= HEADER_BYTES) {
        const [length = 0, type = 0] = new Uint32Array(new Uint8Array(pending.subarray(MAGIC.length, HEADER_BYTES)).buffer);
        if (pending.length < HEADER_BYTES + length) return;
        const body = pending.subarray(HEADER_BYTES, HEADER_BYTES + length).toString("utf8");
        pending = pending.subarray(HEADER_BYTES + length);
        take(type, body);
      }
    });
    socket.on("error", (error) => fail(new SeatFault("events_failed", `sway's socket ${sock}: ${error.message}`)));
    socket.on("close", () => fail(new SeatFault("events_failed", "sway closed its event socket")));
  });
}
