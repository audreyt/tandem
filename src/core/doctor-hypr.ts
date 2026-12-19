import { existsSync, readFileSync, readdirSync, rmSync, watch } from "node:fs";
import { join } from "node:path";
import { escapeLuaString, targetlessExpression } from "../hypr/dispatch.ts";
import type { TandemConfig } from "./config.ts";
import { isDeniedClass, loadDecisionFile } from "./config.ts";
import { check, errorText } from "./doctor-env.ts";
import type { Check, DoctorEnv } from "./doctor-env.ts";
import { ensureRuntimeDir } from "./paths.ts";

// Checks that ask the compositor, read-only except for the spawn probe,
// which starts `tandem _probe` and nothing else.

const HYPR_FIX = "start Hyprland, or set HYPRLAND_INSTANCE_SIGNATURE to the running instance";
const MODULE_FIX = "install the Tandem Hyprland module with `bin/tandem install`, then reload Hyprland";

export async function hyprCheck(env: DoctorEnv): Promise<Check> {
  try {
    const reply = await env.hyprQuery("version");
    const version = typeof reply === "object" && reply !== null ? (reply as Record<string, unknown>)["version"] : undefined;
    if (typeof version !== "string") return check("hypr", "degraded", "the version reply has no version field", HYPR_FIX);
    return { ...check("hypr", "ok", `Hyprland ${version}, both sockets answer`), version };
  } catch (e) {
    return check("hypr", "down", errorText(e), HYPR_FIX);
  }
}

async function readModule(env: DoctorEnv, field: string): Promise<{ value: unknown } | { error: string }> {
  try {
    return { value: await env.compositorRead(`if o == nil then return nil end return o.${field}`) };
  } catch (e) {
    return { error: errorText(e) };
  }
}

export async function moduleCheck(env: DoctorEnv): Promise<Check> {
  const read = await readModule(env, "tandem_version");
  if ("error" in read) return check("module", "down", read.error, MODULE_FIX);
  if (read.value === null || read.value === undefined) {
    return check("module", "down", "o.tandem_version is not set in the compositor", MODULE_FIX);
  }
  const version = String(read.value);
  return { ...check("module", "ok", `module ${version} loaded`), version };
}

export const NO_KEY_YET = "no key from the owner seen since the module loaded; keys to her windows stay off until one is";

export async function keyTrackerCheck(env: DoctorEnv): Promise<Check> {
  const read = await readModule(env, "tandem_last_key");
  if ("error" in read || typeof read.value !== "number") {
    return check("key_tracker", "down", "o.tandem_last_key cannot be read from the compositor", MODULE_FIX);
  }
  if (read.value === 0) return check("key_tracker", "degraded", NO_KEY_YET, `press any key; ${NO_KEY_YET}`);
  return check("key_tracker", "ok", "a key from the owner has been seen since the module loaded");
}

const SPAWN_BOUND_MS = 5000;
const SPAWN_FIX =
  "make the absolute tandem path runnable from Hyprland's environment (bun on the compositor's PATH), or the stop chord does nothing";

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export async function spawnCheck(env: DoctorEnv): Promise<Check> {
  const runtime = ensureRuntimeDir();
  const token = crypto.randomUUID();
  const name = `probe-${token}`;
  const path = join(runtime, name);
  let stopWatching = (): void => undefined;
  let cancelBound = (): void => undefined;
  const seen = new Promise<boolean>((resolve) => {
    const watcher = watch(runtime, (_event, file) => {
      if (file === name && existsSync(path)) resolve(true);
    });
    stopWatching = () => watcher.close();
    cancelBound = env.schedule(() => resolve(false), SPAWN_BOUND_MS);
    if (existsSync(path)) resolve(true);
  });
  try {
    const command = `${shellQuote(env.tandemBin)} _probe ${token}`;
    await env.hyprDispatch(targetlessExpression(`hl.dsp.exec_cmd(${escapeLuaString(command)})`));
    if (await seen) return check("spawn", "ok", `the compositor started ${env.tandemBin}`);
    return check("spawn", "down", `no probe file within ${SPAWN_BOUND_MS} ms`, SPAWN_FIX);
  } catch (e) {
    return check("spawn", "down", errorText(e), SPAWN_FIX);
  } finally {
    cancelBound();
    stopWatching();
    rmSync(path, { force: true });
  }
}

const MODIFIER_BITS: Readonly<Record<string, number>> = { SHIFT: 1, CTRL: 4, ALT: 8, SUPER: 64 };

function chordOf(text: string): { mask: number; key: string } {
  const parts = text.split("+").map((part) => part.trim());
  const key = parts.pop() ?? "";
  return { mask: parts.reduce((sum, part) => sum + (MODIFIER_BITS[part.toUpperCase()] ?? 0), 0), key: key.toLowerCase() };
}

export async function bindsCheck(env: DoctorEnv): Promise<Check> {
  const table = loadDecisionFile("binds");
  if (typeof table !== "object" || table === null) {
    return check("binds", "not_installed", "no bind table has been generated", "run the binds todo to generate binds.json");
  }
  const chords = Object.entries(table as Record<string, unknown>).flatMap(([action, entry]) => {
    const chord = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>)["chord"] : undefined;
    return typeof chord === "string" ? [{ action, chord }] : [];
  });
  let live: unknown;
  try {
    live = await env.hyprQuery("binds");
  } catch (e) {
    return check("binds", "down", errorText(e), HYPR_FIX);
  }
  const bound = (Array.isArray(live) ? live : []).map((bind) => {
    const record = typeof bind === "object" && bind !== null ? (bind as Record<string, unknown>) : {};
    return { mask: Number(record["modmask"]), key: String(record["key"]).toLowerCase() };
  });
  const missing = chords.filter(({ chord }) => {
    const wanted = chordOf(chord);
    return !bound.some((bind) => bind.mask === wanted.mask && bind.key === wanted.key);
  });
  if (missing.length > 0) {
    const list = missing.map(({ action, chord }) => `${action} (${chord})`).join(", ");
    return check("binds", "down", `not bound: ${list}`, "run `bin/tandem install`, then reload Hyprland so the Tandem chords are bound");
  }
  return check("binds", "ok", `${chords.length} chord(s) bound`);
}

const WINDOW_RULE = /o\.window\(\s*"((?:[^"\\]|\\.)*)"\s*,\s*\{([^}]*)\}/gs;

export function noScreenSharePatterns(lua: string): string[] {
  return [...lua.matchAll(WINDOW_RULE)]
    .filter((match) => /\bno_screen_share\s*=\s*true\b/.test(match[2] ?? ""))
    .map((match) => (match[1] ?? "").replace(/\\(.)/g, "$1"));
}

// Class names a pattern stands for: anchors and `.*` dropped, the top-level
// group's alternatives split, each character class replaced by its first
// member and escapes undone. A pattern is covered when every example is denied.
export function patternExamples(pattern: string): string[] {
  const core = pattern.replace(/^\^/, "").replace(/\$$/, "").replaceAll(".*", "");
  const group = /^\((.*)\)$/.exec(core);
  return (group?.[1] ?? core)
    .split("|")
    .map((alternative) => alternative.replace(/\[(.)[^\]]*\]/g, "$1").replace(/\\(.)/g, "$1"));
}

export function denyCoverageCheck(env: DoctorEnv, config: TandemConfig): Check {
  const dir = join(env.omarchyPath, "default", "hypr", "apps");
  if (!existsSync(dir)) return check("deny_coverage", "not_installed", `${dir} does not exist`, "set OMARCHY_PATH to the Omarchy install");
  const patterns = readdirSync(dir)
    .filter((file) => file.endsWith(".lua"))
    .sort()
    .flatMap((file) => noScreenSharePatterns(readFileSync(join(dir, file), "utf8")));
  const uncovered = patterns.filter(
    (pattern) => !patternExamples(pattern).every((example) => isDeniedClass(example, config.privacy.deny_classes)),
  );
  if (uncovered.length > 0) {
    const list = uncovered.join(", ");
    return check("deny_coverage", "degraded", `Omarchy hides windows Tandem does not deny: ${list}`, `add ${list} to privacy.deny_classes`);
  }
  return check("deny_coverage", "ok", `${patterns.length} no_screen_share pattern(s), all denied`);
}
