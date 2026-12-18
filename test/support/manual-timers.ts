import type { Schedule } from "../../src/hypr/ipc.ts";

// Timers for tests: nothing fires until the test fires it, so a timeout is
// tested without waiting for one. Pass `schedule` wherever the code under
// test takes a Schedule.

export interface PendingTimer {
  readonly ms: number;
  readonly fire: () => void;
}

export interface ManualTimers {
  readonly schedule: Schedule;
  /** The timers that are set and neither fired by the test nor cancelled. */
  readonly pending: readonly PendingTimer[];
  /** Fires the one pending timer set for `ms`; throws unless there is exactly one. */
  readonly fireOnly: (ms: number) => void;
  /** Resolves once `condition` holds; checked now and whenever a timer is set or cancelled. */
  readonly when: (condition: () => boolean) => Promise<void>;
}

export function manualTimers(): ManualTimers {
  const pending: PendingTimer[] = [];
  const watchers = new Set<() => void>();
  const changed = (): void => {
    for (const watcher of [...watchers]) watcher();
  };
  return {
    pending,
    schedule: (fire, ms) => {
      const entry = { ms, fire };
      pending.push(entry);
      changed();
      return () => {
        const index = pending.indexOf(entry);
        if (index >= 0) pending.splice(index, 1);
        changed();
      };
    },
    fireOnly: (ms) => {
      const due = pending.filter((entry) => entry.ms === ms);
      const [only] = due;
      if (only === undefined || due.length !== 1) {
        throw new Error(`expected one pending ${ms} ms timer, found ${due.length}`);
      }
      only.fire();
    },
    when: (condition) =>
      new Promise((resolve) => {
        const check = (): void => {
          if (!condition()) return;
          watchers.delete(check);
          resolve();
        };
        watchers.add(check);
        check();
      }),
  };
}
