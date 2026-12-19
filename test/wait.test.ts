// allow: SIZE_OK — the single test file covering `tandem wait` and `tandem _note`
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decisionFilePath } from "../src/core/config.ts";
import { EXIT } from "../src/core/exit.ts";
import { readJournal } from "../src/core/journal.ts";
import { HANDED_TAG, ownedFile } from "../src/core/ownership.ts";
import { HANDED_KIND, run as note } from "../src/commands/_note.ts";
import { runWait } from "../src/commands/wait.ts";
import { FakeHypr, fixtureClients } from "./support/fake-hypr.ts";
import { manualTimers } from "./support/manual-timers.ts";
import type { ManualTimers } from "./support/manual-timers.ts";

const repoRoot = join(import.meta.dir, "..");
const binPath = join(repoRoot, "bin", "tandem");

const FX1 = "aaabb0bf1340";
const FX2 = "aaabb07a52f0";
const ID1 = "18000026";
const ID2 = "18000027";
const VAULT = "aaabb0c00002";
const VAULT_ID = "18000031";
const SPIKE = "special:tandem-spike";
const FIXTURE_CLASS = "^org\\.tandem\\.fixture$";
const WAITING = JSON.stringify({ waiting: true });
const TIMEOUT_MS = 7000;

const [client1, client2] = fixtureClients() as [Record<string, unknown>, Record<string, unknown>];
const vault = { ...client2, address: `0x${VAULT}`, stableId: VAULT_ID, class: "1Password", initialClass: "1Password", title: "private-vault", tags: [] };
const handed = (client: Record<string, unknown>): Record<string, unknown> => ({ ...client, tags: [HANDED_TAG] });

const ENV_NAMES = ["TANDEM_STATE_DIR", "TANDEM_CONFIG", "TANDEM_PRIVACY_EXPOSE_TITLES", "TANDEM_PRIVACY_DENY_CLASSES", "TANDEM_HYPR_JSON"] as const;

let fake: FakeHypr;
let base = "";
let out: string[] = [];
let err: string[] = [];
let atWaiting: () => void = () => undefined;
const savedEnv = new Map<string, string | undefined>();

beforeEach(async () => {
  fake = await FakeHypr.start();
  base = mkdtempSync(join(tmpdir(), "tandem-wait-"));
  for (const name of ENV_NAMES) {
    savedEnv.set(name, process.env[name]);
    delete process.env[name];
  }
  process.env["TANDEM_STATE_DIR"] = join(base, "state");
  process.env["TANDEM_CONFIG"] = join(base, "config");
  out = [];
  err = [];
  atWaiting = () => undefined;
  spyOn(console, "log").mockImplementation((line: unknown) => void out.push(String(line)));
  spyOn(console, "error").mockImplementation((line: unknown) => {
    err.push(String(line));
    if (line === WAITING) atWaiting();
  });
});

afterEach(async () => {
  mock.restore();
  await fake.stop();
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  savedEnv.clear();
  rmSync(base, { recursive: true, force: true });
});

interface Started {
  readonly exit: Promise<number>;
  /** Resolves when the command has printed its waiting line. */
  readonly waiting: Promise<void>;
  readonly timers: ManualTimers;
  /** How many event subscribers the compositor had when the line was printed. */
  readonly subscribersAtWaiting: () => number | null;
}

// Runs `tandem wait` with a seven second timeout that only the test can
// fire. `trigger` runs inside the write of the waiting line itself: an event
// caused there is seen only when the subscription was opened first.
function start(args: readonly string[], trigger: () => void = () => undefined): Started {
  const timers = manualTimers();
  let subscribers: number | null = null;
  const waiting = new Promise<void>((resolve) => {
    atWaiting = () => {
      subscribers = fake.subscriberCount;
      trigger();
      resolve();
    };
  });
  const exit = runWait([...args, "--timeout", String(TIMEOUT_MS / 1000)], { schedule: timers.schedule });
  return { exit, waiting, timers, subscribersAtWaiting: () => subscribers };
}

function printed(): Record<string, unknown> {
  expect(out).toHaveLength(1);
  return JSON.parse(out[0] ?? "") as Record<string, unknown>;
}

const clientsRequests = (): number => fake.requests.filter((request) => request === "j/clients").length;

function recordTagEvent(): void {
  const decision = JSON.parse(readFileSync(decisionFilePath("hypr"), "utf8")) as { tag: Record<string, unknown> };
  decision.tag["event"] = "^windowtag>>(?<address>[0-9a-f]+)$";
  const file = join(base, "hypr.json");
  writeFileSync(file, JSON.stringify(decision));
  process.env["TANDEM_HYPR_JSON"] = file;
}

describe("tandem wait on compositor events", () => {
  test("open: the subscription is live before the waiting line, and --class picks the window", async () => {
    fake.setClients([]);
    const wait = start(["--event", "open", "--class", FIXTURE_CLASS, "--json"], () => {
      fake.setClients([vault, client1]);
      fake.emit(`openwindow>>${VAULT},${SPIKE},1Password,private-vault`, `openwindow>>${FX1},${SPIKE},org.tandem.fixture,tandem-fixture-fx1`);
    });
    expect(await wait.exit).toBe(EXIT.OK);
    expect(wait.subscribersAtWaiting()).toBe(1);
    expect(err).toEqual([WAITING]);
    expect(printed()).toEqual({ event: "open", stable_id: ID1, class: "org.tandem.fixture", workspace: SPIKE, owned: false, handed: false });
    expect(wait.timers.pending).toHaveLength(0);
    await fake.when(() => fake.subscriberCount === 0);
  });

  test("open: the window list is read when an event names an unknown window, never otherwise", async () => {
    fake.setClients([]);
    const wait = start(["--event", "open", "--stable-id", ID2], () => {
      fake.setClients([client1, client2]);
      fake.emit(`openwindow>>${FX1},${SPIKE},org.tandem.fixture,a`, `urgent>>${FX1}`, `openwindow>>${FX2},${SPIKE},org.tandem.fixture,b`);
    });
    expect(await wait.exit).toBe(EXIT.OK);
    expect(printed()).toMatchObject({ event: "open", stable_id: ID2 });
    expect(clientsRequests()).toBe(2);
  });

  const BY_ID: readonly { readonly event: string; readonly line: (address: string) => string; readonly expected: Record<string, unknown> }[] = [
    { event: "close", line: (address) => `closewindow>>${address}`, expected: { workspace: SPIKE } },
    { event: "title", line: (address) => `windowtitlev2>>${address},retitled`, expected: { workspace: SPIKE } },
    { event: "active", line: (address) => `activewindowv2>>${address}`, expected: { workspace: SPIKE } },
    { event: "workspace", line: (address) => `movewindowv2>>${address},${SPIKE}2,${SPIKE}2`, expected: { workspace: `${SPIKE}2` } },
  ];

  for (const { event, line, expected } of BY_ID) {
    test(`${event}: --stable-id picks the window, and its title is withheld`, async () => {
      const wait = start(["--event", event, "--stable-id", ID1], () => fake.emit(line(FX2), line(FX1)));
      expect(await wait.exit).toBe(EXIT.OK);
      expect(wait.subscribersAtWaiting()).toBe(1);
      expect(printed()).toEqual({ event, stable_id: ID1, class: "org.tandem.fixture", owned: false, handed: false, ...expected });
      expect(clientsRequests()).toBe(1);
    });

    test(`${event}: --class picks the window`, async () => {
      fake.setClients([vault, client1]);
      const wait = start(["--event", event, "--class", "^org\\."], () => fake.emit(line(VAULT), line(FX1)));
      expect(await wait.exit).toBe(EXIT.OK);
      expect(printed()).toMatchObject({ event, stable_id: ID1 });
    });
  }

  test("title: a handed-over window's new title is told", async () => {
    fake.setClients([handed(client1), client2]);
    const wait = start(["--event", "title", "--stable-id", ID1], () => fake.emit(`windowtitlev2>>${FX1},re, titled`));
    expect(await wait.exit).toBe(EXIT.OK);
    expect(printed()).toMatchObject({ event: "title", stable_id: ID1, handed: true, title: "re, titled" });
  });

  test("title: privacy.expose_titles tells any window's new title", async () => {
    process.env["TANDEM_PRIVACY_EXPOSE_TITLES"] = "true";
    const wait = start(["--event", "title", "--stable-id", ID1], () => fake.emit(`windowtitlev2>>${FX1},retitled`));
    expect(await wait.exit).toBe(EXIT.OK);
    expect(printed()).toMatchObject({ title: "retitled" });
  });

  test("a denied window is redacted, and no class pattern matches it", async () => {
    process.env["TANDEM_PRIVACY_EXPOSE_TITLES"] = "true";
    fake.setClients([vault, client1]);
    const byId = start(["--event", "title", "--stable-id", VAULT_ID], () => fake.emit(`windowtitlev2>>${VAULT},secret`));
    expect(await byId.exit).toBe(EXIT.OK);
    expect(printed()).toEqual({ event: "title", stable_id: VAULT_ID, class: "redacted", workspace: SPIKE, owned: false, handed: false });

    out = [];
    const byClass = start(["--event", "title", "--class", "1Password|redacted"], () => fake.emit(`windowtitlev2>>${VAULT},secret`));
    await byClass.waiting;
    byClass.timers.fireOnly(TIMEOUT_MS);
    expect(await byClass.exit).toBe(EXIT.TIMEOUT);
    expect(out).toEqual([]);
  });

  test("a wait with no filter takes the first event of its kind", async () => {
    const wait = start(["--event", "close"], () => fake.emit(`windowtitlev2>>${FX2},x`, `closewindow>>${FX2}`, `closewindow>>${FX1}`));
    expect(await wait.exit).toBe(EXIT.OK);
    expect(printed()).toMatchObject({ event: "close", stable_id: ID2 });
  });

  test("no matching event is exit 3, and the subscription is closed", async () => {
    const wait = start(["--event", "open", "--class", "^no\\.such\\.app$", "--json"], () =>
      fake.emit(`openwindow>>${FX1},${SPIKE},org.tandem.fixture,a`),
    );
    await wait.waiting;
    wait.timers.fireOnly(TIMEOUT_MS);
    expect(await wait.exit).toBe(EXIT.TIMEOUT);
    expect(printed()).toMatchObject({ ok: false, code: EXIT.TIMEOUT });
    expect(wait.timers.pending).toHaveLength(0);
    await fake.when(() => fake.subscriberCount === 0);
  });

  test("a compositor that goes away ends the wait as a failure", async () => {
    const wait = start(["--event", "open"], () => fake.dropSubscribers());
    expect(await wait.exit).toBe(EXIT.FAILURE);
    expect(out).toEqual([]);
    expect(wait.timers.pending).toHaveLength(0);
  });

  test("no compositor is exit 7 and never says it is waiting", async () => {
    process.env["HYPRLAND_INSTANCE_SIGNATURE"] = "gone";
    const wait = start(["--event", "open"]);
    expect(await wait.exit).toBe(EXIT.UNSUPPORTED);
    expect(err).not.toContain(WAITING);
  });
});

describe("tandem wait --event handed, from the journal", () => {
  test("it returns when _note appends the record, watching the journal and not the event socket", async () => {
    fake.setClients([handed(client1), client2]);
    expect(note(["handed", ID1, "on"])).toBe(EXIT.OK);
    const wait = start(["--event", "handed", "--stable-id", ID1], () => {
      expect(note(["handed", ID2, "on"])).toBe(EXIT.OK);
      expect(note(["handed", ID1, "off"])).toBe(EXIT.OK);
    });
    expect(await wait.exit).toBe(EXIT.OK);
    expect(wait.subscribersAtWaiting()).toBe(0);
    expect(err).toEqual([WAITING]);
    expect(printed()).toEqual({
      event: "handed",
      stable_id: ID1,
      handed: false,
      class: "org.tandem.fixture",
      workspace: SPIKE,
      owned: false,
      title: "tandem-fixture-fx1",
    });
    expect(clientsRequests()).toBe(1);
    expect(wait.timers.pending).toHaveLength(0);
  });

  test("--class picks the window, and a denied window never matches", async () => {
    fake.setClients([handed(vault), handed(client2)]);
    const wait = start(["--event", "handed", "--class", "."], () => {
      note(["handed", VAULT_ID, "on"]);
      note(["handed", ID2, "on"]);
    });
    expect(await wait.exit).toBe(EXIT.OK);
    expect(printed()).toMatchObject({ event: "handed", stable_id: ID2, handed: true, title: "tandem-fixture-fx2" });
  });

  test("a record for a window that is already gone still answers a wait for its id", async () => {
    fake.setClients([]);
    const wait = start(["--event", "handed", "--stable-id", ID1], () => note(["handed", ID1, "on"]));
    expect(await wait.exit).toBe(EXIT.OK);
    expect(printed()).toEqual({ event: "handed", stable_id: ID1, handed: true });
  });

  test("no record is exit 3", async () => {
    const wait = start(["--event", "handed", "--stable-id", ID1], () => note(["handed", ID2, "on"]));
    await wait.waiting;
    wait.timers.fireOnly(TIMEOUT_MS);
    expect(await wait.exit).toBe(EXIT.TIMEOUT);
    expect(out).toEqual([]);
    expect(clientsRequests()).toBe(0);
    expect(wait.timers.pending).toHaveLength(0);
  });

  test("bin/tandem wait returns when bin/tandem _note runs", async () => {
    mock.restore();
    const spawn = (args: readonly string[]) =>
      Bun.spawn([binPath, ...args], { cwd: repoRoot, env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
    const wait = spawn(["wait", "--event", "handed", "--stable-id", ID1, "--timeout", "15", "--json"]);
    const stdout = new Response(wait.stdout).text();
    let stderr = "";
    const decoder = new TextDecoder();
    for await (const chunk of wait.stderr) {
      stderr += decoder.decode(chunk, { stream: true });
      if (stderr.includes(WAITING)) break;
    }
    expect(stderr).toContain(WAITING);
    const noted = spawn(["_note", "handed", ID1, "on", "--json"]);
    expect(await noted.exited).toBe(EXIT.OK);
    expect(JSON.parse(await new Response(noted.stdout).text())).toEqual({ ok: true, kind: HANDED_KIND, stable_id: ID1, handed: true });
    expect(await wait.exited).toBe(EXIT.OK);
    expect(JSON.parse(await stdout)).toMatchObject({ event: "handed", stable_id: ID1, handed: true });
  });
});

describe("tandem wait --event handed, from a recorded tag event", () => {
  test("it returns when a tag event leaves a window handed over", async () => {
    recordTagEvent();
    const wait = start(["--event", "handed", "--class", FIXTURE_CLASS], () => {
      note(["handed", ID1, "on"]);
      fake.emit(`windowtag>>${FX2}`);
      void fake.when(() => clientsRequests() === 2).then(() => {
        fake.setClients([handed(client1), client2]);
        fake.emit(`windowtag>>${FX1}`);
      });
    });
    expect(await wait.exit).toBe(EXIT.OK);
    expect(wait.subscribersAtWaiting()).toBe(1);
    expect(printed()).toEqual({
      event: "handed",
      stable_id: ID1,
      handed: true,
      class: "org.tandem.fixture",
      workspace: SPIKE,
      owned: false,
      title: "tandem-fixture-fx1",
    });
    expect(clientsRequests()).toBe(3);
  });

  test("taking a window back is reported with handed false", async () => {
    recordTagEvent();
    fake.setClients([handed(client1), client2]);
    const wait = start(["--event", "handed", "--stable-id", ID1], () => {
      fake.setClients([client1, client2]);
      fake.emit(`windowtag>>${FX1}`);
    });
    expect(await wait.exit).toBe(EXIT.OK);
    const result = printed();
    expect(result).toMatchObject({ event: "handed", stable_id: ID1, handed: false });
    expect(result).not.toHaveProperty("title");
  });
});

describe("tandem wait usage", () => {
  test("bad arguments are exit 2 before anything is opened", async () => {
    const bad: readonly (readonly string[])[] = [
      [],
      ["--event"],
      ["--event", "focus"],
      ["--event", "open", "--class", "("],
      ["--event", "open", "--class", "a", "--stable-id", "1"],
      ["--event", "open", "--stable-id", ""],
      ["--event", "open", "--timeout", "0"],
      ["--event", "open", "--timeout", "-1"],
      ["--event", "open", "--timeout", "soon"],
      ["--event", "open", "--timeout", ""],
      ["--event", "open", "--event", "close"],
      ["--event", "open", "--bogus"],
      ["open"],
    ];
    for (const argv of bad) expect(await runWait(argv)).toBe(EXIT.USAGE);
    expect(out).toEqual([]);
    expect(await runWait(["--event", "open", "--class", "(", "--json"])).toBe(EXIT.USAGE);
    expect(printed()).toMatchObject({ ok: false, code: EXIT.USAGE, reason: "usage" });
    expect(err).not.toContain(WAITING);
    expect(fake.requests).toHaveLength(0);
    expect(fake.subscriberCount).toBe(0);
  });

  test("a usage json error carries reason usage", async () => {
    expect(await runWait(["--event", "open", "--class", "(", "--json"])).toBe(EXIT.USAGE);
    expect(printed()).toMatchObject({ ok: false, code: EXIT.USAGE, reason: "usage" });
  });

  test("--json where a flag's value belongs is a missing value, not the value", async () => {
    const missing: readonly (readonly string[])[] = [
      ["--event", "--json"],
      ["--event", "open", "--class", "--json"],
      ["--event", "open", "--stable-id", "--json"],
      ["--event", "open", "--timeout", "--json"],
    ];
    for (const argv of missing) {
      out = [];
      expect(await runWait(argv)).toBe(EXIT.USAGE);
      expect(printed()).toMatchObject({ ok: false, code: EXIT.USAGE, reason: "usage", error: `${argv.at(-2)} needs a value` });
    }
    expect(fake.subscriberCount).toBe(0);
  });

  test("a HyprError json error carries its code as reason", async () => {
    process.env["HYPRLAND_INSTANCE_SIGNATURE"] = "gone";
    expect(await runWait(["--event", "open", "--json"])).toBe(EXIT.UNSUPPORTED);
    expect(printed()).toMatchObject({ ok: false, code: EXIT.UNSUPPORTED, reason: "unreachable" });
    expect(err).not.toContain(WAITING);
  });
});

describe("tandem _note", () => {
  test("handed on and off append window.handed records and touch nothing else", () => {
    expect(note(["handed", ID1, "on"])).toBe(EXIT.OK);
    expect(note(["handed", ID1, "off", "--json"])).toBe(EXIT.OK);
    expect(printed()).toEqual({ ok: true, kind: HANDED_KIND, stable_id: ID1, handed: false });
    const records = readJournal();
    expect(records.map((record) => [record.kind, record.target])).toEqual([
      [HANDED_KIND, { stable_id: ID1, handed: true }],
      [HANDED_KIND, { stable_id: ID1, handed: false }],
    ]);
    expect(records.every((record) => record.ctl_epoch === 0)).toBe(true);
    expect(fake.requests).toHaveLength(0);
    expect(fake.dispatches).toHaveLength(0);
    expect(existsSync(ownedFile())).toBe(false);
  });

  test("bad arguments are exit 2 and append nothing", () => {
    const bad: readonly (readonly string[])[] = [
      [],
      ["handed"],
      ["handed", ID1],
      ["handed", ID1, "maybe"],
      ["handed", "not an id", "on"],
      ["handed", "../1", "on"],
      ["handed", ID1, "on", "extra"],
      ["owned", ID1, "on"],
    ];
    for (const argv of bad) expect(note(argv)).toBe(EXIT.USAGE);
    expect(out).toEqual([]);
    expect(note(["handed", ID1, "maybe", "--json"])).toBe(EXIT.USAGE);
    expect(printed()).toMatchObject({ ok: false, code: EXIT.USAGE });
    expect(readJournal()).toEqual([]);
  });

  test("it is a command of the program that help does not list", async () => {
    mock.restore();
    const help = Bun.spawn([binPath, "help", "--json"], { cwd: repoRoot, env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
    const listed = JSON.parse(await new Response(help.stdout).text()) as { commands: { name: string }[] };
    const names = listed.commands.map((command) => command.name);
    expect(names).toContain("wait");
    expect(names).toContain("windows");
    expect(names).not.toContain("_note");
    const child = Bun.spawn([binPath, "_note", "handed", ID2, "off"], { cwd: repoRoot, env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
    expect(await child.exited).toBe(EXIT.OK);
    expect(await new Response(child.stdout).text()).toBe("");
    expect(readJournal().map((record) => record.target)).toEqual([{ stable_id: ID2, handed: false }]);
  });
});
