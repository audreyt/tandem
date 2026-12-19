import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT } from "../src/core/exit.ts";
import { BusyError, LockError, acquireLock, listLocks, locksDir } from "../src/core/lock.ts";
import { releaseRetainedLock, releaseRetainedLocks, retainLock, retainedLocks } from "../src/core/lock.ts";
import type { Lock, LockRecord } from "../src/core/lock.ts";
import { startTicks } from "../src/core/state.ts";

const lockModule = join(import.meta.dir, "..", "src", "core", "lock.ts");

// A holder tries to take the lock, reports the result on one line, and then
// stays alive until its stdin closes, so the test decides when it exits.
const holderCode = `
  import { BusyError, acquireLock } from ${JSON.stringify(lockModule)};
  let line = "won";
  try {
    acquireLock(process.env.LOCK_KEY ?? "", process.env.LOCK_OWNER ?? "");
  } catch (e) {
    if (!(e instanceof BusyError)) throw e;
    line = "busy " + e.exitCode + " " + e.holder.owner;
  }
  process.stdout.write(line + "\\n");
  await Bun.stdin.text();`;

let base = "";
let runtime = "";
let savedRuntimeDir: string | undefined;
const taken: Lock[] = [];

beforeEach(() => {
  savedRuntimeDir = process.env["TANDEM_RUNTIME_DIR"];
  base = mkdtempSync(join(tmpdir(), "tandem-lock-"));
  runtime = join(base, "runtime");
  process.env["TANDEM_RUNTIME_DIR"] = runtime;
});

afterEach(() => {
  for (const lock of taken.splice(0)) lock.release();
  if (savedRuntimeDir === undefined) delete process.env["TANDEM_RUNTIME_DIR"];
  else process.env["TANDEM_RUNTIME_DIR"] = savedRuntimeDir;
  rmSync(base, { recursive: true, force: true });
});

function acquire(key: string, owner: string): Lock {
  const lock = acquireLock(key, owner);
  taken.push(lock);
  return lock;
}

function lockFile(key: string): string {
  return join(locksDir(), `${key}.lock`);
}

function recorded(key: string): LockRecord {
  return JSON.parse(readFileSync(lockFile(key), "utf8"));
}

function lockFiles(): string[] {
  return readdirSync(locksDir()).filter((name) => name.endsWith(".lock"));
}

function seed(key: string, content: string): void {
  mkdirSync(locksDir(), { recursive: true });
  writeFileSync(lockFile(key), content);
}

function busy(key: string, owner: string): BusyError {
  try {
    acquire(key, owner);
  } catch (e) {
    if (e instanceof BusyError) return e;
    throw e;
  }
  throw new Error(`lock ${key} was not busy`);
}

type Holder = ReturnType<typeof spawnHolder>;

function spawnHolder(key: string, owner: string) {
  return Bun.spawn(["bun", "-e", holderCode], {
    env: { ...process.env, TANDEM_RUNTIME_DIR: runtime, LOCK_KEY: key, LOCK_OWNER: owner },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
}

async function firstLine(holder: Holder): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of holder.stdout) {
    text += decoder.decode(chunk, { stream: true });
    const end = text.indexOf("\n");
    if (end !== -1) return text.slice(0, end);
  }
  return text;
}

async function finish(holders: readonly Holder[]): Promise<number[]> {
  for (const holder of holders) holder.stdin.end();
  return Promise.all(holders.map((holder) => holder.exited));
}

async function deadPid(): Promise<number> {
  const child = Bun.spawn(["true"]);
  await child.exited;
  return child.pid;
}

describe("acquire and release", () => {
  test("a second acquirer gets BusyError with exit 8 naming the owner", () => {
    acquire("window:0x1", "cli:key");
    expect(recorded("window:0x1")).toEqual({
      pid: process.pid,
      start_ticks: startTicks(process.pid) ?? "",
      owner: "cli:key",
    });
    expect(statSync(locksDir()).mode & 0o777).toBe(0o700);
    expect(statSync(lockFile("window:0x1")).mode & 0o777).toBe(0o600);

    const error = busy("window:0x1", "mcp:other");
    expect(error.exitCode).toBe(EXIT.BUSY);
    expect(error.holder).toEqual(recorded("window:0x1"));
    expect(error.message).toContain("cli:key");
    expect(error.message).toContain(String(process.pid));
    expect(recorded("window:0x1").owner).toBe("cli:key");
  });

  test("release removes the file, frees the key and leaves no exit listener", () => {
    const listeners = process.listenerCount("exit");
    const first = acquire("seat", "one");
    const other = acquire("window:0x2", "one");
    expect(process.listenerCount("exit")).toBe(listeners + 1);
    first.release();
    first.release();
    expect(existsSync(lockFile("seat"))).toBe(false);
    expect(recorded("window:0x2").owner).toBe("one");

    const second = acquire("seat", "two");
    expect(recorded("seat").owner).toBe("two");
    second.release();
    other.release();
    expect(lockFiles()).toEqual([]);
    expect(process.listenerCount("exit")).toBe(listeners);
  });

  test("release leaves a lock file that records another holder", () => {
    const lock = acquire("seat", "one");
    const foreign = JSON.stringify({ pid: process.pid, start_ticks: startTicks(process.pid), owner: "someone-else" });
    writeFileSync(lockFile("seat"), foreign);
    lock.release();
    expect(readFileSync(lockFile("seat"), "utf8")).toBe(foreign);
  });

  test("keys that are not safe file names and unusable owners are rejected", () => {
    const keys = ["", ".", "..", "../x", "a/b", "/abs", "a..b", ".hidden", "a\u0000b", "a b", "a\nb", "k".repeat(129)];
    for (const key of keys) {
      expect(() => acquire(key, "owner")).toThrow(LockError);
    }
    for (const owner of ["", "line\nbreak", "o".repeat(129)]) {
      expect(() => acquire("seat", owner)).toThrow(LockError);
    }
    expect(existsSync(runtime)).toBe(false);
    expect(readdirSync(base)).toEqual([]);
  });
});

describe("takeover", () => {
  test("a lock whose holder was killed with SIGKILL is taken over", async () => {
    const holder = spawnHolder("seat", "doomed");
    expect(await firstLine(holder)).toBe("won");
    expect(busy("seat", "next").holder).toMatchObject({ pid: holder.pid, owner: "doomed" });

    holder.kill("SIGKILL");
    await holder.exited;
    expect(recorded("seat").owner).toBe("doomed");

    acquire("seat", "next");
    expect(recorded("seat")).toMatchObject({ pid: process.pid, owner: "next" });
  });

  test("a recorded pid that now belongs to a later process counts as gone", () => {
    seed("seat", JSON.stringify({ pid: process.pid, start_ticks: "1", owner: "earlier" }));
    acquire("seat", "next");
    expect(recorded("seat").owner).toBe("next");
  });

  test("a lock file that was never completely written is taken over", () => {
    for (const remnant of ["", '{"pid":', '{"pid":"1","start_ticks":"1","owner":"x"}', "[]"]) {
      seed("seat", remnant);
      const lock = acquire("seat", "next");
      expect(recorded("seat").owner).toBe("next");
      lock.release();
    }
  });

  test("a holder that exits normally removes its lock", async () => {
    const holder = spawnHolder("seat", "polite");
    expect(await firstLine(holder)).toBe("won");
    expect(existsSync(lockFile("seat"))).toBe(true);
    expect(await finish([holder])).toEqual([0]);
    expect(existsSync(lockFile("seat"))).toBe(false);
  });
});

describe("contention", () => {
  async function race(): Promise<string[]> {
    const owners = Array.from({ length: 12 }, (_, index) => `w${index}`);
    const holders = owners.map((owner) => spawnHolder("seat", owner));
    const lines = await Promise.all(holders.map(firstLine));
    const winners = owners.filter((_, index) => lines[index] === "won");
    expect(winners.length).toBe(1);
    expect(lines.filter((line) => line !== "won")).toEqual(
      Array.from({ length: owners.length - 1 }, () => `busy ${EXIT.BUSY} ${winners[0]}`),
    );
    expect(recorded("seat").owner).toBe(winners[0] ?? "");
    expect(await finish(holders)).toEqual(owners.map(() => 0));
    return lockFiles();
  }

  test("of 12 processes racing for a free key exactly one wins", async () => {
    expect(await race()).toEqual([]);
  });

  test("of 12 processes racing to take over a dead lock exactly one wins", async () => {
    seed("seat", JSON.stringify({ pid: await deadPid(), start_ticks: "1", owner: "ghost" }));
    expect(await race()).toEqual([]);
  });
});

describe("retained locks", () => {
  afterEach(() => {
    releaseRetainedLocks();
  });

  test("this process reuses a retained lock and only releaseRetainedLock gives it up", () => {
    expect(retainLock("seat", "mcp:a")).toBe(true);
    expect(retainLock("seat", "mcp:b")).toBe(false);
    acquireLock("seat", "seat click").release();
    expect(recorded("seat").owner).toBe("mcp:a");
    expect(retainedLocks()).toEqual(["seat"]);

    expect(releaseRetainedLock("seat")).toBe(true);
    expect(releaseRetainedLock("seat")).toBe(false);
    expect(existsSync(lockFile("seat"))).toBe(false);
    expect(() => retainLock("../x", "mcp:a")).toThrow(LockError);
  });

  test("another process is busy while the lock is retained and wins once it is released", async () => {
    retainLock("seat", "mcp:a");
    retainLock("window:0x9", "mcp:a");
    const refused = spawnHolder("seat", "other");
    expect(await firstLine(refused)).toBe(`busy ${EXIT.BUSY} mcp:a`);
    expect(await finish([refused])).toEqual([0]);

    expect(releaseRetainedLocks()).toEqual(["seat", "window:0x9"]);
    const winner = spawnHolder("seat", "other");
    expect(await firstLine(winner)).toBe("won");
    expect(await finish([winner])).toEqual([0]);
    expect(lockFiles()).toEqual([]);
  });
});

describe("listLocks", () => {
  test("a runtime directory without locks lists nothing and is not created", () => {
    expect(listLocks()).toEqual([]);
    expect(existsSync(runtime)).toBe(false);
  });

  test("live and dead locks are told apart and nothing is changed", async () => {
    acquire("b-live", "driver");
    const ghost = { pid: await deadPid(), start_ticks: "1", owner: "ghost" };
    seed("a-dead", JSON.stringify(ghost));
    seed("c-remnant", "");

    expect(listLocks()).toEqual([
      { key: "a-dead", holder: ghost, live: false },
      { key: "b-live", holder: recorded("b-live"), live: true },
      { key: "c-remnant", holder: null, live: false },
    ]);
    expect(lockFiles().sort()).toEqual(["a-dead.lock", "b-live.lock", "c-remnant.lock"]);
    expect(recorded("a-dead")).toEqual(ghost);
  });
});
