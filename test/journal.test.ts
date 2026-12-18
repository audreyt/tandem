import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { actionRows } from "../src/commands/replay.ts";
import {
  JournalError,
  MAX_LINE_BYTES,
  TERMINAL_KINDS,
  appendJournal,
  digest,
  journalDir,
  pendingUnknown,
  readJournal,
  readJournalFile,
} from "../src/core/journal.ts";
import type { BadLine, JournalEvent } from "../src/core/journal.ts";
import { createTiming, timingDeltas } from "../src/core/timing.ts";

const repoRoot = join(import.meta.dir, "..");
const journalModule = join(repoRoot, "src", "core", "journal.ts");
const fixture = join(import.meta.dir, "fixtures", "journal", "truncated.ndjson");

let stateRoot = "";
let savedStateDir: string | undefined;

beforeEach(() => {
  savedStateDir = process.env["TANDEM_STATE_DIR"];
  stateRoot = mkdtempSync(join(tmpdir(), "tandem-journal-"));
  process.env["TANDEM_STATE_DIR"] = stateRoot;
});

afterEach(() => {
  if (savedStateDir === undefined) delete process.env["TANDEM_STATE_DIR"];
  else process.env["TANDEM_STATE_DIR"] = savedStateDir;
  rmSync(stateRoot, { recursive: true, force: true });
});

function clockFrom(values: readonly bigint[]): () => bigint {
  let index = 0;
  return () => {
    const value = values[index];
    if (value === undefined) throw new Error("fake clock ran out of values");
    index += 1;
    return value;
  };
}

describe("append", () => {
  test("20 processes appending 50 lines each give 1000 whole lines in (t_mono_ns, pid) order", async () => {
    const writers = 20;
    const perWriter = 50;
    const code = `
      import { appendJournal } from ${JSON.stringify(journalModule)};
      for (let i = 0; i < ${perWriter}; i += 1) {
        appendJournal({ kind: "test.line", ctl_epoch: 0, action_id: process.pid + ":" + i, tool: "w".repeat(300) });
      }`;
    const children = Array.from({ length: writers }, () =>
      Bun.spawn(["bun", "-e", code], { env: { ...process.env, TANDEM_STATE_DIR: stateRoot }, stderr: "pipe" }),
    );
    const exits = await Promise.all(children.map((child) => child.exited));
    expect(exits).toEqual(Array.from({ length: writers }, () => 0));

    const rawLines = readdirSync(journalDir())
      .flatMap((name) => readFileSync(join(journalDir(), name), "utf8").split("\n"))
      .filter((line) => line !== "");
    expect(rawLines.length).toBe(writers * perWriter);
    for (const line of rawLines) expect(() => JSON.parse(line)).not.toThrow();

    const bad: BadLine[] = [];
    const records = readJournal((line) => bad.push(line));
    expect(bad).toEqual([]);
    expect(records.length).toBe(writers * perWriter);
    expect(new Set(records.map((record) => record.action_id)).size).toBe(writers * perWriter);
    expect(new Set(records.map((record) => record.pid)).size).toBe(writers);

    const nextIndex = new Map<number, number>();
    records.forEach((record, position) => {
      const previous = records[position - 1];
      if (previous !== undefined) {
        const earlier = BigInt(previous.t_mono_ns);
        const later = BigInt(record.t_mono_ns);
        expect(earlier < later || (earlier === later && previous.pid <= record.pid)).toBe(true);
      }
      const expected = nextIndex.get(record.pid) ?? 0;
      expect(record.action_id).toBe(`${record.pid}:${expected}`);
      nextIndex.set(record.pid, expected + 1);
    });
  });

  test("journal directory is 0700 and the file 0600", () => {
    appendJournal({ kind: "test.line", ctl_epoch: 0 });
    expect(statSync(journalDir()).mode & 0o777).toBe(0o700);
    const [name] = readdirSync(journalDir());
    expect(statSync(join(journalDir(), name ?? "")).mode & 0o777).toBe(0o600);
  });

  test("a line of exactly 4096 bytes is written and 4097 bytes is rejected", () => {
    const clocks = { mono: () => 1n, wall: () => new Date("2026-12-18T00:00:00.000Z") };
    const base = appendJournal({ kind: "test.size", ctl_epoch: 0, tool: "" }, clocks);
    const overhead = Buffer.byteLength(`${JSON.stringify(base)}\n`, "utf8");
    const file = join(journalDir(), "2026-12-18.ndjson");

    appendJournal({ kind: "test.size", ctl_epoch: 0, tool: "x".repeat(MAX_LINE_BYTES - overhead) }, clocks);
    expect(statSync(file).size).toBe(overhead + MAX_LINE_BYTES);

    let thrown: unknown;
    try {
      appendJournal({ kind: "test.size", ctl_epoch: 0, tool: "x".repeat(MAX_LINE_BYTES - overhead + 1) }, clocks);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(JournalError);
    expect((thrown as JournalError).code).toBe("line_too_large");
    expect(statSync(file).size).toBe(overhead + MAX_LINE_BYTES);
  });

  test("multi-byte text counts in bytes, not characters", () => {
    const tool = "字".repeat(1400);
    expect(tool.length).toBeLessThan(MAX_LINE_BYTES);
    expect(() => appendJournal({ kind: "test.size", ctl_epoch: 0, tool })).toThrow(JournalError);
    expect(existsSync(journalDir()) ? readdirSync(journalDir()) : []).toEqual([]);
  });

  test("fields that would carry raw text are rejected and nothing is written", () => {
    const withTitle = { kind: "test.line", ctl_epoch: 0, title: "private window" };
    const withTranscript = { kind: "test.line", ctl_epoch: 0, target: { transcript_text: "hello" } };
    for (const event of [withTitle, withTranscript] as readonly JournalEvent[]) {
      let thrown: unknown;
      try {
        appendJournal(event);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(JournalError);
      expect((thrown as JournalError).code).toBe("forbidden_field");
    }
    expect(readJournal()).toEqual([]);
  });

  test("digest gives the sha256 and length that stand in for text", () => {
    expect(digest("abc")).toEqual({
      sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
      length: 3,
    });
  });
});

describe("pendingUnknown", () => {
  test("a dispatching record is pending until any terminal record follows it", () => {
    TERMINAL_KINDS.forEach((terminal, index) => {
      const actionId = `act-${index}`;
      appendJournal({ kind: "action.dispatching", ctl_epoch: 0, action_id: actionId });
      expect(pendingUnknown().map((record) => record.action_id)).toEqual([actionId]);
      appendJournal({ kind: terminal, ctl_epoch: 0, action_id: actionId });
      expect(pendingUnknown()).toEqual([]);
    });
  });

  test("a terminal record for another action leaves the first one pending", () => {
    appendJournal({ kind: "action.dispatching", ctl_epoch: 0, action_id: "act-open" });
    appendJournal({ kind: "action.dispatching", ctl_epoch: 0, action_id: "act-closed" });
    appendJournal({ kind: "action.applied", ctl_epoch: 0, action_id: "act-closed" });
    const pending = pendingUnknown();
    expect(pending.map((record) => record.action_id)).toEqual(["act-open"]);
    expect(pending[0]?.kind).toBe("action.dispatching");
  });
});

describe("replay deltas", () => {
  // 2^53 + 1 ns: a stamp that a JavaScript number cannot hold exactly.
  const base = 9_007_199_254_740_993n;
  const stamps = [base, base + 120_500_000n, base + 123_750_000n, base + 199_875_000n] as const;

  test("deltas come from the injected monotonic clock, exactly", () => {
    const timing = createTiming(clockFrom(stamps));
    timing.stamp("t_intent");
    timing.stamp("t_understood");
    timing.stamp("t_dispatch_call");
    timing.stamp("t_effect_observed");
    expect(timing.record().t_intent).toBe("9007199254740993");
    expect(timingDeltas(timing.record())).toEqual({
      heard_to_understood_ms: 120.5,
      understood_to_dispatched_ms: 3.25,
      dispatched_to_effect_ms: 76.125,
    });
  });

  test("a missing stamp gives null and numbers are accepted as stamps", () => {
    const timing = createTiming();
    timing.set("t_intent", 1_000_000);
    timing.set("t_understood", 3_500_000n);
    expect(timingDeltas(timing.record())).toEqual({
      heard_to_understood_ms: 2.5,
      understood_to_dispatched_ms: null,
      dispatched_to_effect_ms: null,
    });
    expect(() => timing.set("t_gate", 1.5)).toThrow(RangeError);
  });

  test("a wall clock that jumps backwards changes neither the order nor the deltas", () => {
    const before = createTiming(clockFrom(stamps.slice(0, 3)));
    before.stamp("t_intent");
    before.stamp("t_understood");
    before.stamp("t_dispatch_call");
    const after = createTiming(clockFrom(stamps.slice(3)));
    after.stamp("t_effect_observed");
    const ids = { ctl_epoch: 0, action_id: "act-1", task_id: "task-1", tool: "key" };
    appendJournal(
      { ...ids, kind: "action.dispatching", timing: before.record() },
      { mono: () => stamps[2], wall: () => new Date("2026-12-18T10:00:00.000Z") },
    );
    appendJournal(
      { ...ids, kind: "action.applied", timing: after.record() },
      { mono: () => stamps[3], wall: () => new Date("2020-01-01T00:00:00.000Z") },
    );

    const records = readJournal();
    expect(records.map((record) => record.kind)).toEqual(["action.dispatching", "action.applied"]);
    expect(actionRows(records)).toEqual([
      {
        action_id: "act-1",
        task_id: "task-1",
        tool: "key",
        outcome: "applied",
        t_wall: "2026-12-18T10:00:00.000Z",
        heard_to_understood_ms: 120.5,
        understood_to_dispatched_ms: 3.25,
        dispatched_to_effect_ms: 76.125,
      },
    ]);
    expect(pendingUnknown(records)).toEqual([]);
  });
});

describe("damaged journal", () => {
  test("a truncated last line is reported with file and line number and skipped", () => {
    const bad: BadLine[] = [];
    const records = readJournalFile(fixture, (line) => bad.push(line));
    expect(records.map((record) => record.kind)).toEqual(["action.dispatching", "action.applied"]);
    expect(bad).toEqual([{ file: fixture, line: 3 }]);
  });

  test("replay --json over the truncated file exits 0, prints the rows and names the bad line on stderr", () => {
    mkdirSync(journalDir(), { recursive: true });
    const copy = join(journalDir(), "2026-12-18.ndjson");
    copyFileSync(fixture, copy);
    const result = Bun.spawnSync([join(repoRoot, "bin", "tandem"), "replay", "--json"], {
      env: { ...process.env, TANDEM_STATE_DIR: stateRoot },
    });
    expect(result.exitCode).toBe(0);
    const rows: { action_id: string; dispatched_to_effect_ms: number }[] = JSON.parse(result.stdout.toString());
    expect(rows.map((row) => [row.action_id, row.dispatched_to_effect_ms])).toEqual([["act-fixture-1", 50]]);
    expect(result.stderr.toString()).toContain(`${copy}:3`);
  });

  test("replay rejects a bad --last and an unknown flag with exit 2 and empty stdout", () => {
    for (const args of [["--last", "nope"], ["--last", "0"], ["--last"], ["--bogus"]]) {
      const result = Bun.spawnSync([join(repoRoot, "bin", "tandem"), "replay", ...args], {
        env: { ...process.env, TANDEM_STATE_DIR: stateRoot },
      });
      expect(result.exitCode).toBe(2);
      expect(result.stdout.toString()).toBe("");
      expect(result.stderr.toString()).not.toBe("");
    }
  });
});
