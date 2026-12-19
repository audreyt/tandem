// allow: SIZE_OK — the plan names this one file for instance resolution, requests and the event stream
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import type { Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT } from "../src/core/exit.ts";
import { loadHyprDecision } from "../src/hypr/decision.ts";
import { EventStream, parseEventLine, takeLines, waitFor } from "../src/hypr/events.ts";
import type { HyprEvent } from "../src/hypr/events.ts";
import { HyprError, JSON_QUERIES, queryJson, resolveInstance } from "../src/hypr/ipc.ts";
import { FakeHypr, NO_REPLY, fixtureClients, fixtureEventLines, fixtureText } from "./support/fake-hypr.ts";
import { manualTimers } from "./support/manual-timers.ts";
import { rejection } from "./support/rejection.ts";

const FX1 = "aaabb0bf1340";
const FX2 = "aaabb07a52f0";
const grammar = loadHyprDecision().event_grammar;

let fake: FakeHypr;
const scratch: string[] = [];
const servers: Server[] = [];

beforeEach(async () => {
  fake = await FakeHypr.start();
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  await fake.stop();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function thrown(fn: () => unknown): HyprError {
  try {
    fn();
  } catch (e) {
    if (e instanceof HyprError) return e;
    throw e;
  }
  throw new Error("expected a HyprError");
}

/** The directory of a running compositor: its request socket accepts connections. */
async function liveInstance(runtimeDir: string, name: string): Promise<void> {
  const dir = join(runtimeDir, "hypr", name);
  mkdirSync(dir, { recursive: true });
  const server = createServer();
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(join(dir, ".socket.sock"), resolve);
  });
}

/** What an exited compositor leaves behind: the event socket's file and the log, no request socket. */
function staleInstance(runtimeDir: string, name: string): string {
  const dir = join(runtimeDir, "hypr", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".socket2.sock"), "");
  writeFileSync(join(dir, "hyprland.log"), "");
  return dir;
}

const isOpenOf = (address: string) => (event: HyprEvent): boolean => event.kind === "open" && event.address === address;
const isCloseOf = (address: string) => (event: HyprEvent): boolean => event.kind === "close" && event.address === address;

describe("instance resolution", () => {
  test("the environment variable names the instance", () => {
    const instance = resolveInstance({ XDG_RUNTIME_DIR: "/run/user/1", HYPRLAND_INSTANCE_SIGNATURE: "abc_17_42" });
    expect(instance).toEqual({ signature: "abc_17_42", dir: "/run/user/1/hypr/abc_17_42" });
  });

  test("without the variable the only directory is the instance", () => {
    writeFileSync(join(fake.runtimeDir, "hypr", "stray-file"), "");
    expect(resolveInstance({ XDG_RUNTIME_DIR: fake.runtimeDir })).toEqual({
      signature: fake.instance,
      dir: join(fake.runtimeDir, "hypr", fake.instance),
    });
  });

  test("several running instances without the variable is an error that names them", async () => {
    await liveInstance(fake.runtimeDir, "other1");
    staleInstance(fake.runtimeDir, "stale1");
    const error = thrown(() => resolveInstance({ XDG_RUNTIME_DIR: fake.runtimeDir }));
    expect(error.code).toBe("ambiguous_instance");
    expect(error.exitCode).toBe(EXIT.USAGE);
    expect(error.message).toContain("other1");
    expect(error.message).toContain(fake.instance);
    expect(error.message).not.toContain("stale1");
  });

  test("directories an exited compositor left behind are not instances", () => {
    for (const name of ["stale1", "stale2", "stale3"]) staleInstance(fake.runtimeDir, name);
    writeFileSync(join(staleInstance(fake.runtimeDir, "stale4"), ".socket.sock"), "not a socket");
    expect(resolveInstance({ XDG_RUNTIME_DIR: fake.runtimeDir })).toEqual({
      signature: fake.instance,
      dir: join(fake.runtimeDir, "hypr", fake.instance),
    });
  });

  test("only left-over directories is no instance", () => {
    const runtime = mkdtempSync(join(tmpdir(), "tandem-hypr-stale-"));
    scratch.push(runtime);
    staleInstance(runtime, "stale1");
    writeFileSync(join(staleInstance(runtime, "stale2"), ".socket.sock"), "not a socket");
    const none = thrown(() => resolveInstance({ XDG_RUNTIME_DIR: runtime }));
    expect([none.code, none.exitCode]).toEqual(["no_instance", EXIT.UNSUPPORTED]);
  });

  test("several directories with the variable resolve to the named one", () => {
    mkdirSync(join(fake.runtimeDir, "hypr", "other1"));
    const instance = resolveInstance({ XDG_RUNTIME_DIR: fake.runtimeDir, HYPRLAND_INSTANCE_SIGNATURE: "other1" });
    expect(instance.signature).toBe("other1");
  });

  test("no directory, no runtime dir and an unsafe name are each their own error", () => {
    const empty = mkdtempSync(join(tmpdir(), "tandem-hypr-empty-"));
    scratch.push(empty);
    const none = thrown(() => resolveInstance({ XDG_RUNTIME_DIR: empty }));
    expect([none.code, none.exitCode]).toEqual(["no_instance", EXIT.UNSUPPORTED]);
    expect(thrown(() => resolveInstance({})).code).toBe("no_runtime_dir");
    expect(thrown(() => resolveInstance({ XDG_RUNTIME_DIR: "" })).code).toBe("no_runtime_dir");
    for (const unsafe of ["../elsewhere", "a/b", "..", "."]) {
      expect(thrown(() => resolveInstance({ XDG_RUNTIME_DIR: empty, HYPRLAND_INSTANCE_SIGNATURE: unsafe })).code).toBe(
        "invalid_instance",
      );
    }
  });
});

describe("requests", () => {
  test("each query gets its own reply, as parsed JSON", async () => {
    for (const query of JSON_QUERIES) fake.setReply(query, JSON.stringify({ answered: query }));
    for (const query of JSON_QUERIES) expect(await queryJson(query)).toEqual({ answered: query });
  });

  test("clients answers the recorded windows and a clean compositor has no config errors", async () => {
    expect(await queryJson("clients")).toEqual(fixtureClients());
    expect(await queryJson("configerrors")).toEqual([""]);
  });

  test("a reply set by the test is what the query returns", async () => {
    fake.setReply("monitors", fixtureText("monitors-dpms-off.json"));
    expect(await queryJson("monitors")).toEqual(JSON.parse(fixtureText("monitors-dpms-off.json")));
  });

  test("a reply that is not JSON is bad_reply", async () => {
    fake.setReply("layers", "not json");
    expect(await rejection(queryJson("layers"))).toMatchObject({ code: "bad_reply", exitCode: EXIT.FAILURE });
  });

  test("an instance with no socket is unreachable", async () => {
    const gone = { signature: "gone", dir: join(fake.runtimeDir, "hypr", "gone") };
    expect(await rejection(queryJson("clients", { instance: gone }))).toMatchObject({
      code: "unreachable",
      exitCode: EXIT.UNSUPPORTED,
    });
  });

  test("a request with no reply times out through the injected timer", async () => {
    fake.setReply("binds", NO_REPLY);
    const timers = manualTimers();
    const pending = queryJson("binds", { schedule: timers.schedule });
    await fake.when(() => fake.requests.includes("j/binds"));
    timers.fireOnly(5000);
    expect(await rejection(pending)).toMatchObject({ code: "timeout", exitCode: EXIT.TIMEOUT });
    expect(timers.pending).toHaveLength(0);
  });
});

describe("event lines", () => {
  // One entry per line of test/fixtures/hypr/events.txt, in file order.
  const RECORDED_KINDS: readonly HyprEvent["kind"][] = [
    "other", "title", "other", "open",
    "other", "title", "other", "open",
    "other", "title", "other", "move", "other",
    "close", "close",
  ];

  test("every recorded line parses, to the kind the grammar gives it", () => {
    const lines = fixtureEventLines();
    const events = lines.map((line) => parseEventLine(line, grammar));
    expect(events.map((event) => event?.kind)).toEqual([...RECORDED_KINDS]);
    expect(events.map((event) => event?.line)).toEqual(lines);
    for (const event of events) {
      if (event?.kind === "other") expect(`${event.name}>>${event.data}`).toBe(event.line);
    }
  });

  test("recorded lines carry their fields", () => {
    const events = fixtureEventLines().map((line) => parseEventLine(line, grammar));
    expect(events[3]).toEqual({
      kind: "open",
      line: `openwindow>>${FX1},special:tandem-spike,org.tandem.fixture,tandem-fixture-fx1`,
      address: FX1,
      workspace_address: "special:tandem-spike",
      class: "org.tandem.fixture",
      title: "tandem-fixture-fx1",
    });
    expect(events[9]).toMatchObject({ kind: "title", address: FX1, title: "tandem-fixture-fx1-retitled" });
    expect(events[11]).toMatchObject({
      kind: "move",
      address: FX1,
      workspace_address: "special:tandem-spike2",
      workspace: "special:tandem-spike2",
    });
    expect(events[12]).toMatchObject({ kind: "other", name: "changefloatingmode", data: `${FX1},0` });
    expect(events[14]).toMatchObject({ kind: "close", address: FX2 });
  });

  test("the guard's recorded lines parse: only the v2 form is the active event", () => {
    const lines = fixtureText("guard-active-fixture.txt").split("\n").filter((line) => line !== "");
    const events = lines.map((line) => parseEventLine(line, grammar));
    expect(events.map((event) => event?.kind)).toEqual(["open", "other", "active"]);
    expect(events[2]).toMatchObject({ kind: "active", address: "55d0c0ffee00" });
  });

  test("forms the recording did not contain", () => {
    expect(parseEventLine("activewindowv2>>", grammar)).toMatchObject({ kind: "active", address: "" });
    expect(parseEventLine("openlayer>>tandem-captions", grammar)).toMatchObject({
      kind: "layer_open",
      namespace: "tandem-captions",
    });
    expect(parseEventLine(`windowtitlev2>>${FX1},a, b >> c`, grammar)).toMatchObject({ kind: "title", title: "a, b >> c" });
  });

  test("a line that is not NAME>>DATA is no event", () => {
    for (const line of ["", "garbage", ">>no-name", "openwindow"]) expect(parseEventLine(line, grammar)).toBeNull();
  });

  test("lines survive any chunking of the stream", () => {
    const lines = fixtureEventLines();
    const stream = `${lines.join("\n")}\n`;
    for (const size of [1, 2, 3, 7, 64, stream.length]) {
      const seen: string[] = [];
      let partial = "";
      for (let at = 0; at < stream.length; at += size) {
        const taken = takeLines(partial, stream.slice(at, at + size));
        seen.push(...taken.lines);
        partial = taken.partial;
      }
      expect(seen).toEqual(lines);
      expect(partial).toBe("");
    }
  });

  test("an unfinished line stays in the tail until its newline arrives", () => {
    const first = takeLines("", "closewindow>>aaa\nopenwin");
    expect(first).toEqual({ lines: ["closewindow>>aaa"], partial: "openwin" });
    expect(takeLines(first.partial, "dow>>b,c,d,e\n")).toEqual({ lines: ["openwindow>>b,c,d,e"], partial: "" });
  });
});

describe("event stream", () => {
  test("connect is live only after its marker came back", async () => {
    const stream = await EventStream.connect();
    expect(fake.subscriberCount).toBe(1);
    expect(fake.dispatches).toHaveLength(1);
    expect(fake.dispatches[0]?.actions.map((action) => action.name)).toEqual(["event"]);
    stream.close();
    await fake.when(() => fake.subscriberCount === 0);
  });

  test("a waiter registered before the trigger gets the event", async () => {
    const stream = await EventStream.connect();
    const opened = stream.waitFor(isOpenOf(FX2), 1000);
    const closed = stream.waitFor(isCloseOf(FX1), 1000);
    fake.emit(...fixtureEventLines());
    expect(await opened).toMatchObject({ kind: "open", address: FX2, title: "tandem-fixture-fx2" });
    expect(await closed).toMatchObject({ kind: "close", address: FX1 });
    stream.close();
  });

  test("partial and malformed chunks on the socket still yield whole events", async () => {
    const stream = await EventStream.connect();
    const opened = stream.waitFor(isOpenOf(FX1), 1000);
    const closed = stream.waitFor(isCloseOf(FX1), 1000);
    fake.emitRaw(`openwindow>>${FX1},special:tandem-spike,org.tandem.fix`);
    fake.emitRaw(`ture,tandem-fixture-fx1\ngarbage\n>>x\n\nclosewindow>>${FX1}\n`);
    expect(await opened).toMatchObject({ class: "org.tandem.fixture", title: "tandem-fixture-fx1" });
    expect(await closed).toMatchObject({ kind: "close", address: FX1 });
    stream.close();
  });

  test("a wait times out through the injected timer and leaves the stream usable", async () => {
    const timers = manualTimers();
    const stream = await EventStream.connect({ schedule: timers.schedule });
    const never = stream.waitFor(() => false, 1234);
    timers.fireOnly(1234);
    expect(await rejection(never)).toMatchObject({ code: "timeout", exitCode: EXIT.TIMEOUT });
    const closed = stream.waitFor(isCloseOf(FX2), 1000);
    fake.emit(`closewindow>>${FX2}`);
    expect(await closed).toMatchObject({ address: FX2 });
    stream.close();
    expect(timers.pending).toHaveLength(0);
  });

  test("an abort rejects the wait and removes its timer", async () => {
    const timers = manualTimers();
    const stream = await EventStream.connect({ schedule: timers.schedule });
    const controller = new AbortController();
    const waiting = stream.waitFor(() => true, 1000, controller.signal);
    controller.abort();
    expect(await rejection(waiting)).toMatchObject({ code: "aborted" });
    expect(timers.pending).toHaveLength(0);
    expect(await rejection(stream.waitFor(() => true, 1000, controller.signal))).toMatchObject({ code: "aborted" });
    stream.close();
  });

  test("close rejects pending waits and the socket goes away", async () => {
    const stream = await EventStream.connect();
    const waiting = stream.waitFor(() => false, 1000);
    stream.close();
    expect(await rejection(waiting)).toMatchObject({ code: "closed" });
    await fake.when(() => fake.subscriberCount === 0);
    expect(await rejection(stream.waitFor(() => true, 1000))).toMatchObject({ code: "closed" });
  });

  test("a compositor that goes away rejects pending waits", async () => {
    const stream = await EventStream.connect();
    const waiting = stream.waitFor(() => false, 1000);
    fake.dropSubscribers();
    expect(await rejection(waiting)).toMatchObject({ code: "io" });
    stream.close();
  });

  test("a rejected marker fails connect and leaves no socket", async () => {
    fake.setReply("dispatch", "error: refused");
    expect(await rejection(EventStream.connect())).toMatchObject({ code: "dispatch_rejected" });
    await fake.when(() => fake.subscriberCount === 0);
  });

  test("a marker that is never echoed fails connect with a timeout", async () => {
    fake.setReply("dispatch", "ok");
    const timers = manualTimers();
    const connecting = EventStream.connect({ schedule: timers.schedule });
    await fake.when(() => fake.dispatches.length === 1);
    // The marker's reply has arrived once its request timer is gone; the
    // one timer left is the wait for the echo.
    await timers.when(() => timers.pending.length === 1);
    timers.fireOnly(5000);
    expect(await rejection(connecting)).toMatchObject({ code: "timeout", exitCode: EXIT.TIMEOUT });
    await fake.when(() => fake.subscriberCount === 0);
  });
});

describe("waitFor on its own connection", () => {
  test("it is subscribed when it resolves and closes its socket on a match", async () => {
    const waiting = await waitFor(isOpenOf(FX1), 1000);
    expect(fake.subscriberCount).toBe(1);
    fake.emit(...fixtureEventLines());
    expect(await waiting.event).toMatchObject({ kind: "open", address: FX1 });
    await fake.when(() => fake.subscriberCount === 0);
  });

  test("it closes its socket on a timeout", async () => {
    const timers = manualTimers();
    const waiting = await waitFor(() => false, 777, { schedule: timers.schedule });
    timers.fireOnly(777);
    expect(await rejection(waiting.event)).toMatchObject({ code: "timeout" });
    await fake.when(() => fake.subscriberCount === 0);
  });

  test("it closes its socket on an abort", async () => {
    const controller = new AbortController();
    const waiting = await waitFor(() => false, 1000, { signal: controller.signal });
    controller.abort();
    expect(await rejection(waiting.event)).toMatchObject({ code: "aborted" });
    await fake.when(() => fake.subscriberCount === 0);
  });
});
