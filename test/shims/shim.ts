#!/usr/bin/env bun
// The one command double behind every name in test/shims/bin and
// test/shims/presets/*. See test/shims/README.md for the contract.
import { appendFileSync, readFileSync } from "node:fs";

// Exit statuses of the double itself, chosen like a shell's: 127 when no
// rule answers the call, 126 when the double cannot run as configured.
const UNMATCHED = 127;
const MISCONFIGURED = 126;

interface Rule {
  readonly match: readonly string[] | RegExp;
  readonly stdout: string;
  readonly stderr: string;
  readonly exit: number;
  readonly untilSignal: boolean;
}

class ScriptError extends Error {}

function field<T>(rule: Record<string, unknown>, key: string, kind: "string" | "number" | "boolean", fallback: T): T {
  const value = rule[key];
  if (value === undefined) return fallback;
  if (typeof value !== kind) throw new ScriptError(`rule field '${key}' must be a ${kind}`);
  return value as T;
}

function parseRule(raw: unknown): Rule {
  if (typeof raw !== "object" || raw === null) throw new ScriptError("a rule must be an object");
  const rule = raw as Record<string, unknown>;
  const match = rule["match"];
  const isArgv = Array.isArray(match) && match.every((part) => typeof part === "string");
  if (!isArgv && typeof match !== "string") {
    throw new ScriptError("rule field 'match' must be an array of strings or a regular expression string");
  }
  return {
    match: isArgv ? (match as string[]) : new RegExp(match as string),
    stdout: field(rule, "stdout", "string", ""),
    stderr: field(rule, "stderr", "string", ""),
    exit: field(rule, "exit", "number", 0),
    untilSignal: field(rule, "until_signal", "boolean", false),
  };
}

function parseScript(text: string): Rule[] {
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new ScriptError("the script must be a JSON array of rules");
  return parsed.map(parseRule);
}

function matches(rule: Rule, call: readonly string[]): boolean {
  if (rule.match instanceof RegExp) return rule.match.test(call.join(" "));
  return rule.match.length <= call.length && rule.match.every((part, at) => part === "*" || part === call[at]);
}

function recordedEnv(): Record<string, string | null> {
  const names = (process.env["TANDEM_SHIM_ENV"] ?? "").split(/[,:]/).filter((name) => name !== "");
  return Object.fromEntries(names.map((name) => [name, process.env[name] ?? null]));
}

function signalled(): Promise<void> {
  return new Promise((resolve) => {
    // A pending signal handler does not keep the process alive; this does.
    const alive = setInterval(() => {}, 2 ** 30);
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.once(signal, () => {
        clearInterval(alive);
        resolve();
      });
    }
  });
}

async function main(): Promise<number> {
  const cmd = process.env["TANDEM_SHIM_NAME"];
  if (cmd === undefined || cmd === "") {
    console.error("shim: TANDEM_SHIM_NAME is not set; run a double through test/shims/bin/<command>");
    return MISCONFIGURED;
  }
  const argv = process.argv.slice(2);

  let rules: Rule[] = [];
  const scriptPath = process.env["TANDEM_SHIM_SCRIPT"];
  if (scriptPath !== undefined && scriptPath !== "") {
    try {
      rules = parseScript(readFileSync(scriptPath, "utf8"));
    } catch (error) {
      console.error(`shim: cannot use script ${scriptPath}: ${error instanceof Error ? error.message : String(error)}`);
      return MISCONFIGURED;
    }
  }
  const rule = rules.find((candidate) => matches(candidate, [cmd, ...argv]));

  const logPath = process.env["TANDEM_SHIM_LOG"];
  if (logPath !== undefined && logPath !== "") {
    appendFileSync(logPath, `${JSON.stringify({ cmd, argv, env: recordedEnv(), matched: rule !== undefined })}\n`);
  }
  if (rule === undefined) {
    console.error(`shim: no rule matches: ${[cmd, ...argv].join(" ")}`);
    return UNMATCHED;
  }

  // Listening starts before any output: a caller that waits for the output
  // and then signals can never signal a process that is not yet listening.
  const stop = rule.untilSignal ? signalled() : Promise.resolve();
  await Bun.write(Bun.stdout, rule.stdout);
  await Bun.write(Bun.stderr, rule.stderr);
  await stop;
  return rule.exit;
}

process.exit(await main());
