import { EXIT } from "../core/exit.ts";
import type { ExitCode } from "../core/exit.ts";

// Why a seat command failed. The code is the short token a caller reads; the
// exit status follows from it.

const EXIT_BY_CODE = {
  seat_unmeasured: EXIT.UNSUPPORTED,
  seat_config_unreadable: EXIT.FAILURE,
  seat_config_changed: EXIT.FAILURE,
  seat_start_failed: EXIT.FAILURE,
  seat_start_timeout: EXIT.TIMEOUT,
  seat_window_misplaced: EXIT.FAILURE,
  seat_not_isolated: EXIT.FAILURE,
  seat_helper_timeout: EXIT.TIMEOUT,
  seat_helper_not_attached: EXIT.FAILURE,
  seat_still_active: EXIT.FAILURE,
  seat_teardown_failed: EXIT.FAILURE,
  seat_call_failed: EXIT.FAILURE,
  seat_call_timeout: EXIT.TIMEOUT,
  seat_bad_reply: EXIT.FAILURE,
} as const satisfies Record<string, ExitCode>;

export type SeatErrorCode = keyof typeof EXIT_BY_CODE;

export class SeatError extends Error {
  readonly exitCode: ExitCode;

  constructor(
    readonly code: SeatErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SeatError";
    this.exitCode = EXIT_BY_CODE[code];
  }
}
