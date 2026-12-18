import { rmSync } from "node:fs";
import { join } from "node:path";
import { EXIT } from "../../src/core/exit.ts";
import { mintRef, observeWorld, verify } from "../../src/core/target.ts";
import { runInCompositor } from "../../src/hypr/dispatch.ts";
import { EventStream } from "../../src/hypr/events.ts";
import { HyprError } from "../../src/hypr/ipc.ts";

// Live QA for the compositor client. Run it only through the guard:
//
//   test/live/guard.sh run -- bun run test/tools/target-demo.ts
//
// It launches a gtk4 fixture, awaits its open event, makes a reference to
// its window, verifies it, and reads the window's class inside the
// compositor with the target assertion. Then it kills the fixture, launches
// another under the same id, and checks that the first reference is stale
// both over the socket and inside the compositor.
//
// Each step prints one JSON line. The expected run ends with exit code 5
// (stale target); any step that goes another way ends with exit code 1.

const repoRoot = join(import.meta.dir, "..", "..");
const FIXTURE_ID = `t16-${process.pid}`;
const FIXTURE_TITLE = `tandem-fixture-${FIXTURE_ID}`;
// The bound for a window to open (convention C9).
const OPEN_BOUND_MS = 15000;
// launch.sh waits up to 15 s for a window and kill.sh up to 20 s for a group.
const SCRIPT_BOUND_MS = 30000;

class DemoError extends Error {}

interface Launched {
  readonly pid: number;
  readonly stableId: string;
  readonly class: string;
  readonly log: string;
}

function say(step: string, detail: Readonly<Record<string, unknown>>): void {
  console.log(JSON.stringify({ step, ...detail }));
}

async function fixtureScript(name: "launch.sh" | "kill.sh", args: readonly string[]): Promise<string> {
  const proc = Bun.spawn([join(repoRoot, "test", "fixtures", name), ...args], {
    cwd: repoRoot,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
    timeout: SCRIPT_BOUND_MS,
  });
  const [stdout, status] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  if (status !== 0) throw new DemoError(`${name} ${args.join(" ")} exited ${status}`);
  return stdout;
}

async function launch(): Promise<Launched> {
  const record: unknown = JSON.parse(await fixtureScript("launch.sh", ["gtk4", "--id", FIXTURE_ID]));
  if (typeof record !== "object" || record === null) throw new DemoError("launch.sh printed no window record");
  const { pid, stableId, class: className, log } = record as Record<string, unknown>;
  if (typeof pid !== "number" || typeof stableId !== "string" || typeof className !== "string" || typeof log !== "string") {
    throw new DemoError("launch.sh printed an incomplete window record");
  }
  return { pid, stableId, class: className, log };
}

async function main(): Promise<number> {
  const logs = new Set<string>();
  const stream = await EventStream.connect();
  try {
    const opened = stream.waitFor((event) => event.kind === "open" && event.title === FIXTURE_TITLE, OPEN_BOUND_MS);
    const [event, first] = await Promise.all([opened, launch()]);
    logs.add(first.log);
    say("open_event", { event });

    const world = await observeWorld();
    const window = world.windows.find((candidate) => candidate.stable_id === first.stableId);
    if (window === undefined) throw new DemoError("the launched window is not in the clients list");
    const ref = mintRef(window, world);
    if (ref === null) throw new DemoError("the launched window's process is already gone");
    say("reference", { ref });

    const verified = await verify(ref);
    say("verify", { status: verified.status });
    if (verified.status !== "ok") throw new DemoError("a fresh reference did not verify ok");

    const read = await runInCompositor("return target.class", { result: true, target: ref });
    say("compositor", { result: read });
    if (read.status !== "ok" || read.value !== first.class) {
      throw new DemoError("the compositor did not return the fixture's class");
    }

    await fixtureScript("kill.sh", ["--id", FIXTURE_ID]);
    const second = await launch();
    logs.add(second.log);
    say("replaced", { first: first.stableId, second: second.stableId });
    if (second.stableId === first.stableId) throw new DemoError("the second fixture has the first one's stable id");

    const reverified = await verify(ref);
    say("verify_replaced", { result: reverified });
    const acted = await runInCompositor("return target.class", { result: true, target: ref });
    say("compositor_replaced", { result: acted });
    if (reverified.status !== "stale" || acted.status !== "stale") {
      throw new DemoError("the first reference is not stale after its window was replaced");
    }
    return EXIT.STALE_TARGET;
  } finally {
    stream.close();
    try {
      await fixtureScript("kill.sh", ["--id", FIXTURE_ID]);
    } finally {
      for (const log of logs) rmSync(log, { force: true });
    }
  }
}

try {
  process.exitCode = await main();
} catch (e) {
  if (!(e instanceof DemoError) && !(e instanceof HyprError)) throw e;
  console.error(`target-demo: ${e.message}`);
  process.exitCode = EXIT.FAILURE;
}
