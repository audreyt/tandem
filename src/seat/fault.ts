import { EXIT } from "../core/exit.ts";
import type { ExitCode } from "../core/exit.ts";

// Why a command that drives the seat stopped. The code is the short token a
// caller reads; the exit status follows from it (convention C3).

const EXIT_BY_CODE = {
  seat_down: EXIT.UNSUPPORTED,
  outside_output: EXIT.USAGE,
  stale_target: EXIT.STALE_TARGET,
  policy_denied: EXIT.REFUSED,
  unknown_effect: EXIT.UNKNOWN_EFFECT,
  input_refused: EXIT.FAILURE,
  input_unreachable: EXIT.UNSUPPORTED,
  input_timeout: EXIT.TIMEOUT,
  events_failed: EXIT.FAILURE,
  open_failed: EXIT.FAILURE,
  open_timeout: EXIT.TIMEOUT,
  capture_failed: EXIT.FAILURE,
} as const satisfies Record<string, ExitCode>;

export type SeatFaultCode = keyof typeof EXIT_BY_CODE;

export class SeatFault extends Error {
  readonly exitCode: ExitCode;

  constructor(
    readonly code: SeatFaultCode,
    message: string,
  ) {
    super(message);
    this.name = "SeatFault";
    this.exitCode = EXIT_BY_CODE[code];
  }
}
