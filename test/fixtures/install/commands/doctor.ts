// Stands in for `tandem doctor` inside the temporary repository copies that
// test/install.test.ts installs from. FIXTURE_DOCTOR_BROKEN names failing core
// checks (comma separated); otherwise the baseline <state>/contracts.json is
// written, as the real `doctor --contracts` does on a first run.
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function stateDir(): string {
  const override = process.env["TANDEM_STATE_DIR"];
  if (override !== undefined && override !== "") return override;
  return join(process.env["XDG_STATE_HOME"] ?? join(homedir(), ".local", "state"), "tandem");
}

export const name = "doctor";
export const summary = "fixture doctor";

export function run(argv: readonly string[]): number {
  const json = argv.includes("--json");
  const broken = (process.env["FIXTURE_DOCTOR_BROKEN"] ?? "").split(",").filter((check) => check !== "");
  if (broken.length > 0) {
    const contracts = { status: "broken", failing: broken, changed: [] };
    console.log(json ? JSON.stringify({ ok: false, checks: [], contracts }) : `contracts: broken (${broken.join(", ")})`);
    return 1;
  }
  mkdirSync(stateDir(), { recursive: true });
  writeFileSync(join(stateDir(), "contracts.json"), `${JSON.stringify({ versions: { fixture: "1" } })}\n`);
  const contracts = { status: "ok", failing: [], changed: [] };
  console.log(json ? JSON.stringify({ ok: true, checks: [], contracts }) : "contracts: ok");
  return 0;
}
