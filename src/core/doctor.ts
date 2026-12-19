import { loadConfig } from "./config.ts";
import type { Check, DoctorEnv } from "./doctor-env.ts";
import { bindsCheck, denyCoverageCheck, hyprCheck, keyTrackerCheck, moduleCheck, spawnCheck } from "./doctor-hypr.ts";
import { deciderCheck, journalCheck, measuredCheck } from "./doctor-state.ts";
import {
  axCheck,
  bskCheck,
  dotfilesCheck,
  omarchyCheck,
  pluginCheck,
  rexCheck,
  seatCheck,
  skillCheck,
  sttCheck,
} from "./doctor-tools.ts";

// Every doctor check, in report order. Independent checks run together; ax
// waits for seat and measured for the hypr and omarchy versions.
export async function runDoctor(env: DoctorEnv): Promise<Check[]> {
  const config = loadConfig();
  const [hypr, rex, bsk, stt, seat, decider, plugin, module, keyTracker, spawn, binds, dotfiles, omarchy] =
    await Promise.all([
      hyprCheck(env),
      rexCheck(env),
      bskCheck(env),
      sttCheck(env, config),
      seatCheck(env, config),
      deciderCheck(env, config),
      pluginCheck(env),
      moduleCheck(env),
      keyTrackerCheck(env),
      spawnCheck(env),
      bindsCheck(env),
      dotfilesCheck(env, config),
      omarchyCheck(env),
    ]);
  const ax = await axCheck(env, seat.status === "ok");
  const measured = measuredCheck({ hyprland: hypr.version, omarchy: omarchy.version });
  return [
    hypr,
    rex,
    bsk,
    stt,
    seat,
    ax,
    decider,
    plugin,
    module,
    denyCoverageCheck(env, config),
    keyTracker,
    spawn,
    binds,
    skillCheck(env),
    dotfiles,
    journalCheck(),
    measured,
    omarchy,
  ];
}
