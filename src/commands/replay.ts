import type { Command } from "../cli.ts";
import { EXIT } from "../core/exit.ts";
import { TERMINAL_KINDS, readJournal } from "../core/journal.ts";
import type { JournalRecord } from "../core/journal.ts";
import { mergeTiming, timingDeltas } from "../core/timing.ts";
import type { TimingDeltas } from "../core/timing.ts";

export const name = "replay" as const;
export const summary = "Show journaled actions with their monotonic timings" as const;

const USAGE = "usage: tandem replay [--last N] [--task ID] [--json]";

export interface ActionRow extends TimingDeltas {
  readonly action_id: string;
  readonly task_id: string | null;
  readonly tool: string | null;
  readonly outcome: string;
  readonly t_wall: string;
}

interface Options {
  readonly last: number | null;
  readonly task: string | null;
  readonly json: boolean;
}

class UsageError extends Error {}

function parseArgs(argv: readonly string[]): Options {
  let last: number | null = null;
  let task: string | null = null;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--last" || arg === "--task") {
      const value = argv[i + 1];
      if (value === undefined) throw new UsageError(`${arg} needs a value`);
      i += 1;
      if (arg === "--task") task = value;
      else if (/^[1-9]\d*$/.test(value)) last = Number(value);
      else throw new UsageError(`--last needs a positive integer, got: ${value}`);
    } else {
      throw new UsageError(`unknown argument: ${arg}`);
    }
  }
  return { last, task, json };
}

function outcomeOf(records: readonly JournalRecord[]): string {
  const terminal = records.findLast((record) => (TERMINAL_KINDS as readonly string[]).includes(record.kind));
  if (terminal === undefined) return "pending";
  return terminal.outcome ?? terminal.kind.slice("action.".length);
}

/** One row per action id, in the order the actions first appear. */
export function actionRows(records: readonly JournalRecord[]): ActionRow[] {
  const byAction = Map.groupBy(
    records.filter((record) => record.action_id !== undefined),
    (record) => record.action_id ?? "",
  );
  return [...byAction].map(([actionId, group]) => ({
    action_id: actionId,
    task_id: group.find((record) => record.task_id !== undefined)?.task_id ?? null,
    tool: group.find((record) => record.tool !== undefined)?.tool ?? null,
    outcome: outcomeOf(group),
    t_wall: group[0]?.t_wall ?? "",
    ...timingDeltas(mergeTiming(group.flatMap((record) => record.timing ?? []))),
  }));
}

function ms(value: number | null): string {
  return value === null ? "-" : `${value.toFixed(3)}ms`;
}

function line(row: ActionRow): string {
  return [
    row.t_wall,
    row.action_id,
    `task=${row.task_id ?? "-"}`,
    `tool=${row.tool ?? "-"}`,
    `outcome=${row.outcome}`,
    `heard>understood=${ms(row.heard_to_understood_ms)}`,
    `understood>dispatched=${ms(row.understood_to_dispatched_ms)}`,
    `dispatched>effect=${ms(row.dispatched_to_effect_ms)}`,
  ].join("  ");
}

export function run(argv: readonly string[]): number {
  let options: Options;
  try {
    options = parseArgs(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    console.error(`${e.message}\n${USAGE}`);
    return EXIT.USAGE;
  }
  const all = actionRows(readJournal());
  const ofTask = options.task === null ? all : all.filter((row) => row.task_id === options.task);
  const rows = options.last === null ? ofTask : ofTask.slice(-options.last);
  if (options.json) console.log(JSON.stringify(rows));
  else for (const row of rows) console.log(line(row));
  return EXIT.OK;
}

export const command: Command = { name, summary, run };
