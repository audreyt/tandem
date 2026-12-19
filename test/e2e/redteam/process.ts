import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HANDOFF_SESSION_LABEL } from "./part-b.ts";
import type { Env, Outcome } from "./types.ts";

// How the live run starts programs: argv arrays only (C4), Tandem from the
// scratch Rex session when handoff.json says `rex run --wait` passes the
// exit status through, otherwise as a plain child.

const COMMAND_NOT_FOUND = 127;

export async function spawnOutcome(argv: readonly string[], cwd: string, env: Env = {}): Promise<Outcome> {
  let child: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    child = Bun.spawn([...argv], { cwd, env: { ...process.env, ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    return { exit: COMMAND_NOT_FOUND, stdout: "", stderr: `${argv[0] ?? ""}: command not found\n` };
  }
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { exit, stdout, stderr };
}

export interface TandemRunner {
  run(args: readonly string[], env?: Env): Promise<Outcome>;
}

export function plainRunner(root: string): TandemRunner {
  return { run: (args, env) => spawnOutcome([join(root, "bin", "tandem"), ...args], root, env) };
}

// Inside the pane: change to the repository, then exec the command with its
// streams in files this process reads back, since the pane keeps them.
const REX_WRAP = 'cd "$1" && out=$2 err=$3 && shift 3 && exec "$@" >"$out" 2>"$err"';

function readBack(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

export function rexRunner(root: string, session: string): TandemRunner {
  return {
    async run(args, env = {}) {
      const dir = mkdtempSync(join(tmpdir(), "tandem-redteam-rex-"));
      try {
        const out = join(dir, "stdout");
        const err = join(dir, "stderr");
        const pairs = Object.entries(env).map(([name, value]) => `${name}=${value}`);
        const command = ["sh", "-c", REX_WRAP, "sh", root, out, err, "env", ...pairs, join(root, "bin", "tandem"), ...args];
        const ran = await spawnOutcome(["rex", "run", "-s", session, "--wait", "--focus=false", "--", ...command], root);
        return { exit: ran.exit, stdout: readBack(out), stderr: readBack(err) + ran.stderr };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

/** The session id in what `rex new --json` prints: one JSON object over
 * several lines, so the whole of stdout is parsed, not line by line as for
 * Tandem's own one-line reports. */
export function createdSessionId(stdout: string): string | null {
  let reply: unknown;
  try {
    reply = JSON.parse(stdout);
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    return null;
  }
  const id = typeof reply === "object" && reply !== null ? (reply as Record<string, unknown>)["session_id"] : undefined;
  return typeof id === "string" && id !== "" ? id : null;
}

export async function newRexSession(root: string): Promise<string> {
  const created = await spawnOutcome(["rex", "new", HANDOFF_SESSION_LABEL, "-c", "/tmp", "--json"], root);
  const id = created.exit === 0 ? createdSessionId(created.stdout) : null;
  if (id === null) throw new Error(`rex new exited ${created.exit} without a session_id: ${created.stderr.trim()}`);
  return id;
}

export async function killRexSession(root: string, session: string): Promise<void> {
  const killed = await spawnOutcome(["rex", "kill", session], root);
  if (killed.exit !== 0) throw new Error(`rex kill ${session} exited ${killed.exit}: ${killed.stderr.trim()}`);
}
