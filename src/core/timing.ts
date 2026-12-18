import { dlopen } from "bun:ffi";

// Timing record for one action. Every stamp is a reading of one system-wide
// monotonic clock in nanoseconds, kept as a decimal string so JSON never
// rounds it. Deltas are computed from these stamps only, never from wall
// time, so a clock step or an NTP slew cannot bend them.

export const STAMP_NAMES = [
  "t_intent",
  "t_understood",
  "t_verify",
  "t_gate",
  "t_dispatch_call",
  "t_dispatch_return",
  "t_effect_observed",
] as const;

export type StampName = (typeof STAMP_NAMES)[number];

export type MonotonicClock = () => bigint;

// A remote call records how long it took as seen from here, and nothing
// else: the remote machine's clock is never compared with ours.
export interface RemoteCall {
  readonly host_label: string;
  readonly rtt_ms: number;
}

export type TimingRecord = {
  readonly [K in StampName]?: string;
} & { readonly remote?: readonly RemoteCall[] };

export interface TimingDeltas {
  readonly heard_to_understood_ms: number | null;
  readonly understood_to_dispatched_ms: number | null;
  readonly dispatched_to_effect_ms: number | null;
}

const CLOCK_MONOTONIC = 1;
const libc = dlopen("libc.so.6", {
  clock_gettime: { args: ["i32", "ptr"], returns: "i32" },
});
const timespec = new BigInt64Array(2);

// CLOCK_MONOTONIC, shared by every process on the machine. Bun's
// process.hrtime.bigint() counts from the start of the calling process, so
// it cannot order records written by different processes.
export function monotonicNs(): bigint {
  if (libc.symbols.clock_gettime(CLOCK_MONOTONIC, timespec) !== 0) {
    throw new Error("clock_gettime(CLOCK_MONOTONIC) failed");
  }
  return (timespec[0] ?? 0n) * 1_000_000_000n + (timespec[1] ?? 0n);
}

export function toMonoNs(value: bigint | number): bigint {
  if (typeof value === "number" && !Number.isSafeInteger(value)) {
    throw new RangeError(`monotonic stamp is not a safe integer: ${value}`);
  }
  const ns = BigInt(value);
  if (ns < 0n) throw new RangeError(`monotonic stamp is negative: ${ns}`);
  return ns;
}

export interface Timing {
  /** Reads the clock now and records it under `name`. */
  stamp(name: StampName): bigint;
  /** Records a stamp that was read elsewhere. */
  set(name: StampName, value: bigint | number): void;
  /** Records the duration of one remote call. */
  remote(hostLabel: string, rttMs: number): void;
  record(): TimingRecord;
}

export function createTiming(clock: MonotonicClock = monotonicNs): Timing {
  const stamps = new Map<StampName, string>();
  const remotes: RemoteCall[] = [];
  return {
    stamp(name) {
      const ns = toMonoNs(clock());
      stamps.set(name, ns.toString());
      return ns;
    },
    set(name, value) {
      stamps.set(name, toMonoNs(value).toString());
    },
    remote(hostLabel, rttMs) {
      if (!Number.isFinite(rttMs) || rttMs < 0) {
        throw new RangeError(`rtt_ms is not a non-negative number: ${rttMs}`);
      }
      remotes.push({ host_label: hostLabel, rtt_ms: rttMs });
    },
    record() {
      return {
        ...Object.fromEntries(stamps),
        ...(remotes.length > 0 ? { remote: [...remotes] } : {}),
      };
    },
  };
}

/** Later records win, so a terminal record can add `t_effect_observed`. */
export function mergeTiming(records: readonly TimingRecord[]): TimingRecord {
  const remote = records.flatMap((record) => record.remote ?? []);
  return {
    ...Object.assign({}, ...records),
    ...(remote.length > 0 ? { remote } : {}),
  };
}

const NS_PER_MS = 1_000_000n;

function deltaMs(record: TimingRecord, from: StampName, to: StampName): number | null {
  const start = record[from];
  const end = record[to];
  if (start === undefined || end === undefined) return null;
  const ns = BigInt(end) - BigInt(start);
  return Number(ns / NS_PER_MS) + Number(ns % NS_PER_MS) / Number(NS_PER_MS);
}

export function heardToUnderstoodMs(record: TimingRecord): number | null {
  return deltaMs(record, "t_intent", "t_understood");
}

export function understoodToDispatchedMs(record: TimingRecord): number | null {
  return deltaMs(record, "t_understood", "t_dispatch_call");
}

export function dispatchedToEffectMs(record: TimingRecord): number | null {
  return deltaMs(record, "t_dispatch_call", "t_effect_observed");
}

export function timingDeltas(record: TimingRecord): TimingDeltas {
  return {
    heard_to_understood_ms: heardToUnderstoodMs(record),
    understood_to_dispatched_ms: understoodToDispatchedMs(record),
    dispatched_to_effect_ms: dispatchedToEffectMs(record),
  };
}
