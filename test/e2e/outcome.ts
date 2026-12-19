// How an approval scenario fails: one short code a caller can match on, and
// a message for the person reading stderr. Every wait of a scenario is
// bounded through `within`, so a missing event ends the scenario with a code
// instead of hanging it.

export const FAIL_CODES = [
  "usage",
  "fixture",
  "owner_call",
  "not_handed",
  "busy",
  "no_pending",
  "no_approval_layer",
  "close_exit",
  "close_hung",
  "bad_output",
  "window_state",
  "journal",
  "status",
  "shell",
  "decision_written",
  "no_carry",
  "approval_layer",
  "approval_requested",
  "marker",
  "cleanup",
  "guard",
  "crash",
] as const;

export type FailCode = (typeof FAIL_CODES)[number];

export class E2eError extends Error {
  constructor(
    readonly code: FailCode,
    message: string,
  ) {
    super(message);
    this.name = "E2eError";
  }
}

export function describe(e: unknown): string {
  return e instanceof Error ? `${e.name}: ${e.message}` : String(e);
}

/** A scenario failure for anything thrown: an E2eError keeps its code, any
 * other error is a crash of the scenario itself. */
export function asFailure(e: unknown): E2eError {
  return e instanceof E2eError ? e : new E2eError("crash", describe(e));
}

/** `work`, or an E2eError with `code` once `ms` passed without it. */
export function within<T>(work: Promise<T>, ms: number, code: FailCode, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new E2eError(code, `${what} did not happen within ${ms} ms`)), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}
