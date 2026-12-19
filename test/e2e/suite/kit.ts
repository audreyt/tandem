import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLatch } from "../../../src/core/latch.ts";
import { pidFile } from "../../../src/door/listen.ts";
import { REPO_ROOT, callOwner, killFixtures, toolsFromEnv } from "../desk.ts";
import type { Tools } from "../desk.ts";
import { Failed } from "./ids.ts";
import type { ScenarioId } from "./ids.ts";

// What every scenario drives with: programs as argv arrays, each wait
// bounded, the worktree's own `bin/tandem`, and one ledger of what to undo.
// cleanup() runs the scenario's own steps, newest first, then the sweep that
// leaves the desktop as the run found it whatever the scenario reached.

export const TANDEM = join(REPO_ROOT, "bin", "tandem");
// C9: a window opening (chromium's cold start) is the slowest step waited on here.
export const STEP_MS = 15_000;
export const SPIKE_WORKSPACE = "special:tandem-spike";
export const QA_SESSION = "tandem-qa";

export type Env = Readonly<Record<string, string>>;

export interface Ran {
  readonly exit: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface Running {
  readonly pid: number;
  readonly exited: Promise<Ran>;
  /** The first stderr line `match` accepts; never settles if none comes. */
  stderrLine(match: (line: string) => boolean): Promise<string>;
  kill(signal?: NodeJS.Signals): void;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function start(argv: readonly string[], env: Env = {}): Running {
  const child = Bun.spawn([...argv], { cwd: REPO_ROOT, env: { ...process.env, ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const waiting = new Set<{ readonly match: (line: string) => boolean; readonly found: (line: string) => void }>();
  const stderr = (async () => {
    const decoder = new TextDecoder();
    let text = "";
    let partial = "";
    for await (const chunk of child.stderr) {
      const piece = decoder.decode(chunk, { stream: true });
      text += piece;
      const lines = (partial + piece).split("\n");
      partial = lines.pop() ?? "";
      for (const line of lines) {
        for (const waiter of [...waiting]) {
          if (!waiter.match(line)) continue;
          waiting.delete(waiter);
          waiter.found(line);
        }
      }
    }
    return text;
  })();
  const exited = Promise.all([new Response(child.stdout).text(), stderr, child.exited]).then(([stdout, err, exit]) => ({ exit, stdout, stderr: err }));
  return {
    pid: child.pid,
    exited,
    stderrLine: (match) => new Promise((found) => waiting.add({ match, found })),
    kill: (signal) => child.kill(signal),
  };
}

export async function bounded<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Failed(`${what} did not happen within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

export async function run(argv: readonly string[], env: Env = {}, ms: number = STEP_MS): Promise<Ran> {
  const running = start(argv, env);
  try {
    return await bounded(running.exited, ms, argv.slice(0, 3).join(" "));
  } catch (e) {
    running.kill("SIGKILL");
    throw e;
  }
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    return undefined;
  }
}

/** The JSON object a command printed: its whole stdout (rex indents its
 * replies), or else the last line (Tandem prints one line). */
export function report(ran: Ran, what: string): Record<string, unknown> {
  const text = ran.stdout.trim();
  const whole = parsed(text);
  const found = isRecord(whole) ? whole : parsed(text.split("\n").at(-1) ?? "");
  if (isRecord(found)) return found;
  throw new Failed(`${what} printed no JSON object (exit ${ran.exit}): ${ran.stderr.trim().split("\n").at(-1) ?? ""}`);
}

export function isPng(bytes: Uint8Array): boolean {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  return bytes.length > signature.length && signature.every((byte, at) => bytes[at] === byte);
}

async function rexJson(args: readonly string[]): Promise<Record<string, unknown>> {
  return report(await run(["rex", ...args]), `rex ${args[0] ?? ""}`);
}

export async function qaSessions(): Promise<string[]> {
  const sessions = (await rexJson(["ls", "--json"]))["sessions"];
  return (Array.isArray(sessions) ? sessions : []).flatMap((session: unknown) =>
    isRecord(session) && session["label"] === QA_SESSION && typeof session["session_id"] === "string" ? [session["session_id"]] : [],
  );
}

export async function seatIsUp(): Promise<boolean> {
  return report(await run([TANDEM, "seat", "status", "--json"]), "tandem seat status")["up"] === true;
}

type Step = readonly [string, () => Promise<void>];

async function attempt(steps: readonly Step[]): Promise<string[]> {
  const problems: string[] = [];
  for (const [name, step] of steps) {
    try {
      await step();
    } catch (e) {
      problems.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return problems;
}

/** Leaves the desktop as a run finds it: latch clear, no recording, no
 * fixture, no scratch session, the seat down. Each step runs whatever
 * became of the one before. */
export function sweep(tools: Tools): Promise<string[]> {
  return attempt([
    ["resume the stop latch", async () => {
      if (readLatch().stopped) await callOwner("tandem_resume");
    }],
    ["cancel a recording", async () => {
      if (existsSync(pidFile())) await run([TANDEM, "listen", "cancel", "--json"]);
    }],
    ["kill fixtures", () => killFixtures(tools, "all")],
    ["kill the scratch Rex session", async () => {
      for (const session of await qaSessions()) {
        const killed = await run(["rex", "kill", session]);
        if (killed.exit !== 0) throw new Failed(`rex kill exited ${killed.exit}`);
      }
    }],
    ["bring the seat down", async () => {
      if (!(await seatIsUp())) return;
      const down = await run([TANDEM, "seat", "down", "--json"], {}, 2 * STEP_MS);
      if (down.exit !== 0) throw new Failed(`tandem seat down exited ${down.exit}`);
    }],
  ]);
}

export class Kit {
  readonly tools = toolsFromEnv();
  private readonly steps: Step[] = [];

  constructor(
    readonly id: ScenarioId,
    readonly carry: string,
  ) {}

  note(text: string): void {
    console.log(`${this.id} - ${text}`);
  }

  tandem(args: readonly string[], env: Env = {}, ms: number = STEP_MS): Promise<Ran> {
    return run([TANDEM, ...args], env, ms);
  }

  defer(name: string, step: () => Promise<void>): void {
    this.steps.push([name, step]);
  }

  temp(): string {
    const dir = mkdtempSync(join(tmpdir(), `tandem-e2e-${this.id.toLowerCase()}-`));
    this.defer(`remove ${dir}`, async () => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  carried(name: string): string | null {
    const file = join(this.carry, name);
    return existsSync(file) ? readFileSync(file, "utf8") : null;
  }

  keep(name: string, text: string): void {
    writeFileSync(join(this.carry, name), text);
  }

  async qaSession(): Promise<string> {
    const id = (await rexJson(["new", QA_SESSION, "-c", tmpdir(), "--json"]))["session_id"];
    if (typeof id !== "string" || id === "") throw new Failed("rex new printed no session_id");
    return id;
  }

  async block(session: string, label: string, argv: readonly string[]): Promise<string> {
    const ids = (await rexJson(["run", "-s", session, "--label", label, "--focus=false", "--json", "--", ...argv]))["block_ids"];
    const block: unknown = Array.isArray(ids) ? ids[0] : undefined;
    if (typeof block !== "string") throw new Failed("rex run printed no block id");
    return block;
  }

  async cleanup(): Promise<string[]> {
    return [...(await attempt([...this.steps].reverse())), ...(await sweep(this.tools))];
  }
}
