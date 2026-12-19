import { closeSync, fstatSync, openSync, readSync, readdirSync, watch } from "node:fs";
import { join } from "node:path";
import { journalDir } from "../core/journal.ts";
import { isHandedOver } from "../core/ownership.ts";
import { ensureDir } from "../core/paths.ts";
import { handedNote } from "../commands/_note.ts";
import type { HandedNote } from "../commands/_note.ts";
import { bareAddress, isDeniedWindow, loadViewer, viewWindow } from "../commands/windows.ts";
import type { Viewer, WindowView } from "../commands/windows.ts";
import type { EventKind } from "./decision.ts";
import { EventStream } from "./events.ts";
import type { HyprEvent } from "./events.ts";
import { HyprError, realSchedule, resolveInstance } from "./ipc.ts";
import type { IpcOptions } from "./ipc.ts";
import { listWindows } from "./windows.ts";
import type { HyprWindow } from "./windows.ts";

// Waiting on compositor events and on the journal tail: one window event,
// awaited on a subscription that is live before `{"waiting":true}` is
// printed, so whoever reads that line may trigger at once. The compositor
// is asked for its window list only when an event names a window not yet
// known; nothing here asks on a timer.

export const WAIT_EVENTS = ["open", "close", "title", "active", "workspace", "handed"] as const;
export type WaitEvent = (typeof WAIT_EVENTS)[number];

export interface WaitRequest {
  readonly event: WaitEvent;
  readonly stableId?: string;
  readonly classPattern?: RegExp;
  readonly timeoutMs: number;
}

/** The event and the window it is about, shown as `tandem windows` shows
 * it. `stable_id` is null when the window was never seen, which only an
 * unfiltered wait reports. */
export type WaitResult = { readonly event: WaitEvent; readonly stable_id: string | null } & Partial<
  Omit<WindowView, "stable_id">
>;

export interface WaitOptions extends IpcOptions {
  /** Called once the subscription is live. */
  readonly onWaiting?: () => void;
}

const COMPOSITOR_KIND = {
  open: "open",
  close: "close",
  title: "title",
  active: "active",
  workspace: "move",
} as const satisfies Record<Exclude<WaitEvent, "handed">, EventKind>;

function accept(request: WaitRequest, viewer: Viewer, window: HyprWindow | null): WaitResult | null {
  if (window === null) {
    const unfiltered = request.stableId === undefined && request.classPattern === undefined;
    return unfiltered ? { event: request.event, stable_id: null } : null;
  }
  if (request.stableId !== undefined && window.stable_id !== request.stableId) return null;
  if (request.classPattern !== undefined) {
    // A denied window's class is not told, so no pattern can probe for it.
    if (isDeniedWindow(window, viewer) || !request.classPattern.test(window.class)) return null;
  }
  return { event: request.event, ...viewWindow(window, viewer) };
}

function timedOut(request: WaitRequest): HyprError {
  return new HyprError("timeout", `no matching ${request.event} event within ${request.timeoutMs} ms`);
}

interface Turn<T> {
  readonly result: Promise<T>;
  /** Runs `step` after every earlier one; its first non-null value is the result. */
  readonly enqueue: (step: () => Promise<T | null>) => void;
  readonly fail: (reason: unknown) => void;
}

function turn<T>(): Turn<T> {
  let settled = false;
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason: unknown) => void = () => undefined;
  const result = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const fail = (reason: unknown): void => {
    if (settled) return;
    settled = true;
    reject(reason);
  };
  let queue: Promise<void> = Promise.resolve();
  const enqueue = (step: () => Promise<T | null>): void => {
    queue = queue.then(async () => {
      if (settled) return;
      try {
        const value = await step();
        if (value === null || settled) return;
        settled = true;
        resolve(value);
      } catch (e) {
        fail(e);
      }
    });
  };
  return { result, enqueue, fail };
}

async function fromCompositor(
  request: WaitRequest,
  viewer: Viewer,
  tagEvent: RegExp | null,
  options: WaitOptions,
): Promise<WaitResult> {
  const wanted = request.event === "handed" ? null : COMPOSITOR_KIND[request.event];
  const stream = await EventStream.connect(options);
  const done = new AbortController();
  try {
    const known = new Map<string, HyprWindow>();
    const refresh = async (): Promise<HyprWindow[]> => {
      const windows = await listWindows(options);
      known.clear();
      for (const window of windows) known.set(bareAddress(window.address), window);
      return windows;
    };
    const isTagLine = (event: HyprEvent): boolean => tagEvent !== null && tagEvent.test(event.line);

    const handle = async (event: HyprEvent): Promise<WaitResult | null> => {
      if (event.kind === "close") {
        const window = known.get(event.address) ?? null;
        known.delete(event.address);
        return wanted === "close" ? accept(request, viewer, window) : null;
      }
      if (event.kind === "title" || event.kind === "move") {
        const window = known.get(event.address);
        if (window !== undefined) {
          const change = event.kind === "title" ? { title: event.title } : { workspace: event.workspace };
          known.set(event.address, { ...window, ...change });
        }
      }
      if (wanted === null) {
        if (!isTagLine(event)) return null;
        const before = new Map([...known.values()].map((window) => [window.stable_id, isHandedOver(window, viewer.decision)]));
        for (const window of await refresh()) {
          if (isHandedOver(window, viewer.decision) === (before.get(window.stable_id) ?? false)) continue;
          const result = accept(request, viewer, window);
          if (result !== null) return result;
        }
        return null;
      }
      if (event.kind !== wanted) return null;
      const address = "address" in event ? event.address : "";
      if (address !== "" && !known.has(address)) await refresh();
      return accept(request, viewer, known.get(address) ?? null);
    };

    const waiting = turn<WaitResult>();
    const relevant = (event: HyprEvent): boolean =>
      event.kind === "close" || event.kind === "title" || event.kind === "move" || event.kind === wanted || (wanted === null && isTagLine(event));
    // The filter accepts nothing: it hands each event to the queue, and the
    // stream's own wait ends only by the timeout or with the stream.
    stream
      .waitFor(
        (event) => {
          if (relevant(event)) waiting.enqueue(() => handle(event));
          return false;
        },
        request.timeoutMs,
        done.signal,
      )
      .catch((e: unknown) => waiting.fail(e instanceof HyprError && e.code === "timeout" ? timedOut(request) : e));
    waiting.enqueue(async () => {
      await refresh();
      options.onWaiting?.();
      return null;
    });
    return await waiting.result;
  } finally {
    done.abort();
    stream.close();
  }
}

/** Reads what was appended to the journal's files since the last call. */
function journalTail(dir: string): () => HandedNote[] {
  const offsets = new Map<string, number>();
  return () => {
    const notes: HandedNote[] = [];
    for (const file of readdirSync(dir).filter((entry) => entry.endsWith(".ndjson")).sort()) {
      const from = offsets.get(file) ?? 0;
      const fd = openSync(join(dir, file), "r");
      let text: string;
      try {
        const size = fstatSync(fd).size;
        if (size <= from) continue;
        const bytes = Buffer.alloc(size - from);
        const read = readSync(fd, bytes, 0, bytes.byteLength, from);
        // A line still being written has no newline yet; it is read next time.
        const end = bytes.subarray(0, read).lastIndexOf(0x0a);
        if (end < 0) continue;
        offsets.set(file, from + end + 1);
        text = bytes.subarray(0, end).toString("utf8");
      } finally {
        closeSync(fd);
      }
      for (const line of text.split("\n")) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch (e) {
          if (!(e instanceof SyntaxError)) throw e;
          continue;
        }
        const note = handedNote(parsed);
        if (note !== null) notes.push(note);
      }
    }
    return notes;
  };
}

async function fromJournal(request: WaitRequest, viewer: Viewer, options: WaitOptions): Promise<WaitResult> {
  const dir = ensureDir(journalDir());
  const unread = journalTail(dir);
  const waiting = turn<WaitResult>();

  const handle = async (note: HandedNote): Promise<WaitResult | null> => {
    if (request.stableId !== undefined && note.stable_id !== request.stableId) return null;
    const window = (await listWindows(options)).find((candidate) => candidate.stable_id === note.stable_id);
    if (window === undefined) {
      return request.classPattern === undefined ? { event: "handed", stable_id: note.stable_id, handed: note.handed } : null;
    }
    const result = accept(request, viewer, window);
    return result === null ? null : { ...result, handed: note.handed };
  };
  const take = (): void => {
    try {
      for (const note of unread()) waiting.enqueue(() => handle(note));
    } catch (e) {
      waiting.fail(e);
    }
  };

  const watcher = watch(dir, take);
  watcher.on("error", waiting.fail);
  const cancel = (options.schedule ?? realSchedule)(() => waiting.fail(timedOut(request)), request.timeoutMs);
  try {
    // With the watch already open, everything on disk now is the past.
    unread();
    options.onWaiting?.();
    return await waiting.result;
  } finally {
    cancel();
    watcher.close();
  }
}

/** Waits for the first event the request accepts. Rejects with a HyprError
 * `timeout` (exit 3) when none comes in time. */
export async function waitForWindowEvent(request: WaitRequest, options: WaitOptions = {}): Promise<WaitResult> {
  const instance = options.instance ?? resolveInstance();
  const scoped: WaitOptions = { ...options, instance };
  const viewer = loadViewer(scoped);
  const tagEvent = viewer.decision.tag.event;
  if (request.event === "handed" && tagEvent === null) return fromJournal(request, viewer, scoped);
  return fromCompositor(request, viewer, tagEvent, scoped);
}
