import { realSchedule } from "../../hypr/ipc.ts";
import { SeatFault } from "../../seat/fault.ts";
import { askHelper } from "../../seat/helper.ts";
import { seatPaths } from "../../seat/status.ts";

// On stop, the seat's virtual pointer lets go of every button it holds. A
// seat that is down has no helper to ask and nothing held, so that is no
// failure.

/** The stop budget (IS-4) bounds the wait for the helper's answer. */
export const STOP_BOUND_MS = 300;

export async function releaseSeatInput(sock: string, boundMs: number = STOP_BOUND_MS): Promise<void> {
  try {
    await askHelper({ sock, schedule: realSchedule, boundMs }, { cmd: "release_all" });
  } catch (e) {
    if (e instanceof SeatFault && e.code === "input_unreachable") return;
    throw e;
  }
}

export const name = "seat";

export function run(): Promise<void> {
  return releaseSeatInput(seatPaths().inputSock);
}
