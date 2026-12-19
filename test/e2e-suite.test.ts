import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT } from "../src/core/exit.ts";
import { monotonicNs } from "../src/core/timing.ts";
import { hostedModelHits, pointerPathProblems } from "./e2e/suite/audit.ts";
import { OWNER_CHORDS, classifyOwnerBinds, judge, parseBinds, parseChord } from "./e2e/suite/binds.ts";
import type { Bind } from "./e2e/suite/binds.ts";
import { Failed, Inconclusive, SCENARIO_IDS, UsageError, exitOf, findVerdict, parseMode, verdictLine, verdictOf } from "./e2e/suite/ids.ts";
import { interruptByte } from "./tools/standin-agent.ts";

// The parts of test/e2e/run.ts that need no desktop: its command line, its
// verdicts, the stand-in agent of E4, E8's judgement of the binds and E12's
// source checks. Nothing here waits on time: the stand-in is awaited line by line.

const STANDIN = join(import.meta.dir, "tools", "standin-agent.ts");

describe("the runner's command line", () => {
  test("no argument runs E1 to E12; --only selects, in the suite's order", () => {
    expect(parseMode([])).toEqual({ kind: "all", only: SCENARIO_IDS });
    expect(parseMode(["--only", "E3,E1"])).toEqual({ kind: "all", only: ["E1", "E3"] });
    expect(parseMode(["--only", "E10"])).toEqual({ kind: "all", only: ["E10"] });
  });

  test("the guard's form names one scenario and a carry directory", () => {
    expect(parseMode(["--scenario", "E4", "--carry", "/tmp/c"])).toEqual({ kind: "scenario", id: "E4", carry: "/tmp/c" });
  });

  test.each([[["--only", "E13"]], [["--only", "E1,E1"]], [["--only"]], [["--only", "E1", "E2"]], [["--scenario", "E4"]], [["--scenario", "E1,E2", "--carry", "/c"]], [["E1"]]])(
    "%j is a usage error",
    (argv) => {
      expect(() => parseMode(argv)).toThrow(UsageError);
    },
  );
});

describe("verdicts", () => {
  test("returning passes, Inconclusive is inconclusive, anything else fails", () => {
    expect(verdictOf(null)).toEqual({ kind: "PASS" });
    expect(verdictOf(new Inconclusive("no quota\nleft"))).toEqual({ kind: "INCONCLUSIVE", reason: "no quota left" });
    expect(verdictOf(new Failed("late"))).toEqual({ kind: "FAIL", reason: "Failed: late" });
    expect(verdictOf(new TypeError("x"))).toEqual({ kind: "FAIL", reason: "TypeError: x" });
  });

  test("the exit status and line of each verdict", () => {
    expect([verdictOf(null), verdictOf(new Inconclusive("a")), verdictOf(new Failed("b"))].map(exitOf)).toEqual([EXIT.OK, EXIT.INCONCLUSIVE, EXIT.FAILURE]);
    expect(verdictLine("E2", verdictOf(new Inconclusive("no quota")))).toBe("E2 INCONCLUSIVE no quota");
  });

  test("only a scenario's own verdict line is found, not its evidence lines or another id's", () => {
    const lines = ["E1 - PASS in a note", "E10 PASS", "E1 FAIL Failed: late", "GUARD PASS"];
    expect(findVerdict("E1", lines)).toBe("E1 FAIL Failed: late");
    expect(findVerdict("E10", lines)).toBe("E10 PASS");
    expect(findVerdict("E2", lines)).toBeUndefined();
  });
});

interface Standin {
  readonly child: Bun.Subprocess<"pipe", "pipe", "pipe">;
  readonly lines: string[];
  line(pick: (line: string) => boolean): Promise<string>;
}

function startStandin(handoffJson: string, log: string): Standin {
  const child = Bun.spawn([process.execPath, "run", STANDIN, "--log", log], {
    env: { ...process.env, TANDEM_HANDOFF_JSON: handoffJson },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const lines: string[] = [];
  const waiting = new Set<() => void>();
  void (async () => {
    const decoder = new TextDecoder();
    let partial = "";
    for await (const chunk of child.stdout) {
      const split = (partial + decoder.decode(chunk, { stream: true })).split("\n");
      partial = split.pop() ?? "";
      lines.push(...split);
      for (const wake of [...waiting]) wake();
    }
  })();
  const line = (pick: (line: string) => boolean): Promise<string> =>
    new Promise((resolve) => {
      const check = (): void => {
        const found = lines.find(pick);
        if (found === undefined) return;
        waiting.delete(check);
        resolve(found);
      };
      waiting.add(check);
      check();
    });
  return { child, lines, line };
}

describe("the stand-in agent", () => {
  let dir = "";

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tandem-standin-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function handoffJson(key: string | null): string {
    const measured: unknown = JSON.parse(readFileSync(join(import.meta.dir, "..", "config", "defaults", "handoff.json"), "utf8"));
    const record = typeof measured === "object" && measured !== null ? { ...measured } : {};
    const turn = "real_turn" in record && typeof record.real_turn === "object" ? record.real_turn : {};
    const file = join(dir, "handoff.json");
    writeFileSync(file, JSON.stringify({ ...record, real_turn: { ...turn, interrupt_key: key } }));
    return file;
  }

  test("the recorded key names the byte the terminal delivers", () => {
    expect(interruptByte("escape")).toBe(0x1b);
    expect(interruptByte(null)).toBeNull();
    expect(() => interruptByte("hyper")).toThrow();
  });

  test("it echoes its input, and on the interrupt key prints INTERRUPTED with a CLOCK_MONOTONIC stamp and exits 0", async () => {
    const log = join(dir, "log");
    const standin = startStandin(handoffJson("escape"), log);
    await standin.line((line) => line.startsWith("TICK 0 "));
    standin.child.stdin.write("[tandem abc123] hello\r");
    await standin.line((line) => line.startsWith("INPUT ") && line.includes("[tandem abc123] hello"));
    const before = monotonicNs();
    standin.child.stdin.write("\x1b");
    expect(await standin.child.exited).toBe(0);
    const after = monotonicNs();
    const interrupted = await standin.line((line) => line.startsWith("INTERRUPTED "));
    expect(interrupted).toMatch(/^INTERRUPTED \d+$/);
    const stamp = BigInt(interrupted.split(" ")[1] ?? "");
    expect(stamp >= before && stamp <= after).toBe(true);
    expect(readFileSync(log, "utf8").split("\n")).toContain(interrupted);
  });

  test("with no key recorded, escape is only input, and a closed block's SIGTERM prints CLOSED and exits 0", async () => {
    const standin = startStandin(handoffJson(null), join(dir, "log"));
    await standin.line((line) => line.startsWith("TICK 0 "));
    standin.child.stdin.write("\x1bstill here");
    await standin.line((line) => line.includes("still here"));
    standin.child.kill("SIGTERM");
    expect(await standin.child.exited).toBe(0);
    expect(standin.lines.some((line) => /^CLOSED \d+$/.test(line))).toBe(true);
    expect(standin.lines.some((line) => line.startsWith("INTERRUPTED "))).toBe(false);
  });
});

describe("E8: the owner's binds", () => {
  const ownerBinds: Bind[] = OWNER_CHORDS.map((chord, at) => ({ modmask: chord.modmask ?? 8, key: chord.key.toUpperCase(), description: `owner bind ${at}` }));
  const tandemBind: Bind = { modmask: 68, key: "grave", description: "Tandem: give window" };
  const installed = ["F8", "SUPER + CTRL + Escape", "SUPER + CTRL + grave"];

  test("every owner chord answering with nothing of Tandem's on it passes", () => {
    const { rows, findings } = classifyOwnerBinds([...ownerBinds, tandemBind], installed);
    expect(findings).toEqual([]);
    expect(judge(findings)).toBe("pass");
    expect(rows.map((row) => row.descriptions.length)).toEqual(OWNER_CHORDS.map(() => 1));
  });

  test("a chord of hers that is gone is inconclusive and named", () => {
    const { findings } = classifyOwnerBinds(ownerBinds.filter((bind) => bind.key !== "D"), installed);
    expect(findings).toEqual([{ level: "inconclusive", what: "SUPER + D is no longer registered, and nothing of Tandem's is on it" }]);
    expect(judge(findings)).toBe("inconclusive");
  });

  test("a Tandem bind or an installed Tandem chord on one of her chords fails", () => {
    const taken = classifyOwnerBinds([...ownerBinds, { ...tandemBind, modmask: 64 }], installed).findings;
    expect(judge(taken)).toBe("fail");
    const chosen = classifyOwnerBinds(ownerBinds, [...installed, "SUPER + D"]).findings;
    expect(chosen).toEqual([{ level: "fail", what: "Tandem holds the owner's chord SUPER + D" }]);
  });

  test("chords parse to Hyprland's modifier bits, and the bind list keeps only well-formed entries", () => {
    expect(parseChord("SUPER + CTRL + SHIFT + grave")).toEqual({ modmask: 69, key: "grave" });
    expect(parseChord("F8")).toEqual({ modmask: 0, key: "F8" });
    expect(parseBinds([{ modmask: 8, key: "SPACE", description: "Toggle dictation" }, { key: "x" }, null, "bind"])).toEqual([{ modmask: 8, key: "SPACE", description: "Toggle dictation" }]);
    expect(parseBinds({})).toEqual([]);
  });
});

describe("E12: the source checks", () => {
  test("only the seat helper and its test may name a pointer path, and both must be found", () => {
    expect(pointerPathProblems("helpers/seat_input.py\nhelpers/test_seat_input.py\n")).toEqual([]);
    expect(pointerPathProblems("helpers/seat_input.py\nhelpers/test_seat_input.py\nsrc/seat/input.ts\n")).toEqual(["src/seat/input.ts names a host pointer path"]);
    expect(pointerPathProblems("helpers/seat_input.py\n")).toEqual(["helpers/test_seat_input.py was not found by the search"]);
  });

  test("any line grep prints for a hosted model is a hit", () => {
    expect(hostedModelHits("")).toEqual([]);
    expect(hostedModelHits("src/door/decider.ts:3:openai\n")).toEqual(["src/door/decider.ts:3:openai"]);
  });
});
