import { cancelRecording } from "../../door/listen.ts";
import type { EffectReport } from "../registry.ts";

// On stop, a recording in progress is cancelled: the recorder is stopped
// and its WAV deleted, so nothing heard before the stop is transcribed.
// With no recording, nothing is done.

export const name = "listen";

export async function run(): Promise<EffectReport | undefined> {
  const id = await cancelRecording();
  return id === undefined ? undefined : { acted_on: id };
}
