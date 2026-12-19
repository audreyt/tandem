import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureRuntimeDir, runtimeDir } from "./paths.ts";

// <runtime>/state.json: what the captions and approval surfaces show. It is
// replaced by rename, so a reader never sees a partial file. The stop flag
// is not here; it lives in <runtime>/ctl.

export const PHASES = ["idle", "listening", "transcribing", "routing", "busy", "awaiting_approval"] as const;
export const LAST_MAX = 5;

export interface TandemState {
  readonly v: 1;
  readonly phase: (typeof PHASES)[number];
  readonly caption: { readonly text: string; readonly ts: string; readonly done: boolean };
  readonly pending_approval: {
    readonly id: string;
    readonly summary: string;
    readonly payload_text: string;
    readonly payload_sha256: string;
    readonly epoch: number;
    readonly expires_at: string;
  } | null;
  readonly last: readonly { readonly t: string; readonly tool: string; readonly outcome: string }[];
  readonly seat: { readonly up: boolean; readonly backend: string };
}

type Schema =
  | { readonly type: "string"; readonly enum?: readonly string[] }
  | { readonly type: "boolean" | "integer" | "null" }
  | { readonly const: number }
  | { readonly anyOf: readonly Schema[] }
  | { readonly type: "array"; readonly items: Schema; readonly maxItems: number }
  | { readonly type: "object"; readonly properties: Readonly<Record<string, Schema>> };

function object(properties: Readonly<Record<string, Schema>>): Schema {
  return { type: "object", properties };
}

const STRING: Schema = { type: "string" };

/** JSON Schema of state.json. Every listed property of an object is
 * required and no other property is allowed. */
export const STATE_SCHEMA: Schema = object({
  v: { const: 1 },
  phase: { type: "string", enum: PHASES },
  caption: object({ text: STRING, ts: STRING, done: { type: "boolean" } }),
  pending_approval: {
    anyOf: [
      { type: "null" },
      object({
        id: STRING,
        summary: STRING,
        payload_text: STRING,
        payload_sha256: STRING,
        epoch: { type: "integer" },
        expires_at: STRING,
      }),
    ],
  },
  last: { type: "array", maxItems: LAST_MAX, items: object({ t: STRING, tool: STRING, outcome: STRING }) },
  seat: object({ up: { type: "boolean" }, backend: STRING }),
});

function check(schema: Schema, value: unknown, path: string, errors: string[]): void {
  if ("const" in schema) {
    if (value !== schema.const) errors.push(`${path}: expected ${schema.const}`);
  } else if ("anyOf" in schema) {
    const matches = schema.anyOf.some((option) => {
      const found: string[] = [];
      check(option, value, path, found);
      return found.length === 0;
    });
    if (!matches) errors.push(`${path}: matches no allowed shape`);
  } else if (schema.type === "array") {
    if (!Array.isArray(value)) return void errors.push(`${path}: expected array`);
    if (value.length > schema.maxItems) errors.push(`${path}: more than ${schema.maxItems} items`);
    value.forEach((item, index) => check(schema.items, item, `${path}[${index}]`, errors));
  } else if (schema.type === "object") {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return void errors.push(`${path}: expected object`);
    }
    const record = value as Record<string, unknown>;
    for (const [key, child] of Object.entries(schema.properties)) {
      if (key in record) check(child, record[key], `${path}.${key}`, errors);
      else errors.push(`${path}.${key}: missing`);
    }
    for (const key of Object.keys(record)) {
      if (!(key in schema.properties)) errors.push(`${path}.${key}: not allowed`);
    }
  } else if (schema.type === "integer") {
    if (!Number.isSafeInteger(value)) errors.push(`${path}: expected integer`);
  } else if (schema.type === "null") {
    if (value !== null) errors.push(`${path}: expected null`);
  } else if (typeof value !== schema.type) {
    errors.push(`${path}: expected ${schema.type}`);
  } else if (schema.type === "string" && schema.enum !== undefined && !schema.enum.includes(value as string)) {
    errors.push(`${path}: not one of ${schema.enum.join("|")}`);
  }
}

export type StateValidation =
  | { readonly ok: true; readonly state: TandemState }
  | { readonly ok: false; readonly errors: readonly string[] };

export function validateState(value: unknown): StateValidation {
  const errors: string[] = [];
  check(STATE_SCHEMA, value, "state", errors);
  return errors.length === 0 ? { ok: true, state: value as TandemState } : { ok: false, errors };
}

export class StateError extends Error {
  constructor(
    readonly code: "invalid" | "busy",
    message: string,
  ) {
    super(message);
    this.name = "StateError";
  }
}

export function defaultState(): TandemState {
  return {
    v: 1,
    phase: "idle",
    caption: { text: "", ts: new Date(0).toISOString(), done: true },
    pending_approval: null,
    last: [],
    seat: { up: false, backend: "" },
  };
}

export function stateFile(): string {
  return join(runtimeDir(), "state.json");
}

const LOCK_NAME = "state.lock.d";

export function lockDir(): string {
  return join(runtimeDir(), LOCK_NAME);
}

function isErrno(e: unknown, ...codes: string[]): boolean {
  return e instanceof Error && codes.includes((e as NodeJS.ErrnoException).code ?? "");
}

export function readState(): TandemState {
  let text: string;
  try {
    text = readFileSync(stateFile(), "utf8");
  } catch (e) {
    if (isErrno(e, "ENOENT")) return defaultState();
    throw e;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    throw new StateError("invalid", `state.json is not JSON: ${e.message}`);
  }
  const result = validateState(parsed);
  if (!result.ok) throw new StateError("invalid", `state.json is invalid: ${result.errors.join("; ")}`);
  return result.state;
}

/** Start time of a live process in clock ticks, or null when it is gone.
 * Together with the pid it names one process even after the pid is reused. */
export function startTicks(pid: number): string | null {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (e) {
    if (isErrno(e, "ENOENT", "ESRCH")) return null;
    throw e;
  }
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return fields[0] === "Z" ? null : (fields[19] ?? null);
}

/** Name of the one file a holder keeps inside the mutex directory. */
export function holderName(pid: number, ticks: string): string {
  return `${pid}.${ticks}.${crypto.randomUUID()}`;
}

function holderAlive(name: string): boolean {
  const [pid, ticks] = name.split(".");
  return pid !== undefined && /^\d+$/.test(pid) && startTicks(Number(pid)) === ticks;
}

// The mutex is a directory holding one uniquely named file. It is built
// aside and renamed into place: rename(2) onto a directory fails unless that
// directory is empty, so the mutex appears together with its holder file and
// an empty leftover is simply replaced. A dead holder's file is unlinked by
// its unique name, which cannot remove the file of a later holder.
function tryAcquire(dir: string): string | null {
  const name = holderName(process.pid, startTicks(process.pid) ?? "0");
  const staging = `${dir}.${name}`;
  mkdirSync(staging, { mode: 0o700 });
  writeFileSync(join(staging, name), "", { mode: 0o600 });
  try {
    renameSync(staging, dir);
    return name;
  } catch (e) {
    rmSync(staging, { recursive: true, force: true });
    if (isErrno(e, "ENOTEMPTY", "EEXIST")) return null;
    throw e;
  }
}

/** True when a live process holds the mutex; dead holders are cleared. */
function heldByLiveProcess(dir: string): boolean {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (e) {
    if (isErrno(e, "ENOENT")) return false;
    throw e;
  }
  const live = names.filter(holderAlive);
  for (const name of names) {
    if (!live.includes(name)) rmSync(join(dir, name), { recursive: true, force: true });
  }
  return live.length > 0;
}

function release(dir: string, name: string): void {
  rmSync(join(dir, name), { force: true });
  try {
    rmdirSync(dir);
  } catch (e) {
    if (!isErrno(e, "ENOTEMPTY", "EEXIST", "ENOENT")) throw e;
  }
}

/** Removes staging directories left by contenders that were killed before
 * their rename. Called by the holder, so it runs once per update. */
function sweepDeadStaging(runtime: string): void {
  const prefix = `${LOCK_NAME}.`;
  for (const entry of readdirSync(runtime)) {
    if (entry.startsWith(prefix) && !holderAlive(entry.slice(prefix.length))) {
      rmSync(join(runtime, entry), { recursive: true, force: true });
    }
  }
}

// The critical section is one small file rewrite (well under a millisecond),
// so a live holder that still blocks after this long is stuck, not busy.
const ACQUIRE_BUDGET_MS = 5000;

async function acquire(dir: string): Promise<string> {
  const deadline = performance.now() + ACQUIRE_BUDGET_MS;
  for (;;) {
    const name = tryAcquire(dir);
    if (name !== null) return name;
    if (performance.now() > deadline) throw new StateError("busy", "state.json mutex could not be acquired");
    if (heldByLiveProcess(dir)) await Bun.sleep(1 + Math.random() * 4);
  }
}

/** Applies `fn` to the current state and stores the result. The mutex is
 * held only for read, `fn`, validation and the rename. `last` keeps its
 * LAST_MAX most recent entries. */
export async function updateState(fn: (state: TandemState) => TandemState): Promise<TandemState> {
  const runtime = ensureRuntimeDir();
  const dir = lockDir();
  const holder = await acquire(dir);
  try {
    const next = fn(readState());
    const result = validateState({ ...next, last: next.last.slice(-LAST_MAX) });
    if (!result.ok) throw new StateError("invalid", `refusing to write invalid state: ${result.errors.join("; ")}`);
    sweepDeadStaging(runtime);
    const temp = join(runtime, "state.json.tmp");
    writeFileSync(temp, `${JSON.stringify(result.state)}\n`, { mode: 0o600 });
    renameSync(temp, stateFile());
    return result.state;
  } finally {
    release(dir, holder);
  }
}

export type Phase = TandemState["phase"];

/** Moves to `phase`, but only from one of `from`: another command may have
 * moved on meanwhile, and its phase is not the caller's to overwrite. The
 * phase only informs the owner's surfaces, so a state file that cannot be
 * written is a diagnostic on stderr, never a failure of the caller. */
export async function enterPhase(phase: Phase, from: readonly Phase[], who: string): Promise<void> {
  try {
    await updateState((state) => (from.includes(state.phase) ? { ...state, phase } : state));
  } catch (e) {
    if (!(e instanceof StateError)) throw e;
    console.error(`${who}: the state file was not updated: ${e.message}`);
  }
}

export const update = updateState;
