import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { journalDir } from "../../../src/core/journal.ts";
import { latchFile } from "../../../src/core/latch.ts";
import { runtimeDir } from "../../../src/core/paths.ts";

export const name = "observe";

export function run(): void {
  const ctl = existsSync(latchFile()) ? readFileSync(latchFile(), "utf8") : null;
  const seen = { ctl, journal_exists: existsSync(journalDir()) };
  writeFileSync(join(runtimeDir(), "observed.json"), JSON.stringify(seen));
}
