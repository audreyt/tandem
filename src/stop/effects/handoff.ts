import { blocksIn, loadMechanics, readHandoffRecord, realRex, RexError } from "../../door/handoff.ts";
import type { Mechanics, Rex } from "../../door/handoff.ts";
import type { EffectReport } from "../registry.ts";
import { STOP_BOUND_MS } from "./seat.ts";

// On stop, the drawer agent's current turn is interrupted: the recorded
// interrupt key goes to the block named in <runtime>/handoff-current.json,
// or that block is closed when no key was recorded. The record alone names
// the block, never a label: the stop chord starts Tandem from the
// compositor, which carries neither the caller's environment nor its label
// overrides. With no record, or a record whose block is gone, nothing is done.

export async function interruptHandoff(
  rex: Rex = realRex(),
  mechanics: Pick<Mechanics, "interrupt_key" | "closed_block_exit"> | null = loadMechanics(),
): Promise<EffectReport | undefined> {
  const current = readHandoffRecord();
  if (current === null || mechanics === null) return undefined;
  const listed = await rex.call(["block", "ls", "-s", current.session_id, "--json"], STOP_BOUND_MS);
  if (listed.status === mechanics.closed_block_exit) return undefined;
  if (listed.status !== 0) throw new RexError("rex_failed", `rex block ls exited ${listed.status}`);
  let reply: unknown;
  try {
    reply = JSON.parse(listed.stdout);
  } catch {
    throw new RexError("bad_reply", "rex block ls did not answer JSON");
  }
  if (!blocksIn(reply).some((entry) => entry.block_id === current.block_id)) return undefined;
  const key = mechanics.interrupt_key;
  const args = key === null
    ? ["block", "close", "-s", current.session_id, current.block_id]
    : ["send-key", "-b", current.block_id, key];
  const acted = await rex.call(args, STOP_BOUND_MS);
  if (acted.status === mechanics.closed_block_exit) return undefined;
  if (acted.status !== 0) throw new RexError("rex_failed", `rex ${args[0]} exited ${acted.status}`);
  return { acted_on: current.block_id };
}

export const name = "handoff";

export function run(): Promise<EffectReport | undefined> {
  return interruptHandoff();
}
