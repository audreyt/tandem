import { readFileSync } from "node:fs";

// The program `tandem open` launched, as /proc shows it. The launch runs
// `setsid`, so the pid it writes to its pid file leads a session and a
// process group of its own: a window is the program's when its process is
// in that session or below that pid, and ending the program ends the group.

export interface Processes {
  /** The pid the launch wrote, or null while it has written none. */
  launchedRoot(pidFile: string): number | null;
  descends(pid: number, root: number): boolean;
  killGroup(root: number): void;
}

function isGone(e: unknown): boolean {
  const code = (e as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ESRCH";
}

/** Fields of /proc/<pid>/stat after the command name: state, ppid, pgrp, session, ... */
function statFields(pid: number): string[] | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  } catch (e) {
    if (isGone(e)) return null;
    throw e;
  }
}

export const procProcesses: Processes = {
  launchedRoot(pidFile) {
    let text: string;
    try {
      text = readFileSync(pidFile, "utf8");
    } catch (e) {
      if (isGone(e)) return null;
      throw e;
    }
    // A pid file still being written holds no complete line yet.
    const match = /^([1-9]\d*)\n/.exec(text);
    return match === null ? null : Number(match[1]);
  },
  descends(pid, root) {
    if (Number(statFields(pid)?.[3]) === root) return true;
    for (let current = pid; current > 1; ) {
      if (current === root) return true;
      const fields = statFields(current);
      if (fields === null) return false;
      current = Number(fields[1]);
    }
    return false;
  },
  killGroup(root) {
    try {
      process.kill(-root, "SIGTERM");
    } catch (e) {
      if (!isGone(e)) throw e;
    }
  },
};
