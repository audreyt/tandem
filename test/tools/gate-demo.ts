import { EXIT } from "../../src/core/exit.ts";
import { StoppedError, checkGate, readLatch } from "../../src/core/latch.ts";

// Runs the stop gate once: exit 0 when it is clear, 6 when it is stopped.
// Without --epoch the gate is checked against the epoch the latch has now,
// so only the flag decides; --epoch N plays a caller that started under N.

const args = process.argv.slice(2);
let epochAtStart = readLatch().epoch;
if (args.length === 2 && args[0] === "--epoch" && /^\d+$/.test(args[1] ?? "")) {
  epochAtStart = Number(args[1]);
} else if (args.length > 0) {
  console.error("usage: bun run test/tools/gate-demo.ts [--epoch N]");
  process.exit(EXIT.USAGE);
}

try {
  checkGate(epochAtStart);
  console.log(`clear: epoch ${epochAtStart}`);
} catch (e) {
  if (!(e instanceof StoppedError)) throw e;
  console.error(e.message);
  process.exitCode = e.exitCode;
}
