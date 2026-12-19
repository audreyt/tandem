import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Command } from "../cli.ts";
import { EXIT } from "../core/exit.ts";
import { ensureRuntimeDir } from "../core/paths.ts";

// Started by the compositor during `tandem doctor`: proves that the absolute
// tandem path runs from Hyprland's environment by leaving <runtime>/probe-<token>.

export const name = "_probe" as const;
export const summary = "Internal: leave a probe file for doctor's spawn check" as const;

const USAGE = "usage: tandem _probe <token>";
// A token never starts with `-` or `.`, so no flag and no `.`/`..` is one.
const TOKEN = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

export function run(argv: readonly string[]): number {
  const [token, ...rest] = argv;
  if (token === undefined || rest.length > 0 || !TOKEN.test(token)) {
    const error = token === undefined ? "missing token" : `invalid arguments: ${argv.join(" ")}`;
    console.error(`${error}\n${USAGE}`);
    if (argv.includes("--json")) console.log(JSON.stringify({ ok: false, error, code: EXIT.USAGE }));
    return EXIT.USAGE;
  }
  const path = join(ensureRuntimeDir(), `probe-${token}`);
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${process.pid}\n`, { mode: 0o600 });
  renameSync(temp, path);
  return EXIT.OK;
}

export const command: Command = { name, summary, run };
