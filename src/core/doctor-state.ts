import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { auditFilePath } from "./audit.ts";
import { capturesDir } from "./captures.ts";
import type { TandemConfig } from "./config.ts";
import { DECISION_FILES, loadDecisionFile } from "./config.ts";
import type { DecisionFileName } from "./config.ts";
import { check, errorText } from "./doctor-env.ts";
import type { Check, DoctorEnv } from "./doctor-env.ts";
import { journalDir, pendingUnknown, readJournal } from "./journal.ts";

// Checks of Tandem's own configuration and files.

/** The `Host` an endpoint names in its fragment (`#host=127.0.0.1:18089`),
 * matching the decider: through a tunnel the local port is not the server's,
 * and a loopback server answers only requests naming its own authority. */
export function endpointHost(endpoint: string): string | null {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return new URLSearchParams(endpoint.split("#", 2)[1] ?? "").get("host") || null;
  }
  return new URLSearchParams(url.hash.slice(1)).get("host") || null;
}

export function modelsUrl(endpoint: string): string {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    const base = endpoint.replace(/#.*$/, "").replace(/\/+$/, "").replace(/\/v1\/systemone$/, "");
    return `${base}/v1/models`;
  }
  url.hash = "";
  url.pathname = `${url.pathname.replace(/\/+$/, "").replace(/\/v1\/systemone$/, "")}/v1/models`;
  return url.href;
}

async function probeEndpoint(env: DoctorEnv, endpoint: string): Promise<{ up: boolean; text: string }> {
  const started = env.now();
  try {
    const host = endpointHost(endpoint);
    const response = await env.fetch(modelsUrl(endpoint), host === null ? undefined : { headers: { host } });
    await response.body?.cancel();
    const ms = Math.round(env.now() - started);
    return { up: response.ok, text: `${endpoint}: HTTP ${response.status} in ${ms} ms` };
  } catch (e) {
    return { up: false, text: `${endpoint}: ${errorText(e)}` };
  }
}

export async function deciderCheck(env: DoctorEnv, config: TandemConfig): Promise<Check> {
  const { enabled, endpoints } = config.decider;
  if (!enabled) return check("decider", "disabled", "decider.enabled is false");
  if (endpoints.length === 0) {
    return check("decider", "not_installed", "no decider endpoint is configured", "add an endpoint to decider.endpoints, or set decider.enabled to false");
  }
  const results = await Promise.all(endpoints.map((endpoint) => probeEndpoint(env, endpoint)));
  const detail = results.map((result) => result.text).join("; ");
  const up = results.filter((result) => result.up).length;
  if (up === results.length) return check("decider", "ok", detail);
  const fix = "start the decider server or its tunnel, or remove the endpoint from decider.endpoints; routing falls back to the agent meanwhile";
  return check("decider", up === 0 ? "down" : "degraded", detail, fix);
}

function sizeOf(path: string): number {
  if (!existsSync(path)) return 0;
  const stat = statSync(path);
  if (!stat.isDirectory()) return stat.size;
  return readdirSync(path).reduce((sum, name) => sum + sizeOf(join(path, name)), 0);
}

export function journalCheck(): Check {
  const pending = pendingUnknown(readJournal(() => undefined)).length;
  const sizes = `journal ${sizeOf(journalDir())} B, audit ${sizeOf(auditFilePath())} B, captures ${sizeOf(capturesDir())} B`;
  if (pending > 0) {
    return check(
      "journal",
      "degraded",
      `${pending} action(s) with unknown effect; ${sizes}`,
      "look at the listed actions with `tandem replay` and confirm by hand whether each one happened",
    );
  }
  return check("journal", "ok", `no action with unknown effect; ${sizes}`);
}

export interface RunningVersions {
  readonly hyprland: string | undefined;
  readonly omarchy: string | undefined;
}

export function measuredCheck(running: RunningVersions): Check {
  const drift: string[] = [];
  for (const name of Object.keys(DECISION_FILES) as DecisionFileName[]) {
    const file = loadDecisionFile(name);
    const measured = typeof file === "object" && file !== null ? (file as Record<string, unknown>)["measured_on"] : undefined;
    if (typeof measured !== "object" || measured === null) continue;
    for (const component of ["hyprland", "omarchy"] as const) {
      const was = (measured as Record<string, unknown>)[component];
      const now = running[component];
      if (now !== undefined && typeof was === "string" && was !== now) drift.push(`${name}: ${component} ${was} -> ${now}`);
    }
  }
  if (drift.length > 0) return check("measured", "degraded", drift.join("; "), "re-run the spikes");
  if (running.hyprland === undefined || running.omarchy === undefined) {
    return check("measured", "degraded", "the running Hyprland or Omarchy version is unknown", "fix the hypr and omarchy checks, then re-run doctor");
  }
  return check("measured", "ok", "every decision file was measured on the running versions");
}
