// Exit code table (plan convention C3).
// Codes 11 and 12 are used by the live-QA guard alone (see test/live/guard.sh,
// todo 2); they are declared here so every consumer shares one table.
export const EXIT = {
  OK: 0,
  FAILURE: 1,
  USAGE: 2,
  TIMEOUT: 3,
  REFUSED: 4,
  STALE_TARGET: 5,
  STOPPED: 6,
  UNSUPPORTED: 7,
  BUSY: 8,
  UNKNOWN_EFFECT: 9,
  BLOCKED: 10,
  INCONCLUSIVE: 11,
  GUARD_FAIL: 12,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];
