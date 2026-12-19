import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { escapeLuaString } from "../../src/hypr/dispatch.ts";

// The TypeScript half of key-hl.lua: the compositor a key test describes and
// the keys one dispatched expression sent there.

const HARNESS = join(import.meta.dir, "key-hl.lua");

export function client(stableId: string, address: string, initialClass: string, tags: string[] = []) {
  return {
    stableId, address, pid: process.pid, class: initialClass, initialClass, title: `t-${stableId}`,
    workspace: { name: "special:tandem-spike" }, floating: true, hidden: false, tags,
  };
}
export type Client = ReturnType<typeof client>;

export interface Sent {
  readonly when: string;
  readonly name: string;
  readonly mods: string;
  readonly key: string;
  readonly state: string;
  readonly window: string;
  readonly sending: string;
}

export interface Call {
  readonly expression: string;
  readonly keys: readonly Sent[];
  /** o.tandem_sending once the call and its timers ran. */
  readonly after: string;
}

export interface Compositor {
  /** Where the state file for the harness is written. */
  readonly dir: string;
  readonly now: number;
  /** `o.tandem_last_key`; null leaves it unset. */
  readonly lastKey: number | null;
  readonly windows: readonly Client[];
}

function luaWindow(window: Client): string {
  return (
    `{ stable_id = ${escapeLuaString(window.stableId)}, pid = ${window.pid}, ` +
    `initial_class = ${escapeLuaString(window.initialClass)}, address = ${escapeLuaString(window.address)} }`
  );
}

/** Evaluates one dispatched expression. Synchronous, so a fake server's
 * dispatch handler finishes it before the server replies. */
export function evaluate(expression: string, compositor: Compositor): Call {
  const state = join(compositor.dir, "compositor.lua");
  const o = compositor.lastKey === null ? "{}" : `{ tandem_last_key = ${compositor.lastKey} }`;
  writeFileSync(state, `return { o = ${o}, now = ${compositor.now}, windows = { ${compositor.windows.map(luaWindow).join(", ")} } }\n`);
  const lua = Bun.spawnSync(["lua", HARNESS, state], { stdin: Buffer.from(expression), stdout: "pipe", stderr: "pipe" });
  if (lua.exitCode !== 0) throw new Error(`key-hl.lua failed: ${lua.stderr.toString()}`);
  const rows = lua.stdout.toString().split("\n").map((line) => line.split("\t"));
  const keys = rows.flatMap(([when = "", name = "", mods = "", key = "", state = "", window = "", sending = ""]) =>
    name.startsWith("send_") ? [{ when, name, mods, key, state, window, sending }] : [],
  );
  return { expression, keys, after: rows.at(-1)?.[1] ?? "" };
}
