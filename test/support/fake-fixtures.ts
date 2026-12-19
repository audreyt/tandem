#!/usr/bin/env bun
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listWindows } from "../../src/hypr/windows.ts";
import { sendEvent } from "../e2e/desk.ts";

// test/fixtures/launch.sh and kill.sh for the approval e2e tests:
//   fake-fixtures.ts launch <app> --id ID   prints launch.sh's JSON line
//   fake-fixtures.ts kill --id ID | --all
// The window is opened and closed by the fake desktop (fake-desk.ts); the
// record is kept in TANDEM_E2E_FIXTURE_DIR, as launch.sh keeps its own.

const dir = process.env["TANDEM_E2E_FIXTURE_DIR"] ?? "";

async function launch(id: string): Promise<number> {
  await sendEvent(`tandem-fake launch ${id}`);
  const window = (await listWindows()).find((candidate) => candidate.title === `tandem-fixture-${id}`);
  if (window === undefined) return 3;
  const record = { pid: window.pid, stableId: Number(window.stable_id), address: window.address, class: window.class, log: "" };
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, ...record }));
  console.log(JSON.stringify(record));
  return 0;
}

async function kill(ids: readonly string[]): Promise<number> {
  for (const id of ids) {
    await sendEvent(`tandem-fake kill ${id}`);
    rmSync(join(dir, `${id}.json`), { force: true });
  }
  return 0;
}

function recorded(): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.slice(0, -".json".length));
}

async function main(argv: readonly string[]): Promise<number> {
  if (dir === "") return 2;
  const [command, ...rest] = argv;
  if (command === "launch" && rest.length === 3 && rest[1] === "--id" && rest[2] !== undefined) return launch(rest[2]);
  if (command === "kill" && rest.length === 1 && rest[0] === "--all") return kill(recorded());
  if (command === "kill" && rest.length === 2 && rest[0] === "--id" && rest[1] !== undefined) return kill([rest[1]]);
  return 2;
}

process.exitCode = await main(process.argv.slice(2));
