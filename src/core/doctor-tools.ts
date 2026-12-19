import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { TandemConfig } from "./config.ts";
import { loadDecisionFile } from "./config.ts";
import { check, firstLine, parseJsonObject } from "./doctor-env.ts";
import type { Check, DoctorEnv, RunResult } from "./doctor-env.ts";
import { runtimeDir } from "./paths.ts";

// Checks of the programs Tandem talks to, each through one read-only call.

function failed(name: string, run: RunResult & { found: true }, fix: string): Check {
  const said = firstLine(run.stderr) || firstLine(run.stdout);
  return check(name, "down", `exit ${run.code}${said === "" ? "" : `: ${said}`}`, fix);
}

export async function rexCheck(env: DoctorEnv): Promise<Check> {
  const run = await env.run(["rex", "whoami", "--json"]);
  if (!run.found) return check("rex", "not_installed", "rex is not on PATH", "install Rex and make sure `rex` is on PATH");
  if (run.code !== 0) return failed("rex", run, "start the Rex server, then run `rex whoami` to confirm it answers");
  const who = parseJsonObject(run.stdout);
  const version = who?.["rex_version"];
  const api = who?.["api_revision"];
  if (typeof version !== "string" || typeof api !== "number") {
    return check("rex", "degraded", "`rex whoami --json` did not report rex_version and api_revision", "update Rex to a release with `whoami --json`");
  }
  return { ...check("rex", "ok", `Rex ${version}, API revision ${api}`), version: `${version}/api${api}` };
}

export async function bskCheck(env: DoctorEnv): Promise<Check> {
  const run = await env.run(["bsk", "status", "--json"]);
  if (!run.found) return check("bsk", "not_installed", "bsk is not on PATH", "install bsk if you want browser tools");
  if (run.code !== 0) return failed("bsk", run, "start the bsk daemon, then run `bsk status`");
  const status = parseJsonObject(run.stdout);
  const daemon = status?.["daemon_version"];
  const protocol = status?.["protocol_version"];
  const browsers = status?.["browsers"];
  if (typeof daemon !== "string") {
    return check("bsk", "degraded", "`bsk status --json` did not report daemon_version", "update bsk to a release with `status --json`");
  }
  const count = Array.isArray(browsers) ? browsers.length : typeof browsers === "number" ? browsers : 0;
  const detail = `daemon ${daemon}, protocol ${String(protocol)}, ${count} browser(s) connected`;
  return { ...check("bsk", "ok", detail), version: `${daemon}/${String(protocol)}` };
}

const STT_STATUS: Readonly<Record<string, readonly string[]>> = {
  "omarchy-voice": ["omarchy-voice", "doctor", "--json"],
};

export async function sttCheck(env: DoctorEnv, config: TandemConfig): Promise<Check> {
  const backend = config.stt.backend;
  if (loadDecisionFile("stt") === undefined || backend === "") {
    return check("stt", "not_installed", "no speech-to-text backend has been measured", "run the speech-to-text spike to choose a backend");
  }
  const run = await env.run(STT_STATUS[backend] ?? [backend, "status"]);
  if (!run.found) return check("stt", "not_installed", `${backend} is not on PATH`, `install ${backend} or choose another backend`);
  if (run.code !== 0) return failed("stt", run, `open ${backend} and make sure it is ready`);
  return check("stt", "ok", `${backend} answers its status call`);
}

export async function seatCheck(env: DoctorEnv, config: TandemConfig): Promise<Check> {
  const backend = config.seat.backend;
  if (backend === "") {
    return check("seat", "not_installed", "no seat backend has been measured", "run the seat spike to choose a backend");
  }
  const sway = await env.run(["sway", "--version"]);
  if (!sway.found) return check("seat", "not_installed", "sway is not on PATH", "install sway to use the agent seat");
  const swayVersion = firstLine(sway.stdout);
  const dir = join(runtimeDir(), "seat");
  const display = existsSync(join(dir, "display")) ? readFileSync(join(dir, "display"), "utf8").trim() : "";
  if (display === "") return check("seat", "disabled", `not up (backend ${backend}, ${swayVersion})`);
  const scope = await env.run(["systemctl", "--user", "is-active", "tandem-seat.scope"]);
  const active = scope.found && scope.stdout.trim() === "active";
  const answer = active ? await env.run(["swaymsg", "-s", join(dir, "sway.sock"), "-t", "get_version"]) : undefined;
  if (answer === undefined || !answer.found || answer.code !== 0) {
    const why = active ? "its sway does not answer" : "its scope is not active";
    return check("seat", "down", `display ${display} is recorded but ${why}`, "run `tandem seat down`, then `tandem seat up`");
  }
  return check("seat", "ok", `up on ${display}, backend ${backend}, ${swayVersion}`);
}

export async function axCheck(env: DoctorEnv, seatUp: boolean): Promise<Check> {
  const helper = join(env.helpersDir, "atspi_helper.py");
  if (!existsSync(helper)) {
    return check("ax", "not_installed", "the accessibility helper is not installed", "update Tandem to a version that ships the accessibility helper");
  }
  if (!seatUp) return check("ax", "disabled", "the seat is not up, so its accessibility bus is not asked");
  const run = await env.run(["python3", "-I", helper, "count", "--json"]);
  if (!run.found || run.code !== 0) {
    return check("ax", "down", "the accessibility helper failed", "check that python3 can import gi.repository.Atspi");
  }
  const apps = parseJsonObject(run.stdout)?.["applications"];
  return check("ax", "ok", `${typeof apps === "number" ? apps : "an unknown number of"} application(s) on the bus`);
}

export async function pluginCheck(env: DoctorEnv): Promise<Check> {
  const run = await env.run(["omarchy-shell", "tandem", "ping"]);
  const fix = "install the Tandem shell plugin with `bin/tandem install`, then restart the shell";
  if (!run.found) return check("plugin", "not_installed", "omarchy-shell is not on PATH", fix);
  if (run.code !== 0) return failed("plugin", run, fix);
  return check("plugin", "ok", `the shell plugin answered: ${firstLine(run.stdout) || "ok"}`);
}

const NEEDS_DECISION = 2;

export async function dotfilesCheck(env: DoctorEnv, config: TandemConfig): Promise<Check> {
  const argv = config.dotfiles.status_command;
  const fix = "set dotfiles.status_command in your Tandem config to your dotfiles status command";
  if (argv.length === 0) return check("dotfiles", "not_installed", "no dotfiles status command is configured", fix);
  const run = await env.run(argv);
  if (!run.found) return check("dotfiles", "not_installed", `${argv[0]} is not on PATH`, fix);
  if (run.code === 0) return check("dotfiles", "ok", "the dotfiles status command reports nothing to do");
  if (run.code === NEEDS_DECISION) {
    return check("dotfiles", "degraded", "exit 2: a file needs a decision", "run your dotfiles status command and decide each file it lists");
  }
  return failed("dotfiles", run, "run your dotfiles status command and fix what it reports");
}

export async function omarchyCheck(env: DoctorEnv): Promise<Check> {
  const run = await env.run(["omarchy-version"]);
  if (!run.found) return check("omarchy", "not_installed", "omarchy-version is not on PATH", "run Tandem on an Omarchy desktop");
  if (run.code !== 0) return failed("omarchy", run, "repair the Omarchy install so `omarchy-version` answers");
  const version = firstLine(run.stdout);
  return { ...check("omarchy", "ok", `Omarchy ${version}`), version };
}

const SKILL_DIRS = [".agents/skills", ".omo/agent/skills", ".claude/skills", ".codex/skills"] as const;

export function skillCheck(env: DoctorEnv): Check {
  const present = SKILL_DIRS.filter((dir) => existsSync(join(env.home, dir, "tandem")));
  if (present.length === 0) {
    return check("skill", "not_installed", "no harness skill directory contains tandem", "install the Tandem skill with `bin/tandem install`");
  }
  return check("skill", "ok", `tandem skill in ~/${present.join(", ~/")}`);
}
