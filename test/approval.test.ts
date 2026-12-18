import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApprovalRequestError, PAYLOAD_MAX_CHARS, approvalsDir, decisionFile, request } from "../src/core/approval.ts";
import type { ApprovalClock, ApprovalOutcome, ApprovalRequest } from "../src/core/approval.ts";
import { EXIT } from "../src/core/exit.ts";
import { digest, readJournal } from "../src/core/journal.ts";
import { StoppedError, latchFile, stop } from "../src/core/latch.ts";
import { BusyError, listLocks } from "../src/core/lock.ts";
import { readState, stateFile, updateState } from "../src/core/state.ts";
import { putDecision } from "./tools/approval-demo.ts";

const repoRoot = join(import.meta.dir, "..");
const ENV_NAMES = ["TANDEM_RUNTIME_DIR", "TANDEM_STATE_DIR", "TANDEM_CONFIG", "TANDEM_APPROVAL_TIMEOUT_MS"] as const;
const START = Date.UTC(2026, 0, 1);
const TIMEOUT_MS = 60_000;

let base = "";
let runtime = "";
const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "tandem-approval-"));
  runtime = join(base, "runtime");
  for (const name of ENV_NAMES) savedEnv.set(name, process.env[name]);
  Object.assign(process.env, { TANDEM_RUNTIME_DIR: runtime, TANDEM_STATE_DIR: join(base, "state"), TANDEM_CONFIG: join(base, "config") });
  delete process.env["TANDEM_APPROVAL_TIMEOUT_MS"];
});

afterEach(() => {
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(base, { recursive: true, force: true });
});

/** Time moves only through advance(). `armed` resolves once a request waits, its file watches in place. */
class FakeClock implements ApprovalClock {
  readonly delays: number[] = [];
  private elapsed = 0;
  private timer: { readonly at: number; readonly fire: () => void } | null = null;
  private arm: () => void = () => {};
  readonly armed = new Promise<void>((resolve) => void (this.arm = resolve));

  now(): Date {
    return new Date(START + this.elapsed);
  }

  after(ms: number, fire: () => void): () => void {
    this.delays.push(ms);
    this.timer = { at: this.elapsed + ms, fire };
    this.arm();
    return () => void (this.timer = null);
  }

  advance(ms: number): void {
    this.elapsed += ms;
    const due = this.timer;
    if (due === null || due.at > this.elapsed) return;
    this.timer = null;
    due.fire();
  }
}

function asking(action_id: string, payload_text = "ctrl+w"): ApprovalRequest {
  return { action_id, summary: "Send a key", payload_text, payload_sha256: digest(payload_text).sha256 };
}

async function startWaiting(asked: ApprovalRequest, timeout: { readonly timeoutMs?: number } = { timeoutMs: TIMEOUT_MS }) {
  const clock = new FakeClock();
  const outcome: Promise<ApprovalOutcome> = request(asked, { ...timeout, clock });
  await Promise.race([clock.armed, outcome]);
  return { clock, outcome };
}

function refusal(asked: ApprovalRequest): Promise<unknown> {
  return request(asked, { clock: new FakeClock(), timeoutMs: TIMEOUT_MS }).catch((e: unknown) => e);
}

function decision(asked: ApprovalRequest, epoch: number, word = "approve"): string {
  return JSON.stringify({ id: asked.action_id, decision: word, payload_sha256: asked.payload_sha256, epoch });
}

/** Resolves once decision.json is gone. Called after the put; it watches before it looks, so nothing is missed. */
function consumed(): Promise<void> {
  return new Promise<void>((resolve) => {
    const watcher = watch(approvalsDir());
    const check = (): void => {
      if (existsSync(decisionFile())) return;
      watcher.close();
      resolve();
    };
    watcher.on("change", check);
    check();
  });
}

function writeCtl(text: string): void {
  mkdirSync(runtime, { recursive: true });
  writeFileSync(latchFile(), text);
}

function journalled(): string[] {
  return readJournal().map((entry) => [entry.action_id, entry.kind, entry.outcome].filter(Boolean).join(" "));
}

async function playDemo(mode: string): Promise<{ readonly exitCode: number; readonly stdout: string }> {
  const demo = join(import.meta.dir, "tools", "approval-demo.ts");
  const played = Bun.spawn(["bun", "run", demo, mode], { cwd: repoRoot, env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  return { exitCode: await played.exited, stdout: await new Response(played.stdout).text() };
}

describe("request", () => {
  test.each([
    ["approve", "approved"],
    ["deny", "denied"],
  ])("a matching %s decision is deleted and returned as %s", async (word, expected) => {
    writeCtl("3 0\n");
    await updateState((state) => ({ ...state, phase: "busy" }));
    const asked = asking("act-1", 'close org.tandem.fixture "tandem-fixture-1"');
    const { outcome } = await startWaiting(asked);

    const { action_id, ...shown } = asked;
    const pending = { id: action_id, ...shown, epoch: 3, expires_at: new Date(START + TIMEOUT_MS).toISOString() };
    expect(readState().phase).toBe("awaiting_approval");
    expect(readState().pending_approval).toEqual(pending);
    expect(listLocks().map((lock) => lock.key)).toEqual(["approval"]);

    putDecision(decision(asked, 3, word));
    expect<string>(await outcome).toBe(expected);
    expect(existsSync(decisionFile())).toBe(false);
    expect(readState()).toMatchObject({ phase: "busy", pending_approval: null });
    expect(listLocks()).toEqual([]);
    expect(journalled()).toEqual(["act-1 approval.requested", `act-1 approval.resolved ${expected}`]);
    expect(readJournal().map((entry) => [entry.payload_sha256, entry.ctl_epoch])).toEqual(Array(2).fill([asked.payload_sha256, 3]));
  });

  const asked = asking("act-2");
  test.each([
    ["another id", decision(asking("act-1"), 3), "id"],
    ["another payload hash", decision(asking("act-2", "ctrl+q"), 3), "payload_sha256"],
    ["an older epoch", decision(asked, 2), "epoch"],
    ["a later epoch", decision(asked, 4), "epoch"],
    ["an epoch that is not a number", decision(asked, 3).replace('"epoch":3', '"epoch":"3"'), "malformed"],
    ["a word that is neither approve nor deny", decision(asked, 3, "always"), "malformed"],
    ["a missing hash", JSON.stringify({ id: "act-2", decision: "approve", epoch: 3 }), "malformed"],
    ["text that is not JSON", decision(asked, 3).slice(0, 30), "malformed"],
  ])("a decision with %s is ignored and deleted, and the request times out", async (_label, text, reason) => {
    writeCtl("3 0\n");
    const { clock, outcome } = await startWaiting(asked);

    putDecision(text);
    await consumed();
    expect(journalled()).toEqual(["act-2 approval.requested", `act-2 approval.ignored ${reason}`]);
    expect(readState().pending_approval?.id).toBe("act-2");

    clock.advance(TIMEOUT_MS);
    expect(await outcome).toBe("timeout");
    expect(readState()).toMatchObject({ phase: "idle", pending_approval: null });
    expect(listLocks()).toEqual([]);
    expect(journalled().at(-1)).toBe("act-2 approval.resolved timeout");
  });

  test("a decision replayed for a later request is ignored, and that request still takes its own", async () => {
    const earlier = asking("act-4");
    const first = await startWaiting(earlier);
    putDecision(decision(earlier, 0));
    expect(await first.outcome).toBe("approved");

    const later = asking("act-5");
    const second = await startWaiting(later);
    putDecision(decision(earlier, 0));
    await consumed();
    expect(readState().pending_approval?.id).toBe("act-5");
    putDecision(decision(later, 0, "deny"));
    expect(await second.outcome).toBe("denied");
    expect(journalled().slice(2)).toEqual(["act-5 approval.requested", "act-5 approval.ignored id", "act-5 approval.resolved denied"]);
  });

  test("a decision that was there before the request is discarded even when it matches", async () => {
    const repeated = asking("act-6");
    mkdirSync(approvalsDir(), { recursive: true });
    putDecision(decision(repeated, 0));

    const { clock, outcome } = await startWaiting(repeated);
    expect(existsSync(decisionFile())).toBe(false);
    clock.advance(TIMEOUT_MS);
    expect(await outcome).toBe("timeout");
    expect(journalled()).toEqual(["act-6 approval.ignored stale", "act-6 approval.requested", "act-6 approval.resolved timeout"]);
  });

  test("without a timeout option the configured one is used", async () => {
    process.env["TANDEM_APPROVAL_TIMEOUT_MS"] = "250";
    const { clock, outcome } = await startWaiting(asking("act-7"), {});
    expect(clock.delays).toEqual([250]);
    expect(readState().pending_approval?.expires_at).toBe(new Date(START + 250).toISOString());
    clock.advance(250);
    expect(await outcome).toBe("timeout");
  });

  test("a decision that landed before the deadline is taken when the timer fires first", async () => {
    const late = asking("act-14");
    const { clock, outcome } = await startWaiting(late);
    putDecision(decision(late, 0, "deny"));
    clock.advance(TIMEOUT_MS);
    expect(await outcome).toBe("denied");
  });

  test.each([
    ["a payload one character over the limit", asking("act-8", "x".repeat(PAYLOAD_MAX_CHARS + 1)), "payload_too_long"],
    ["a hash that is not the payload's", { ...asking("act-8"), payload_sha256: digest("ctrl+q").sha256 }, "payload_hash_mismatch"],
  ])("%s is refused before anything is written", async (_label, refused, code) => {
    const failure = await refusal(refused);
    expect(failure).toBeInstanceOf(ApprovalRequestError);
    expect(failure).toMatchObject({ code, exitCode: EXIT.REFUSED });
    expect(existsSync(runtime)).toBe(false);
    expect(readJournal()).toEqual([]);
  });

  test("a payload of exactly the limit is accepted, counted in characters and hashed as UTF-8 bytes", async () => {
    expect(PAYLOAD_MAX_CHARS).toBe(400);
    const longest = asking("act-9", "𠀀".repeat(PAYLOAD_MAX_CHARS));
    expect(Buffer.byteLength(longest.payload_text, "utf8")).toBe(1600);
    expect(longest.payload_sha256).toBe(new Bun.CryptoHasher("sha256").update(Buffer.from(longest.payload_text, "utf8")).digest("hex"));
    const { outcome } = await startWaiting(longest);
    expect(readState().pending_approval?.payload_text).toBe(longest.payload_text);
    putDecision(decision(longest, 0));
    expect(await outcome).toBe("approved");
  });

  test.each([
    ["the stop latch is set", () => void stop()],
    ["the epoch moves with the flag clear", () => writeCtl("1 0\n")],
    ["a matching approval is already there when the stop lands", () => { putDecision(decision(asking("act-10"), 0)); stop(); }],
  ])("waiting ends with exit 6 when %s", async (_label, trigger) => {
    const { outcome } = await startWaiting(asking("act-10"));
    trigger();
    const failure: unknown = await outcome.catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(StoppedError);
    expect(failure).toMatchObject({ exitCode: EXIT.STOPPED, epochAtStart: 0 });
    expect(readState()).toMatchObject({ phase: "idle", pending_approval: null });
    expect(listLocks()).toEqual([]);
    expect(journalled().filter((line) => line.startsWith("act-10"))).toEqual(["act-10 approval.requested", "act-10 approval.resolved stopped"]);
  });

  test("under a set latch nothing is requested", async () => {
    writeCtl("2 1\n");
    const failure = await refusal(asking("act-11"));
    expect(failure).toBeInstanceOf(StoppedError);
    expect(existsSync(stateFile())).toBe(false);
    expect(existsSync(approvalsDir())).toBe(false);
    expect(listLocks()).toEqual([]);
    expect(readJournal()).toEqual([]);
  });

  test("a second request while one is pending is busy, in this process and in another", async () => {
    const first = asking("act-12");
    const { outcome } = await startWaiting(first);

    const failure = await refusal(asking("act-13"));
    expect(failure).toBeInstanceOf(BusyError);
    expect(failure).toMatchObject({ exitCode: EXIT.BUSY, key: "approval" });
    expect(await playDemo("approve")).toEqual({ exitCode: EXIT.BUSY, stdout: "" });

    expect(readState().pending_approval?.id).toBe("act-12");
    expect(existsSync(decisionFile())).toBe(false);
    putDecision(decision(first, 0));
    expect(await outcome).toBe("approved");
    expect(journalled()).toEqual(["act-12 approval.requested", "act-12 approval.resolved approved"]);
  });
});

describe("the owner's side", () => {
  test("the demo requests, sees the pending approval through a file watch and is approved", async () => {
    expect(await playDemo("approve")).toEqual({ exitCode: EXIT.OK, stdout: "approved\n" });
    expect(journalled().map((line) => line.split(" ").slice(1).join(" "))).toEqual(["approval.requested", "approval.resolved approved"]);
  });

  test("there is no command that decides", () => {
    const result = Bun.spawnSync([join(repoRoot, "bin", "tandem"), "_decide", "x", "approve"], { cwd: repoRoot, env: { ...process.env } });
    expect(result.exitCode).toBe(EXIT.USAGE);
    expect(existsSync(runtime)).toBe(false);
  });
});
