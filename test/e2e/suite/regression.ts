import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../../../src/core/config.ts";
import { queryJson } from "../../../src/hypr/ipc.ts";
import { installPaths } from "../../../src/install/env.ts";
import { sha256 } from "../../../src/install/files.ts";
import { readManifest } from "../../../src/install/manifest.ts";
import { MANAGED_LINE } from "../../../src/install/render.ts";
import { HOSTED_MODEL_PATTERN, HOSTED_MODEL_SCOPE, POINTER_PATTERN, POINTER_SCOPE, hostedModelHits, pointerPathProblems } from "./audit.ts";
import { classifyOwnerBinds, judge, parseBinds } from "./binds.ts";
import type { Finding } from "./binds.ts";
import { Failed, Inconclusive, check } from "./ids.ts";
import { STEP_MS, isRecord, run } from "./kit.ts";
import type { Kit } from "./kit.ts";
import { CURSOR_CARRIED } from "./seat_task.ts";

// E8: what the owner had before Tandem still answers. E11: a journaled
// action of this run carries all three timing deltas. E12: no host pointer
// path and no hosted model in Tandem's source.

// bsk answers `status` after about 5 s when no browser is up (measured on the reference machine).
const BSK_MS = STEP_MS;
export const RUN_START = "run-start.txt";

function tandemChords(file: string): string[] {
  const generated: unknown = JSON.parse(readFileSync(file, "utf8"));
  const binds = isRecord(generated) ? generated["binds"] : undefined;
  return isRecord(binds) ? Object.values(binds).flatMap((bind) => (isRecord(bind) && typeof bind["chord"] === "string" ? [bind["chord"]] : [])) : [];
}

async function answers(kit: Kit, argv: readonly string[], ms: number = STEP_MS): Promise<Finding[]> {
  const ran = await run(argv, {}, ms);
  kit.note(`${argv.join(" ")}: exit ${ran.exit}${argv.includes("status") && !argv.includes("--json") ? ` (${ran.stdout.trim()})` : ""}`);
  return ran.exit === 0 ? [] : [{ level: "fail", what: `${argv.join(" ")} exited ${ran.exit}` }];
}

export async function e8(kit: Kit): Promise<void> {
  const paths = installPaths();
  const { rows, findings } = classifyOwnerBinds(parseBinds(await queryJson("binds")), tandemChords(paths.generatedJson));
  for (const row of rows) kit.note(`bind ${row.label}: ${JSON.stringify(row.descriptions)}`);
  const manifest = readManifest(paths.manifest);
  if (manifest === null) throw new Failed(`no install manifest at ${paths.manifest}`);
  const now = sha256(readFileSync(paths.bindingsLua));
  kit.note(`bindings.lua sha256 ${now}; manifest ${String(manifest.bindings_lua_sha256)}`);
  if (now !== manifest.bindings_lua_sha256) findings.push({ level: "inconclusive", what: "bindings.lua differs from the hash taken at install (Tandem never writes it)" });
  const managed = readFileSync(manifest.host_lua.original, "utf8").split("\n").filter((line) => line.trim() === MANAGED_LINE);
  kit.note(`host.lua managed lines: ${managed.length}`);
  if (managed.length !== 1) findings.push({ level: "fail", what: `host.lua holds ${managed.length} managed lines` });
  findings.push(...(await answers(kit, ["rex", "whoami", "--json"])));
  findings.push(...(await answers(kit, ["bsk", "status", "--json"], BSK_MS)));
  const backend = loadConfig().stt.backend;
  findings.push(...(await answers(kit, [backend, "status"])));
  if (backend !== "superwhisper" && Bun.which("superwhisper") !== null) findings.push(...(await answers(kit, ["superwhisper", "status"])));
  if (Bun.which("superwhisper") === null) kit.note("superwhisper is not installed here; the configured speech backend is checked instead");
  const verdict = judge(findings);
  const what = findings.map((finding) => finding.what).join("; ");
  if (verdict === "fail") throw new Failed(what);
  if (verdict === "inconclusive") throw new Inconclusive(what);
}

const DELTAS = ["heard_to_understood_ms", "understood_to_dispatched_ms", "dispatched_to_effect_ms"] as const;

export async function e11(kit: Kit): Promise<void> {
  const since = kit.carried(RUN_START) ?? new Date().toISOString();
  const dir = kit.temp();
  const touched = join(dir, "e11.touched");
  const phrases = join(dir, "phrases.toml");
  writeFileSync(phrases, `[[phrase]]\nsay = ["計時口令"]\nrun = ["touch", ${JSON.stringify(touched)}]\n`);
  const said = await kit.tandem(["say", "--text", "計時口令", "--json"], { TANDEM_PHRASES: phrases });
  check(said.exit === 0 && existsSync(touched), `the timing phrase exited ${said.exit}`);
  const replay = await kit.tandem(["replay", "--last", "10", "--json"]);
  const rows: unknown = JSON.parse(replay.stdout);
  check(replay.exit === 0 && Array.isArray(rows), `tandem replay exited ${replay.exit}`);
  const timed = rows.filter((row) => isRecord(row) && typeof row["t_wall"] === "string" && row["t_wall"] >= since && DELTAS.every((name) => typeof row[name] === "number"));
  check(timed.length > 0, `no replay row since ${since} has all three deltas`);
  kit.note(`${timed.length} of ${rows.length} replay rows since ${since} carry all three deltas; latest ${JSON.stringify(timed.at(-1))}`);
}

export async function e12(kit: Kit): Promise<void> {
  const listed = await run(["grep", "-rnlE", POINTER_PATTERN, ...POINTER_SCOPE]);
  check(listed.exit === 0, `grep for pointer paths exited ${listed.exit}`);
  kit.note(`pointer-path grep names: ${JSON.stringify(listed.stdout.trim().split("\n"))}`);
  const problems = pointerPathProblems(listed.stdout);
  check(problems.length === 0, problems.join("; "));
  const unit = await run(["python3", "-I", "-B", "-m", "unittest", "discover", "-s", "helpers", "-p", "test_seat_input.py"]);
  check(unit.exit === 0, `helpers/test_seat_input.py exited ${unit.exit}: ${unit.stderr.trim().split("\n").at(-1) ?? ""}`);
  kit.note(`helpers/test_seat_input.py: ${unit.stderr.trim().split("\n").at(-1) ?? ""}`);
  const hosted = await run(["grep", "-rniE", HOSTED_MODEL_PATTERN, ...HOSTED_MODEL_SCOPE]);
  const hits = hostedModelHits(hosted.stdout);
  check(hosted.exit === 1 && hits.length === 0, `grep for hosted models exited ${hosted.exit}: ${hits.join(" | ")}`);
  kit.note("hosted-model grep prints nothing");
  const cursor = kit.carried(CURSOR_CARRIED);
  kit.note(cursor === null ? "E3 did not run in this invocation; no cursorpos was recorded around it" : `hyprctl cursorpos around E3: ${cursor}`);
}
