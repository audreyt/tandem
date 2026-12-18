import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendAuditRecord, auditFilePath, sha256Hex, tailAuditLog, verifyAuditLog } from "../src/core/audit.ts";
import { writeCapture } from "../src/core/captures.ts";
import { EXIT } from "../src/core/exit.ts";

const repoRoot = join(import.meta.dir, "..");
const binPath = join(repoRoot, "bin", "tandem");

const savedEnv = new Map<string, string | undefined>();
const tempDirs: string[] = [];

function setEnv(name: string, value: string | undefined): void {
  if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function freshState(): string {
  const base = mkdtempSync(join(tmpdir(), "tandem-audit-test-"));
  tempDirs.push(base);
  const state = join(base, "state");
  setEnv("TANDEM_STATE_DIR", state);
  setEnv("TANDEM_CLIENT", undefined);
  return state;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  savedEnv.clear();
});

function record(i: number, extra: { decision?: string; stableId?: string } = {}): void {
  appendAuditRecord({
    t_wall: "2026-01-01T00:00:00.000Z",
    tool: "look",
    target_kind: "window",
    stable_id: extra.stableId ?? `win-${i}`,
    rule: "ownership",
    decision: extra.decision ?? "allow",
    action_id: `act-${i}`,
  });
}

function readLines(): string[] {
  return readFileSync(auditFilePath(), "utf8").split("\n").filter((line) => line !== "");
}

interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runCli(args: readonly string[], state: string): CliResult {
  const result = Bun.spawnSync([binPath, ...args], {
    cwd: repoRoot,
    env: { ...process.env, TANDEM_STATE_DIR: state },
  });
  const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
  return { exitCode: result.exitCode, stdout: decode(result.stdout), stderr: decode(result.stderr) };
}

describe("audit chain", () => {
  test("a chain of 50 records verifies cleanly with genesis prev and 0600 modes", () => {
    const state = freshState();
    for (let i = 1; i <= 50; i++) record(i);
    expect(verifyAuditLog()).toEqual({ ok: true, count: 50 });
    const first: unknown = JSON.parse(readLines()[0] ?? "");
    expect(first).toMatchObject({ prev: "0".repeat(64) });
    expect(statSync(auditFilePath()).mode & 0o777).toBe(0o600);
    expect(statSync(state).mode & 0o777).toBe(0o700);
    const tail = tailAuditLog(2);
    expect(tail.map((entry) => entry.stable_id)).toEqual(["win-49", "win-50"]);
  });

  test("editing one byte of record 20 makes verify fail naming line 20", () => {
    freshState();
    for (let i = 1; i <= 25; i++) record(i);
    const lines = readLines();
    const line20 = lines[19] ?? "";
    expect(line20).toContain("win-20");
    lines[19] = line20.replace("win-20", "win-2X");
    writeFileSync(auditFilePath(), `${lines.join("\n")}\n`);
    const result = verifyAuditLog();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.badLine).toBe(20);
      expect(result.reason).toContain("hash");
    }
  });

  test("empty and missing logs verify as zero records", () => {
    freshState();
    expect(verifyAuditLog()).toEqual({ ok: true, count: 0 });
    expect(verifyAuditLog(join(tmpdir(), "tandem-audit-definitely-missing.ndjson"))).toEqual({
      ok: true,
      count: 0,
    });
    expect(tailAuditLog(5)).toEqual([]);
  });

  test("a clear title is rejected on append and flagged on verify", () => {
    freshState();
    record(1);
    const withTitle = {
      t_wall: "2026-01-01T00:00:00.000Z",
      tool: "look",
      target_kind: "window" as const,
      rule: "ownership",
      decision: "allow",
      title: "Secret Window",
    };
    expect(() => appendAuditRecord(withTitle)).toThrow(/title_sha256/);
    const lines = readLines();
    lines.push(JSON.stringify({ ...withTitle, prev: "0".repeat(64), hash: "0".repeat(64) }));
    writeFileSync(auditFilePath(), `${lines.join("\n")}\n`);
    const result = verifyAuditLog();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.badLine).toBe(2);
  });

  test("TANDEM_CLIENT populates consumer and an explicit consumer wins", () => {
    freshState();
    setEnv("TANDEM_CLIENT", "demo-client");
    const fromEnv = appendAuditRecord({
      tool: "look",
      target_kind: "window",
      rule: "ownership",
      decision: "allow",
    });
    expect(fromEnv.consumer).toBe("demo-client");
    const explicit = appendAuditRecord({
      tool: "look",
      target_kind: "window",
      rule: "ownership",
      decision: "allow",
      consumer: "explicit-client",
    });
    expect(explicit.consumer).toBe("explicit-client");
    setEnv("TANDEM_CLIENT", undefined);
    const anonymous = appendAuditRecord({
      tool: "look",
      target_kind: "window",
      rule: "ownership",
      decision: "refuse",
    });
    expect(anonymous.consumer).toBeUndefined();
    expect(verifyAuditLog()).toEqual({ ok: true, count: 3 });
  });

  test("sha256Hex matches the known digest of abc", () => {
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});

describe("capture store", () => {
  const day1 = (): Date => new Date("2026-01-01T12:00:00.000Z");
  const day4 = (): Date => new Date("2026-01-04T12:00:00.000Z");
  const day9 = (): Date => new Date("2026-01-09T12:00:00.000Z");
  const png = new TextEncoder().encode("fake-png-bytes");

  test("writes under captures/<date>/<action_id>.png at 0600 in 0700 dirs", () => {
    const state = freshState();
    const result = writeCapture(png, { actionId: "cap-1", now: day1 });
    const expected = join(state, "captures", "2026-01-01", "cap-1.png");
    expect(result.path).toBe(expected);
    expect(result.bytes).toBe(png.byteLength);
    expect(result.image_sha256).toBe(sha256Hex(png));
    expect(result.pruned).toBe(0);
    expect(readFileSync(expected).equals(Buffer.from(png))).toBe(true);
    expect(statSync(expected).mode & 0o777).toBe(0o600);
    expect(statSync(join(state, "captures")).mode & 0o777).toBe(0o700);
    expect(statSync(join(state, "captures", "2026-01-01")).mode & 0o777).toBe(0o700);
  });

  test("with a clock 8 days ahead the next write prunes the old capture and its empty dir", () => {
    const state = freshState();
    const old = writeCapture(png, { actionId: "cap-old", now: day1 });
    const mid = writeCapture(png, { actionId: "cap-mid", now: day4 });
    expect(existsSync(old.path)).toBe(true);
    const fresh = writeCapture(png, { actionId: "cap-new", now: day9 });
    expect(fresh.pruned).toBe(1);
    expect(existsSync(old.path)).toBe(false);
    expect(existsSync(join(state, "captures", "2026-01-01"))).toBe(false);
    expect(existsSync(mid.path)).toBe(true);
    expect(existsSync(fresh.path)).toBe(true);
  });

  test("explicit outPath also gets a 0600 copy while the retained copy stays in state", () => {
    const state = freshState();
    const outPath = join(state, "..", "requested.png");
    const result = writeCapture(png, { actionId: "cap-out", now: day1, outPath });
    expect(result.out_path).toBe(outPath);
    expect(readFileSync(outPath).equals(Buffer.from(png))).toBe(true);
    expect(statSync(outPath).mode & 0o777).toBe(0o600);
    expect(existsSync(result.path)).toBe(true);
  });

  test("path traversal in action_id is rejected and writes nothing outside captures", () => {
    const state = freshState();
    const captures = join(state, "captures");
    for (const bad of ["../evil", "a/b", "a\\b", "", "..", "a\0b", "-dash", "a/../b"]) {
      expect(() => writeCapture(png, { actionId: bad, now: day1, capturesDir: captures })).toThrow();
    }
    expect(existsSync(join(state, "evil.png"))).toBe(false);
    expect(existsSync(join(state, "captures", "evil.png"))).toBe(false);
  });
});

describe("audit CLI", () => {
  test("verify and tail end to end, then a tampered line 2 exits 1 naming line 2", () => {
    const state = freshState();
    record(1, { decision: "refuse", stableId: "demo-window-1" });
    record(2, { stableId: "demo-window-2" });
    record(3, { stableId: "demo-window-3" });

    const okJson = runCli(["audit", "verify", "--json"], state);
    expect(okJson.exitCode).toBe(EXIT.OK);
    expect(JSON.parse(okJson.stdout.trim())).toEqual({ ok: true, count: 3 });

    const okPlain = runCli(["audit", "verify"], state);
    expect(okPlain.exitCode).toBe(EXIT.OK);
    expect(okPlain.stdout).toContain("3");

    const tail = runCli(["audit", "tail", "-n", "2", "--json"], state);
    expect(tail.exitCode).toBe(EXIT.OK);
    const tailParsed: { ok: boolean; records: Array<{ decision: string; stable_id: string }> } = JSON.parse(
      tail.stdout.trim(),
    );
    expect(Array.isArray(tailParsed)).toBe(false);
    expect(tailParsed.ok).toBe(true);
    expect(tailParsed.records).toHaveLength(2);
    expect(tailParsed.records[1]).toMatchObject({ decision: "allow", stable_id: "demo-window-3" });

    const tailZero = runCli(["audit", "tail", "-n", "0", "--json"], state);
    expect(tailZero.exitCode).toBe(EXIT.OK);
    expect(JSON.parse(tailZero.stdout.trim())).toEqual({ ok: true, records: [] });

    const lines = readLines();
    const line2 = lines[1] ?? "";
    lines[1] = line2.replace("allow", "ALLOW");
    writeFileSync(auditFilePath(), `${lines.join("\n")}\n`);

    const brokenPlain = runCli(["audit", "verify"], state);
    expect(brokenPlain.exitCode).toBe(EXIT.FAILURE);
    expect(brokenPlain.stderr).toContain("line 2");

    const brokenJson = runCli(["audit", "verify", "--json"], state);
    expect(brokenJson.exitCode).toBe(EXIT.FAILURE);
    const parsed: { ok: boolean; bad_line: number; reason: string } = JSON.parse(brokenJson.stdout.trim());
    expect(parsed.ok).toBe(false);
    expect(parsed.bad_line).toBe(2);
    expect(parsed.reason).toContain("hash");
  });

  test("invalid subcommand and invalid -n exit 2", () => {
    const state = freshState();
    record(1);
    expect(runCli(["audit", "bogus"], state).exitCode).toBe(EXIT.USAGE);
    expect(runCli(["audit"], state).exitCode).toBe(EXIT.USAGE);
    expect(runCli(["audit", "tail", "-n", "abc"], state).exitCode).toBe(EXIT.USAGE);
    expect(runCli(["audit", "tail", "-n"], state).exitCode).toBe(EXIT.USAGE);
    expect(runCli(["audit", "tail", "-n", "-1"], state).exitCode).toBe(EXIT.USAGE);
  });

  test("--json usage errors print one object on stdout while plain ones keep stdout empty", () => {
    const state = freshState();
    record(1);

    const jsonBogus = runCli(["audit", "bogus", "--json"], state);
    expect(jsonBogus.exitCode).toBe(EXIT.USAGE);
    const bogusParsed: { ok: boolean; error: string; code: number } = JSON.parse(jsonBogus.stdout.trim());
    expect(bogusParsed.ok).toBe(false);
    expect(bogusParsed.code).toBe(EXIT.USAGE);
    expect(bogusParsed.error).toContain("bogus");
    expect(jsonBogus.stderr).toContain("audit:");

    const plainBogus = runCli(["audit", "bogus"], state);
    expect(plainBogus.exitCode).toBe(EXIT.USAGE);
    expect(plainBogus.stdout.trim()).toBe("");
    expect(plainBogus.stderr).toContain("bogus");

    const jsonBadN = runCli(["audit", "tail", "-n", "abc", "--json"], state);
    expect(jsonBadN.exitCode).toBe(EXIT.USAGE);
    const badNParsed: { ok: boolean; error: string; code: number } = JSON.parse(jsonBadN.stdout.trim());
    expect(badNParsed.ok).toBe(false);
    expect(badNParsed.code).toBe(EXIT.USAGE);
    expect(badNParsed.error).toContain("-n");
    expect(jsonBadN.stderr).toContain("audit:");

    const jsonMissing = runCli(["audit", "--json"], state);
    expect(jsonMissing.exitCode).toBe(EXIT.USAGE);
    const missingParsed: { ok: boolean; error: string; code: number } = JSON.parse(jsonMissing.stdout.trim());
    expect(missingParsed.ok).toBe(false);
    expect(missingParsed.code).toBe(EXIT.USAGE);

    const jsonVerifyExtra = runCli(["audit", "verify", "extra", "--json"], state);
    expect(jsonVerifyExtra.exitCode).toBe(EXIT.USAGE);
    const verifyExtraParsed: { ok: boolean; error: string; code: number } = JSON.parse(
      jsonVerifyExtra.stdout.trim(),
    );
    expect(verifyExtraParsed.ok).toBe(false);
    expect(verifyExtraParsed.code).toBe(EXIT.USAGE);
  });

  test("verify on an empty state exits 0 with count 0", () => {
    const state = freshState();
    const result = runCli(["audit", "verify", "--json"], state);
    expect(result.exitCode).toBe(EXIT.OK);
    expect(JSON.parse(result.stdout.trim())).toEqual({ ok: true, count: 0 });
  });
});
