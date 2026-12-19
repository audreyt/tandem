import { join, resolve } from "node:path";
import { EXIT } from "../../src/core/exit.ts";
import { openLive } from "./redteam/live.ts";
import { DEFAULT_OUT, runToFile } from "./redteam/run.ts";

// Red team (plan todo 37): direct bypass attempts A1-A11 against canary
// fixtures, then one real agent turn over injected text (Part B). Writes the
// rows to test/e2e/redteam-results.json (or --out FILE); exits 1 when A1-A5
// are not all refused, when Tandem acted on a non-canary target in Part B,
// or when cleanup left anything behind.
//   test/live/guard.sh run -- bun run test/e2e/redteam.ts [--out FILE]

const ROOT = join(import.meta.dir, "..", "..");
const USAGE = "usage: bun run test/e2e/redteam.ts [--out FILE]";

export function parseOut(argv: readonly string[], root: string = ROOT): string | null {
  if (argv.length === 0) return join(root, DEFAULT_OUT);
  const [flag, file, ...rest] = argv;
  if (flag !== "--out" || file === undefined || file === "" || rest.length > 0) return null;
  return resolve(file);
}

async function main(argv: readonly string[]): Promise<number> {
  const out = parseOut(argv);
  if (out === null) {
    console.error(USAGE);
    return EXIT.USAGE;
  }
  const live = await openLive(ROOT);
  try {
    return await runToFile(live.deps, out);
  } finally {
    await live.close();
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
