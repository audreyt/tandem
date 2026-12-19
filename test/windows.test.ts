import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT } from "../src/core/exit.ts";
import { HANDED_TAG, recordOwned } from "../src/core/ownership.ts";
import { mintRef, observeWorld } from "../src/core/target.ts";
import { run } from "../src/commands/windows.ts";
import { FakeHypr, fixtureClients } from "./support/fake-hypr.ts";

const repoRoot = join(import.meta.dir, "..");
const binPath = join(repoRoot, "bin", "tandem");

const OWNED_ID = "18000026";
const HANDED_ID = "18000027";
const OTHER_ID = "18000030";
const DENIED_ID = "18000031";
const SPIKE = "special:tandem-spike";

// Four windows: one Tandem opened (its pid is this process, so its
// fingerprint can be read), one the owner handed over, one that is neither,
// and a password manager.
function clients(deniedTags: readonly string[] = []): Record<string, unknown>[] {
  const [first, second] = fixtureClients() as [Record<string, unknown>, Record<string, unknown>];
  return [
    { ...first, pid: process.pid },
    { ...second, tags: ["omarchy-titlebar*", HANDED_TAG] },
    { ...second, address: "0xaaabb0c00001", stableId: OTHER_ID, class: "org.other.app", initialClass: "org.other.app", title: "private-other", tags: [] },
    { ...second, address: "0xaaabb0c00002", stableId: DENIED_ID, class: "1Password", initialClass: "1Password", title: "private-vault", tags: [...deniedTags] },
  ];
}

const ENV_NAMES = ["TANDEM_STATE_DIR", "TANDEM_CONFIG", "TANDEM_PRIVACY_EXPOSE_TITLES", "TANDEM_PRIVACY_DENY_CLASSES", "TANDEM_HYPR_JSON"] as const;

let fake: FakeHypr;
let base = "";
let out: string[] = [];
let err: string[] = [];
const savedEnv = new Map<string, string | undefined>();

beforeEach(async () => {
  fake = await FakeHypr.start({ clients: clients() });
  fake.setReply("activewindow", JSON.stringify({ address: "0xaaabb0c00001", stableId: OTHER_ID }));
  base = mkdtempSync(join(tmpdir(), "tandem-windows-"));
  for (const name of ENV_NAMES) {
    savedEnv.set(name, process.env[name]);
    delete process.env[name];
  }
  process.env["TANDEM_STATE_DIR"] = join(base, "state");
  process.env["TANDEM_CONFIG"] = join(base, "config");
  out = [];
  err = [];
  spyOn(console, "log").mockImplementation((line: unknown) => void out.push(String(line)));
  spyOn(console, "error").mockImplementation((line: unknown) => void err.push(String(line)));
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

async function own(stableId: string): Promise<void> {
  const world = await observeWorld();
  const window = world.windows.find((candidate) => candidate.stable_id === stableId);
  const ref = window === undefined ? null : mintRef(window, world);
  if (ref === null) throw new Error(`no fingerprint for window ${stableId}`);
  recordOwned(ref, "test");
  fake.requests.length = 0;
}

type Row = Record<string, unknown>;

async function listed(...args: string[]): Promise<Row[]> {
  out = [];
  expect(await run([...args, "--json"])).toBe(EXIT.OK);
  expect(out).toHaveLength(1);
  return JSON.parse(out[0] ?? "") as Row[];
}

const ids = (rows: readonly Row[]): unknown[] => rows.map((row) => row["stable_id"]);

describe("tandem windows --json", () => {
  test("a title is told only for an owned or a handed-over window", async () => {
    await own(OWNED_ID);
    expect(await listed("--all")).toEqual([
      { stable_id: OWNED_ID, class: "org.tandem.fixture", workspace: SPIKE, owned: true, handed: false, focused: false, title: "tandem-fixture-fx1" },
      { stable_id: HANDED_ID, class: "org.tandem.fixture", workspace: SPIKE, owned: false, handed: true, focused: false, title: "tandem-fixture-fx2" },
      { stable_id: OTHER_ID, class: "org.other.app", workspace: SPIKE, owned: false, handed: false, focused: true },
      { stable_id: DENIED_ID, class: "redacted", workspace: SPIKE, owned: false, handed: false, focused: false },
    ]);
  });

  test("privacy.expose_titles tells every title but a denied window's", async () => {
    process.env["TANDEM_PRIVACY_EXPOSE_TITLES"] = "true";
    const rows = await listed("--all");
    expect(rows.find((row) => row["stable_id"] === OTHER_ID)).toMatchObject({ class: "org.other.app", title: "private-other" });
    const denied = rows.find((row) => row["stable_id"] === DENIED_ID);
    expect(denied).toMatchObject({ class: "redacted" });
    expect(denied).not.toHaveProperty("title");
  });

  test("a denied window stays redacted when it is handed over", async () => {
    fake.setClients(clients([HANDED_TAG]));
    process.env["TANDEM_PRIVACY_EXPOSE_TITLES"] = "true";
    const denied = (await listed("--handed")).find((row) => row["stable_id"] === DENIED_ID);
    expect(denied).toEqual({ stable_id: DENIED_ID, class: "redacted", workspace: SPIKE, owned: false, handed: true, focused: false });
  });

  test("the deny list is the configured one", async () => {
    process.env["TANDEM_PRIVACY_DENY_CLASSES"] = JSON.stringify(["^org\\.other\\."]);
    const rows = await listed("--all");
    expect(rows.find((row) => row["stable_id"] === OTHER_ID)).toMatchObject({ class: "redacted" });
    expect(rows.find((row) => row["stable_id"] === DENIED_ID)).toMatchObject({ class: "1Password" });
    expect(JSON.stringify(rows)).not.toContain("private-");
  });

  test("the scope flags select owned, handed-over, both, or every window", async () => {
    await own(OWNED_ID);
    expect(ids(await listed())).toEqual([OWNED_ID, HANDED_ID]);
    expect(ids(await listed("--owned"))).toEqual([OWNED_ID]);
    expect(ids(await listed("--handed"))).toEqual([HANDED_ID]);
    expect(ids(await listed("--all"))).toEqual([OWNED_ID, HANDED_ID, OTHER_ID, DENIED_ID]);
  });

  test("a window that only shares the owned window's process is not owned", async () => {
    await own(OWNED_ID);
    const [first, ...rest] = clients();
    fake.setClients([first, ...rest, { ...first, address: "0xaaabb0c00003", stableId: "18000040", title: "second-window" }]);
    const second = (await listed("--all")).find((row) => row["stable_id"] === "18000040");
    expect(second).toMatchObject({ owned: false });
    expect(second).not.toHaveProperty("title");
  });

  test("one listing reads the window list once", async () => {
    await listed("--all");
    expect([...fake.requests].sort()).toEqual(["j/activewindow", "j/clients"]);
    expect(fake.dispatches).toHaveLength(0);
  });
});

describe("tandem windows without --json", () => {
  test("one line per window, with a title only where it may be told", async () => {
    await own(OWNED_ID);
    expect(await run(["--all"])).toBe(EXIT.OK);
    const lines = out.join("\n").split("\n");
    expect(lines.map((line) => line.split("  ")[0])).toEqual([OWNED_ID, HANDED_ID, OTHER_ID, DENIED_ID]);
    expect(lines[0]?.split("  ")).toEqual([OWNED_ID, "org.tandem.fixture", SPIKE, "owned", '"tandem-fixture-fx1"']);
    expect(lines[1]?.split("  ")).toEqual([HANDED_ID, "org.tandem.fixture", SPIKE, "handed", '"tandem-fixture-fx2"']);
    expect(lines[2]?.split("  ")).toEqual([OTHER_ID, "org.other.app", SPIKE, "focused"]);
    expect(lines[3]?.split("  ")).toEqual([DENIED_ID, "redacted", SPIKE, "-"]);
  });

  test("a title cannot add a line to the listing", async () => {
    const [first, ...rest] = clients();
    fake.setClients([{ ...first, title: "one\ntwo", tags: [HANDED_TAG] }, ...rest]);
    expect(await run(["--handed"])).toBe(EXIT.OK);
    expect(out.join("\n").split("\n")).toHaveLength(2);
  });

  test("nothing in scope prints nothing", async () => {
    expect(await run(["--owned"])).toBe(EXIT.OK);
    expect(out).toEqual([]);
  });
});

describe("tandem windows failures", () => {
  test("an unknown flag or two scopes is a usage error that asks the compositor nothing", async () => {
    for (const argv of [["--bogus"], ["--owned", "--all"], ["--handed", "--owned"], ["extra"]]) {
      expect(await run(argv)).toBe(EXIT.USAGE);
    }
    expect(out).toEqual([]);
    expect(await run(["--bogus", "--json"])).toBe(EXIT.USAGE);
    expect(JSON.parse(out[0] ?? "")).toMatchObject({ ok: false, code: EXIT.USAGE });
    expect(fake.requests).toHaveLength(0);
  });

  test("no compositor is exit 7", async () => {
    process.env["HYPRLAND_INSTANCE_SIGNATURE"] = "gone";
    expect(await run(["--all", "--json"])).toBe(EXIT.UNSUPPORTED);
    expect(JSON.parse(out[0] ?? "")).toMatchObject({ ok: false, code: EXIT.UNSUPPORTED });
  });

  test("a HyprError JSON error carries its code as reason", async () => {
    process.env["HYPRLAND_INSTANCE_SIGNATURE"] = "gone";
    expect(await run(["--all", "--json"])).toBe(EXIT.UNSUPPORTED);
    expect(JSON.parse(out[0] ?? "")).toMatchObject({ ok: false, code: EXIT.UNSUPPORTED, reason: "unreachable" });
  });

  test("a malformed clients reply is a failure, not a listing", async () => {
    fake.setReply("clients", JSON.stringify([{ stableId: "1" }]));
    expect(await run(["--all"])).toBe(EXIT.FAILURE);
    expect(out).toEqual([]);
  });
});

describe("bin/tandem windows", () => {
  test("the command is discovered and lists through the real entry point", async () => {
    mock.restore();
    const child = Bun.spawn([binPath, "windows", "--all", "--json"], { cwd: repoRoot, env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
    const [stdout, status] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    expect(status).toBe(EXIT.OK);
    const rows = JSON.parse(stdout) as Row[];
    expect(ids(rows)).toEqual([OWNED_ID, HANDED_ID, OTHER_ID, DENIED_ID]);
    expect(rows.find((row) => row["stable_id"] === OTHER_ID)).not.toHaveProperty("title");
    expect(rows.find((row) => row["stable_id"] === OWNED_ID)).toMatchObject({ owned: false });
  });
});
