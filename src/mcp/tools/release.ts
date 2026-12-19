import { prop, schema } from "../args.ts";
import { releaseRetainedLock, releaseRetainedLocks, retainedLocks } from "../../core/lock.ts";
import { okResult } from "../result.ts";
import type { TandemTool } from "../tool.ts";

export const tool: TandemTool = {
  name: "tandem_release",
  description: "Release the locks this server holds: one key (seat or window:<stable_id>), or all of them when key is omitted.",
  inputSchema: schema({ key: prop.string("The lock key to release.") }),
  call(args) {
    const key = args.optString("key");
    const released = key === undefined ? releaseRetainedLocks() : releaseRetainedLock(key) ? [key] : [];
    return Promise.resolve(okResult({ ok: true, released, held: retainedLocks() }));
  },
};
