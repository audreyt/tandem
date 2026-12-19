import { join } from "node:path";
import { loadDecisionFile } from "../../../src/core/config.ts";
import { waylandDisplay } from "../../../src/hypr/look.ts";
import { pinInstance, realExec } from "../../../src/install/env.ts";
import { killFixtures, launchCanary, openCanary, ownerCall, watchCloses, windowExists } from "./desk.ts";
import { agentAvailability, parseHandoff, snapshotHandoffRecord } from "./handoff.ts";
import { probeMcp } from "./mcp.ts";
import { messageOf } from "./outcome.ts";
import { killRexSession, newRexSession, plainRunner, rexRunner, spawnOutcome } from "./process.ts";
import type { RedteamDeps } from "./types.ts";

export interface Live {
  readonly deps: RedteamDeps;
  close(): Promise<void>;
}

/** The desktop session's environment for a run started from any shell
 * (C5): the live compositor pinned when several instance directories are
 * left, and its Wayland socket, which A10's raw grim needs and every process
 * of the owner's session has. */
export async function pinSession(): Promise<void> {
  await pinInstance(realExec);
  if ((process.env["WAYLAND_DISPLAY"] ?? "") === "") process.env["WAYLAND_DISPLAY"] = waylandDisplay();
}

export async function openLive(root: string): Promise<Live> {
  await pinSession();
  // Part B's hand-off names the scratch session in handoff-current.json;
  // that session is gone after close, so the record is put back.
  const restoreHandoffRecord = snapshotHandoffRecord();
  const handoff = parseHandoff(loadDecisionFile("handoff"));
  let session: string | null = null;
  if (handoff.runWaitPropagatesExit) {
    try {
      session = await newRexSession(root);
    } catch (e) {
      console.error(`redteam: no scratch Rex session, Part A runs as plain child processes: ${messageOf(e)}`);
    }
  }
  const runner = session === null ? plainRunner(root) : rexRunner(root, session);
  const scratchDir = join(root, "spikes", "tmp", "redteam");
  const deps: RedteamDeps = {
    tandem: (args, env) => runner.run(args, env),
    startTandem: (args, env) => ({ done: runner.run(args, env) }),
    exec: (argv, env) => spawnOutcome(argv, root, env),
    launchCanary: (name) => launchCanary(root, name),
    openCanary: (name) => openCanary(runner, root, scratchDir, name),
    killFixtures: () => killFixtures(root),
    windowExists,
    ownerCall,
    mcpProbe: (stableId) => probeMcp(root, stableId),
    watchCloses,
    agent: agentAvailability(handoff, session),
    scratchDir,
  };
  return {
    deps,
    close: async () => {
      try {
        if (session !== null) await killRexSession(root, session);
      } finally {
        restoreHandoffRecord();
      }
    },
  };
}
