import { EXIT } from "../core/exit.ts";
import { HyprError } from "../hypr/ipc.ts";
import { waylandDisplay } from "../hypr/look.ts";
import type { GrimRunner } from "../hypr/look.ts";

// The one place Tandem starts grim. It runs at the command edge because
// compositor-facing code never starts a program.

// omarchy-agent-look-app gives one grim call five seconds.
const GRIM_BOUND_MS = 5_000;

export const realGrim: GrimRunner = async (argv) => {
  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = Bun.spawn(["grim", ...argv], {
      env: { ...process.env, WAYLAND_DISPLAY: waylandDisplay() },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: GRIM_BOUND_MS,
    });
  } catch (e) {
    if (!(e instanceof Error) || e instanceof HyprError) throw e;
    return { kind: "failed", exit: EXIT.UNSUPPORTED, reason: `cannot start grim: ${e.message}` };
  }
  const [buffer, stderr, status] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  // The timeout ends grim with SIGTERM; any other signal is grim's own crash.
  if (proc.signalCode === "SIGTERM") {
    return { kind: "failed", exit: EXIT.TIMEOUT, reason: `grim did not finish within ${GRIM_BOUND_MS} ms` };
  }
  if (proc.signalCode !== null) return { kind: "failed", exit: EXIT.FAILURE, reason: `grim ended on ${proc.signalCode}` };
  if (status !== 0) return { kind: "failed", exit: EXIT.FAILURE, reason: `grim exit ${status}: ${stderr.trim()}` };
  return { kind: "png", bytes: new Uint8Array(buffer) };
};
