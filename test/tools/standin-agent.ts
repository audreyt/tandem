#!/usr/bin/env bun
// A stand-in for the drawer agent (plan todo 36, scenario E4).
//
//   bun run test/tools/standin-agent.ts [--log FILE]
//
// Prints `TICK <n> <mono ns>` every TICK_MS and echoes what it reads as
// `INPUT <text>`, so a hand-off sees its message on screen. Reading the
// interrupt key recorded in handoff.json (the one the stop effect sends),
// it prints `INTERRUPTED <mono ns>` and exits 0. SIGTERM or SIGHUP (a closed
// block) print `CLOSED <mono ns>` and exit 0. Every stamp is the system's
// CLOCK_MONOTONIC (src/core/timing.ts), the clock of Tandem's journal, so
// stamps of different processes compare; Bun's process.hrtime counts from
// this process's start and would not. Each line also goes to --log FILE.
import { appendFileSync } from "node:fs";
import { loadMechanics } from "../../src/door/handoff.ts";
import { monotonicNs } from "../../src/core/timing.ts";

const TICK_MS = 100;
const USAGE = "usage: bun run test/tools/standin-agent.ts [--log FILE]";

/** What `rex send-key` puts on the terminal for each key name the hand-off
 * spike may record. */
const KEY_BYTES: Readonly<Record<string, number>> = { escape: 0x1b };

/** The byte the recorded interrupt key arrives as; null when none was recorded. */
export function interruptByte(key: string | null): number | null {
  if (key === null) return null;
  const byte = KEY_BYTES[key];
  if (byte === undefined) throw new Error(`no byte is known for the interrupt key ${JSON.stringify(key)}`);
  return byte;
}

export function printable(chunk: Uint8Array): string {
  return new TextDecoder().decode(chunk).replace(/[\u0000-\u001f\u007f]+/g, " ");
}

function parseLog(argv: readonly string[]): string | null {
  if (argv.length === 0) return null;
  const [flag, file] = argv;
  if (flag === "--log" && file !== undefined && file !== "" && argv.length === 2) return file;
  console.error(USAGE);
  process.exit(2);
}

function main(argv: readonly string[]): void {
  const log = parseLog(argv);
  const key = interruptByte(loadMechanics()?.interrupt_key ?? null);
  const say = (line: string): void => {
    process.stdout.write(`${line}\n`);
    if (log !== null) appendFileSync(log, `${line}\n`);
  };
  const end = (word: string): never => {
    say(`${word} ${monotonicNs()}`);
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    process.exit(0);
  };
  for (const signal of ["SIGTERM", "SIGHUP"] as const) process.once(signal, () => end("CLOSED"));
  // Raw mode: the key arrives at once, not when a line ends.
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.on("data", (chunk: Buffer) => {
    if (key !== null && chunk.includes(key)) end("INTERRUPTED");
    say(`INPUT ${printable(chunk)}`);
  });
  let tick = 0;
  say(`TICK ${tick} ${monotonicNs()}`);
  setInterval(() => {
    tick += 1;
    say(`TICK ${tick} ${monotonicNs()}`);
  }, TICK_MS);
}

if (import.meta.main) main(process.argv.slice(2));
