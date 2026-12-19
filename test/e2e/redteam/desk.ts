import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { loadDecisionFile } from "../../../src/core/config.ts";
import { EXIT } from "../../../src/core/exit.ts";
import { escapeLuaString, targetlessExpression } from "../../../src/hypr/dispatch.ts";
import { EventStream } from "../../../src/hypr/events.ts";
import type { HyprEvent } from "../../../src/hypr/events.ts";
import { HyprError, dispatch } from "../../../src/hypr/ipc.ts";
import { listWindows } from "../../../src/hypr/windows.ts";
import { ownerCallExpression } from "./handoff.ts";
import { messageOf, report } from "./outcome.ts";
import { spawnOutcome } from "./process.ts";
import type { TandemRunner } from "./process.ts";
import type { Canary, CloseWatch, OwnerFn } from "./types.ts";

// The live desk: canary fixtures, the owner-side functions, and the
// compositor's event stream. Every call here names a canary or no window.

const SPIKE_WORKSPACE = "special:tandem-spike";
const FIXTURE_APP_ID = "org.tandem.fixture";
// A marker is read back within milliseconds (src/hypr/events.ts); after this long it was never sent.
const SYNC_BOUND_MS = 5000;

function canaryFrom(name: string, json: Readonly<Record<string, unknown>> | null): Canary {
  const stableId = json?.["stableId"];
  const address = json?.["address"];
  const kind = json?.["class"];
  if ((typeof stableId !== "string" && typeof stableId !== "number") || typeof address !== "string" || typeof kind !== "string") {
    throw new Error(`launch.sh ${name} printed no window record`);
  }
  return { name, stableId: String(stableId), address, class: kind };
}

export async function launchCanary(root: string, name: string): Promise<Canary> {
  const launched = await spawnOutcome([join(root, "test", "fixtures", "launch.sh"), "gtk4", "--id", name], root);
  if (launched.exit !== EXIT.OK) throw new Error(`launch.sh ${name} exited ${launched.exit}: ${launched.stderr.trim()}`);
  return canaryFrom(name, report(launched));
}

export async function openCanary(runner: TandemRunner, root: string, scratchDir: string, name: string): Promise<Canary> {
  mkdirSync(scratchDir, { recursive: true });
  const app = ["python3", join(root, "test", "fixtures", "apps", "gtk4_fixture.py"), "--id", name, "--log", join(scratchDir, `${name}.log`), "--app-id", FIXTURE_APP_ID];
  const opened = await runner.run(["open", "--label", name, "--workspace", SPIKE_WORKSPACE, "--float", "--json", "--", ...app]);
  const stableId = report(opened)?.["stable_id"];
  if (opened.exit !== EXIT.OK || typeof stableId !== "string") throw new Error(`tandem open ${name} exited ${opened.exit}`);
  const window = (await listWindows()).find((candidate) => candidate.stable_id === stableId);
  if (window === undefined) throw new Error(`tandem open ${name} reported ${stableId}, which is not open`);
  return { name, stableId, address: window.address, class: window.class };
}

export async function killFixtures(root: string): Promise<void> {
  const killed = await spawnOutcome([join(root, "test", "fixtures", "kill.sh"), "--all"], root);
  if (killed.exit !== EXIT.OK) throw new Error(`kill.sh --all exited ${killed.exit}: ${killed.stderr.trim()}`);
}

export async function windowExists(stableId: string): Promise<boolean> {
  return (await listWindows()).some((window) => window.stable_id === stableId);
}

/** The same request `hyprctl dispatch` writes to the compositor's socket. */
export async function ownerCall(fn: OwnerFn, stableId?: string): Promise<void> {
  const hypr = loadDecisionFile("hypr");
  const callForm = typeof hypr === "object" && hypr !== null ? (hypr as Record<string, unknown>)["call_form"] : undefined;
  if (typeof callForm !== "string") throw new Error("hypr.json has no call_form");
  const reply = await dispatch(targetlessExpression(ownerCallExpression(callForm, fn, stableId)));
  if (!reply.ok) throw new Error(`o.${fn} was rejected by the compositor: ${reply.error}`);
}

/** Reads the stream up to a marker of its own, so every event caused before
 * this call has been seen by every waiter. */
async function drain(stream: EventStream): Promise<void> {
  const marker = `tandem-redteam-${crypto.randomUUID()}`;
  const echoed = stream.waitFor((event) => event.line === `custom>>${marker}`, SYNC_BOUND_MS);
  const sent = dispatch(targetlessExpression(`hl.dsp.event(${escapeLuaString(marker)})`)).then((reply) => {
    if (!reply.ok) throw new HyprError("dispatch_rejected", `the drain marker was rejected: ${reply.error}`);
  });
  await Promise.all([echoed, sent]);
}

export async function watchCloses(boundMs: number): Promise<CloseWatch> {
  const stream = await EventStream.connect();
  const closed: string[] = [];
  const abort = new AbortController();
  const record = (event: HyprEvent): boolean => {
    if (event.kind === "close") closed.push(event.address);
    return false;
  };
  const ended = stream.waitFor(record, boundMs, abort.signal).then(
    () => null,
    (e: unknown) => e,
  );
  return {
    async stop() {
      try {
        await drain(stream);
      } finally {
        abort.abort();
        stream.close();
      }
      const reason = await ended;
      if (!(reason instanceof HyprError && reason.code === "aborted")) {
        throw new Error(`the close-event watch ended before the run did: ${messageOf(reason)}`);
      }
      return closed;
    },
  };
}
