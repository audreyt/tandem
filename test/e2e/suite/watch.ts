import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { journalDir, readJournalFile } from "../../../src/core/journal.ts";
import type { JournalRecord } from "../../../src/core/journal.ts";
import { ensureDir } from "../../../src/core/paths.ts";
import { monotonicNs } from "../../../src/core/timing.ts";
import { Failed } from "./ids.ts";

// Waits on lines appended to files, never on time. Bun's fs.watch did not
// report another process's appends reliably here (a fixture's typed text was
// on disk while no change event came), so each wait follows its files with
// `tail -F`, which reads them from the first line and then as they grow: a
// line written before the wait began is found as surely as one written after.

export interface Wait<T> {
  readonly value: Promise<T>;
  close(): void;
}

export interface Mark {
  readonly mono: bigint;
  /** The UTC day of the journal file that was current at the mark. */
  readonly day: string;
}

export function mark(): Mark {
  return { mono: monotonicNs(), day: new Date().toISOString().slice(0, 10) };
}

function followLines<T>(files: readonly string[], pick: (line: string) => T | null, boundMs: number, what: string): Wait<T> {
  const tail = Bun.spawn(["tail", "-q", "-n", "+1", "-F", ...files], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const close = (): void => {
    clearTimeout(timer);
    tail.kill();
  };
  const value = new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      close();
      reject(new Failed(`${what}: nothing within ${boundMs} ms`));
    }, boundMs);
    void (async () => {
      const decoder = new TextDecoder();
      let partial = "";
      for await (const chunk of tail.stdout) {
        const lines = (partial + decoder.decode(chunk, { stream: true })).split("\n");
        partial = lines.pop() ?? "";
        for (const line of lines) {
          const found = pick(line);
          if (found === null) continue;
          close();
          resolve(found);
          return;
        }
      }
    })().catch((e: unknown) => {
      close();
      reject(e);
    });
  });
  return { value, close };
}

export function waitLine(file: string, pick: (line: string) => boolean, boundMs: number, what: string): Wait<string> {
  return followLines([file], (line) => (pick(line) ? line : null), boundMs, what);
}

function jsonRecord(line: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    return null;
  }
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? { ...parsed } : null;
}

export function waitFixture(file: string, pick: (event: Record<string, unknown>) => boolean, boundMs: number, what: string): Wait<Record<string, unknown>> {
  return followLines([file], (line) => {
    const event = jsonRecord(line);
    return event !== null && pick(event) ? event : null;
  }, boundMs, what);
}

function journalFile(day: string): string {
  return join(ensureDir(journalDir()), `${day}.ndjson`);
}

/** The first journal record of `kind` after `since` that `pick` accepts,
 * followed in the mark's day file and the next one (the journal changes file
 * at UTC midnight). */
export function waitJournal(since: Mark, kind: string, pick: (record: JournalRecord) => boolean, boundMs: number, what: string): Wait<JournalRecord> {
  const next = new Date(Date.parse(`${since.day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  return followLines([journalFile(since.day), journalFile(next)], (line) => {
    const raw = jsonRecord(line);
    const at = raw?.["t_mono_ns"];
    if (raw?.["kind"] !== kind || typeof at !== "string" || !/^\d+$/.test(at) || BigInt(at) <= since.mono) return null;
    return journalSince(since).find((record) => record.kind === kind && pick(record)) ?? null;
  }, boundMs, what);
}

/** Journal records written after `since`; older days' files are not read. */
export function journalSince(since: Mark): JournalRecord[] {
  const dir = ensureDir(journalDir());
  const files = readdirSync(dir).filter((name) => name.endsWith(".ndjson") && name >= `${since.day}.ndjson`).sort();
  return files.flatMap((name) => readJournalFile(join(dir, name))).filter((record) => BigInt(record.t_mono_ns) > since.mono);
}

export function linesOf(file: string): string[] {
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line !== "") : [];
}

export function fixtureEvents(file: string): Record<string, unknown>[] {
  return linesOf(file).flatMap((line) => {
    const event = jsonRecord(line);
    return event === null ? [] : [event];
  });
}
