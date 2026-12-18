import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { startTicks } from "../src/core/state.ts";
import { mintRef, observeWorld, verify, verifyIn } from "../src/core/target.ts";
import type { World } from "../src/core/target.ts";
import { fingerprintOf, parseWindows } from "../src/hypr/windows.ts";
import type { HyprWindow } from "../src/hypr/windows.ts";
import { FakeHypr, fixtureClients } from "./support/fake-hypr.ts";

const [windowA, windowB] = parseWindows(fixtureClients()) as [HyprWindow, HyprWindow];

function world(change: Partial<World> = {}, ticks: Readonly<Record<number, string>> = {}): World {
  const table: Readonly<Record<number, string>> = { [windowA.pid]: "1000", [windowB.pid]: "2000", ...ticks };
  return { instance: "inst-a", windows: [windowA, windowB], startTicks: (pid) => table[pid] ?? null, ...change };
}

function refToA() {
  const ref = mintRef(windowA, world());
  if (ref === null) throw new Error("window A has a fingerprint in this world");
  return ref;
}

// Lines of a child's stdout, one per call.
function lineReader(stream: ReadableStream<Uint8Array>): () => Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  return async () => {
    for (;;) {
      const split = buffered.indexOf("\n");
      if (split >= 0) {
        const line = buffered.slice(0, split);
        buffered = buffered.slice(split + 1);
        return line;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error("the child ended before its next line");
      buffered += decoder.decode(value, { stream: true });
    }
  };
}

describe("fingerprint", () => {
  test("the window model keeps identity and fingerprint fields from the clients reply", () => {
    expect(windowA).toMatchObject({
      stable_id: "18000026",
      address: "0xaaabb0bf1340",
      pid: 1170972,
      initial_class: "org.tandem.fixture",
      workspace: "special:tandem-spike",
      tags: ["omarchy-titlebar*", "tandem-spike"],
    });
    expect(windowB.stable_id).toBe("18000027");
  });

  test("a malformed clients reply is bad_reply, never a window with holes", () => {
    const [client] = fixtureClients();
    for (const broken of [{}, [{ ...client, stableId: "" }], [{ ...client, pid: "12" }], [{ ...client, tags: [1] }]]) {
      expect(() => parseWindows(broken)).toThrow(expect.objectContaining({ code: "bad_reply" }));
    }
  });

  test("start_ticks is field 22 even when the process name holds spaces and parentheses", async () => {
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { writeFileSync } from "node:fs";
         process.stdout.write("started\\n");
         for await (const _ of console) {
           writeFileSync("/proc/self/comm", "a b) (c d");
           process.stdout.write("renamed\\n");
         }`,
      ],
      { stdin: "pipe", stdout: "pipe", stderr: "inherit" },
    );
    try {
      const nextLine = lineReader(child.stdout);
      expect(await nextLine()).toBe("started");
      // While the name is one plain word, counting fields by spaces is safe.
      const plain = readFileSync(`/proc/${child.pid}/stat`, "utf8").split(" ");
      expect(plain[1]).toMatch(/^\([^ ()]+\)$/);
      const field22 = plain[21];

      child.stdin.write("rename\n");
      child.stdin.flush();
      expect(await nextLine()).toBe("renamed");
      expect(readFileSync(`/proc/${child.pid}/stat`, "utf8")).toContain("(a b) (c d)");

      const window: HyprWindow = { ...windowA, pid: child.pid };
      expect(fingerprintOf(window)).toEqual({
        pid: child.pid,
        start_ticks: field22 ?? "",
        initial_class: windowA.initial_class,
      });
    } finally {
      child.stdin.end();
      await child.exited;
    }
  });

  test("a window whose process is gone has no fingerprint and cannot be referenced", async () => {
    const child = Bun.spawn(["true"], { stdin: "ignore", stdout: "ignore" });
    await child.exited;
    expect(fingerprintOf({ ...windowA, pid: child.pid })).toBeNull();
    expect(mintRef(windowA, world({ startTicks: () => null }))).toBeNull();
  });
});

describe("verifyIn", () => {
  test("a reference is the instance, the stable id and the fingerprint", () => {
    expect(refToA()).toEqual({
      instance: "inst-a",
      stable_id: windowA.stable_id,
      fingerprint: { pid: windowA.pid, start_ticks: "1000", initial_class: windowA.initial_class },
    });
  });

  test("the unchanged window verifies ok", () => {
    expect(verifyIn(refToA(), world())).toEqual({ status: "ok", window: windowA });
  });

  test("another instance is stale", () => {
    expect(verifyIn(refToA(), world({ instance: "inst-b" }))).toEqual({ status: "stale", reason: "instance" });
  });

  test("a window that is gone is stale", () => {
    expect(verifyIn(refToA(), world({ windows: [windowB] }))).toEqual({ status: "stale", reason: "gone" });
  });

  test("a changed pid is stale", () => {
    const moved = { ...windowA, pid: windowB.pid };
    expect(verifyIn(refToA(), world({ windows: [moved, windowB] }, { [windowB.pid]: "1000" }))).toEqual({
      status: "stale",
      reason: "fingerprint",
    });
  });

  test("a changed process start time is stale: the pid was given to another process", () => {
    expect(verifyIn(refToA(), world({}, { [windowA.pid]: "1001" }))).toEqual({ status: "stale", reason: "fingerprint" });
  });

  test("a process that is gone is stale", () => {
    expect(verifyIn(refToA(), world({ startTicks: () => null }))).toEqual({ status: "stale", reason: "fingerprint" });
  });

  test("a changed initial class is stale", () => {
    const reclassed = { ...windowA, initial_class: "org.other.app" };
    expect(verifyIn(refToA(), world({ windows: [reclassed, windowB] }))).toEqual({ status: "stale", reason: "fingerprint" });
  });

  test("it never rebinds to a window that only looks the same", () => {
    const twin = { ...windowA, stable_id: "18000099" };
    expect(verifyIn(refToA(), world({ windows: [twin, windowB] }))).toEqual({ status: "stale", reason: "gone" });

    const changed = { ...windowA, initial_class: "org.other.app" };
    expect(verifyIn(refToA(), world({ windows: [changed, twin] }))).toEqual({ status: "stale", reason: "fingerprint" });
  });
});

describe("verify against the compositor", () => {
  let fake: FakeHypr | null = null;

  afterEach(async () => {
    await fake?.stop();
    fake = null;
  });

  test("a minted reference verifies ok, then stale once its window is gone or replaced", async () => {
    const [clientA, clientB] = fixtureClients();
    const live = { ...clientA, pid: process.pid };
    fake = await FakeHypr.start({ clients: [live, clientB] });

    const observed = await observeWorld();
    expect(observed.instance).toBe(fake.instance);
    const window = observed.windows.find((candidate) => candidate.stable_id === "18000026");
    if (window === undefined) throw new Error("the fake lists window 18000026");
    const ref = mintRef(window, observed);
    if (ref === null) throw new Error("this process is alive");
    expect(ref.fingerprint).toEqual({
      pid: process.pid,
      start_ticks: startTicks(process.pid) ?? "",
      initial_class: "org.tandem.fixture",
    });

    expect(await verify(ref)).toEqual({ status: "ok", window });

    fake.setClients([{ ...live, stableId: "18000099" }, clientB]);
    expect(await verify(ref)).toEqual({ status: "stale", reason: "gone" });

    fake.setClients([{ ...live, initialClass: "org.other.app" }, clientB]);
    expect(await verify(ref)).toEqual({ status: "stale", reason: "fingerprint" });

    expect(await verify({ ...ref, instance: "an-earlier-instance" })).toEqual({ status: "stale", reason: "instance" });
  });
});
