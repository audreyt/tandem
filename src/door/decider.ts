import { createConnection } from "node:net";
import type { TandemConfig } from "../core/config.ts";
import { realSchedule, type Schedule } from "../hypr/ipc.ts";

// The optional typed decider: one System One `choice` question
// (`POST /v1/systemone`, the schema validated by YASAKANI's systemone.py)
// asking which candidate an utterance means. It may select among candidates
// the exact rules already found, never authorise anything, and the door must
// be correct with it removed: every failure is `{ available: false }`.

export type DeciderSettings = TandemConfig["decider"];

export interface DeciderIO {
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** Resolves once a TCP connection to the endpoint's host and port opens. */
  readonly connect: (url: URL, signal: AbortSignal) => Promise<void>;
  readonly schedule: Schedule;
}

export interface Decider {
  readonly settings: DeciderSettings;
  readonly io: DeciderIO;
}

export interface DeciderOption {
  /** The answer label: a catalogue route or `window:<verb>`. */
  readonly id: string;
  readonly summary: string;
}

export type Unavailable =
  | "disabled"
  | "no_endpoints"
  | "no_options"
  | "too_large"
  | "bad_endpoint"
  | "connect_timeout"
  | "unreachable"
  | "timeout"
  | "http_status"
  | "malformed";

export type Rejection = "none" | "below_threshold" | "small_margin";

/** `p` is the top probability, `lead` its distance to the second. */
export type Choice =
  | { readonly available: false; readonly reason: Unavailable }
  | { readonly available: true; readonly accepted: true; readonly choice: string; readonly p: number; readonly lead: number }
  | {
      readonly available: true;
      readonly accepted: false;
      readonly reason: Rejection;
      readonly choice: string;
      readonly p: number;
      readonly lead: number;
    };

export const NONE = "none";
export const QUESTION_ID = "intent";
export const MAX_REQUEST_BYTES = 4096;
export const CONNECT_LIMIT_MS = 150;

const INSTRUCTIONS =
  "Which option is the command that `utterance` asks the desktop to run? " +
  "Choose none when no option is what it asks for.";
const NONE_MEANING = "None of the other options is what the utterance asks for.";

/** The request body: text only, never an image (Clef takes text records). */
export interface SystemOneRequest {
  readonly model: string;
  readonly state: { readonly utterance: string };
  readonly questions: {
    readonly [QUESTION_ID]: {
      readonly type: "choice";
      readonly instructions: string;
      readonly criteria: Readonly<Record<string, string>>;
    };
  };
}

/** One choice question over the options plus `none`, which is always last
 * and never doubled (an option with that id is folded into it). */
export function requestFor(utterance: string, options: readonly DeciderOption[], model: string): SystemOneRequest {
  const criteria: Record<string, string> = {};
  for (const option of options) if (option.id !== NONE) criteria[option.id] = option.summary;
  criteria[NONE] = NONE_MEANING;
  return {
    model,
    state: { utterance },
    questions: { [QUESTION_ID]: { type: "choice", instructions: INSTRUCTIONS, criteria } },
  };
}

interface Answer {
  readonly choice: string;
  readonly p: number;
  readonly lead: number;
}

type Attempt = { readonly ok: true; readonly answer: Answer } | { readonly ok: false; readonly reason: Unavailable };

class Expired extends Error {
  constructor(readonly reason: "timeout" | "connect_timeout") {
    super(reason);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isProbability(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

function parseAnswer(body: unknown, labels: readonly string[]): Answer | null {
  const answer = isRecord(body) && isRecord(body["answers"]) ? body["answers"][QUESTION_ID] : undefined;
  if (!isRecord(answer) || answer["type"] !== "choice") return null;
  const choice = answer["choice"];
  const probabilities = answer["probabilities"];
  if (typeof choice !== "string" || !labels.includes(choice) || !isRecord(probabilities)) return null;
  if (Object.keys(probabilities).length !== labels.length) return null;
  const values = labels.map((label) => probabilities[label]);
  if (!values.every(isProbability)) return null;
  const p = probabilities[choice] as number;
  const second = Math.max(0, ...labels.filter((label) => label !== choice).map((label) => probabilities[label] as number));
  return { choice, p, lead: p - second };
}

function judge(answer: Answer, settings: DeciderSettings): Choice {
  const reason: Rejection | null =
    answer.choice === NONE
      ? "none"
      : answer.p < settings.accept_p
        ? "below_threshold"
        : answer.lead < settings.margin
          ? "small_margin"
          : null;
  return reason === null ? { available: true, accepted: true, ...answer } : { available: true, accepted: false, reason, ...answer };
}

function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

function expiry(signal: AbortSignal): Unavailable | null {
  return signal.aborted && signal.reason instanceof Expired ? signal.reason.reason : null;
}

export function tcpConnect(url: URL, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const port = url.port !== "" ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
    const socket = createConnection({ host: url.hostname.replace(/^\[|\]$/g, ""), port });
    const onAbort = (): void => {
      socket.destroy();
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    socket.once("connect", () => {
      signal.removeEventListener("abort", onAbort);
      socket.destroy();
      resolve();
    });
    socket.once("error", (error) => {
      signal.removeEventListener("abort", onAbort);
      socket.destroy();
      reject(error);
    });
  });
}

export const REAL_IO: DeciderIO = { fetch: (url, init) => fetch(url, init), connect: tcpConnect, schedule: realSchedule };

export function deciderFrom(settings: DeciderSettings): Decider {
  return { settings, io: REAL_IO };
}

/** Connects within CONNECT_LIMIT_MS (and the call's total budget); null on success. */
async function connectWithin(url: URL, io: DeciderIO, total: AbortSignal): Promise<Unavailable | null> {
  const limit = new AbortController();
  const relay = (): void => limit.abort(total.reason);
  if (total.aborted) relay();
  else total.addEventListener("abort", relay, { once: true });
  const cancel = io.schedule(() => limit.abort(new Expired("connect_timeout")), CONNECT_LIMIT_MS);
  try {
    await Promise.race([io.connect(url, limit.signal), aborted(limit.signal)]);
    return null;
  } catch {
    // A refused or reset connection is the endpoint being down: try the next one.
    return expiry(limit.signal) ?? "unreachable";
  } finally {
    cancel();
    total.removeEventListener("abort", relay);
  }
}

/** The `Host` an endpoint names in its fragment (`#host=127.0.0.1:18089`).
 * Clef bound to loopback answers only requests that name its own address and
 * port, and through a tunnel the local port is not the server's. */
export function hostOf(url: URL): string | null {
  return new URLSearchParams(url.hash.slice(1)).get("host") || null;
}

async function exchange(url: URL, body: string, labels: readonly string[], io: DeciderIO, total: AbortSignal): Promise<Attempt> {
  const host = hostOf(url);
  const headers = { "content-type": "application/json", ...(host === null ? {} : { host }) };
  const init: RequestInit = { method: "POST", headers, body, signal: total };
  const target = new URL(url);
  target.hash = "";
  const send = async (): Promise<Attempt> => {
    const response = await io.fetch(target.href, init);
    if (!response.ok) {
      await response.body?.cancel();
      return { ok: false, reason: "http_status" };
    }
    const parsed = parseAnswer(await response.json(), labels);
    return parsed === null ? { ok: false, reason: "malformed" } : { ok: true, answer: parsed };
  };
  try {
    return await Promise.race([send(), aborted(total)]);
  } catch (error) {
    const reason = expiry(total) ?? (error instanceof SyntaxError ? "malformed" : "unreachable");
    return { ok: false, reason };
  }
}

async function attempt(endpoint: string, body: string, labels: readonly string[], io: DeciderIO, total: AbortSignal): Promise<Attempt> {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return { ok: false, reason: "bad_endpoint" };
  }
  const refused = await connectWithin(url, io, total);
  return refused === null ? exchange(url, body, labels, io, total) : { ok: false, reason: refused };
}

/** Asks which option the utterance means. Endpoints are tried in order,
 * each with a CONNECT_LIMIT_MS connect limit, all within `timeout_ms`. */
export async function choose(utterance: string, options: readonly DeciderOption[], decider: Decider): Promise<Choice> {
  const { settings, io } = decider;
  if (!settings.enabled) return { available: false, reason: "disabled" };
  if (settings.endpoints.length === 0) return { available: false, reason: "no_endpoints" };
  if (options.every((option) => option.id === NONE)) return { available: false, reason: "no_options" };
  const request = requestFor(utterance, options, settings.model);
  const body = JSON.stringify(request);
  if (Buffer.byteLength(body, "utf8") > MAX_REQUEST_BYTES) return { available: false, reason: "too_large" };
  const labels = Object.keys(request.questions[QUESTION_ID].criteria);

  const total = new AbortController();
  const cancel = io.schedule(() => total.abort(new Expired("timeout")), settings.timeout_ms);
  try {
    let reason: Unavailable = "unreachable";
    for (const endpoint of settings.endpoints) {
      const result = await attempt(endpoint, body, labels, io, total.signal);
      if (result.ok) return judge(result.answer, settings);
      reason = result.reason;
      if (total.signal.aborted) break;
    }
    return { available: false, reason };
  } finally {
    cancel();
  }
}

const PROBE_OPTION: DeciderOption = { id: "probe", summary: "Check that the decider answers." };

/** One real request to `endpoint` alone, whatever `enabled` and the
 * endpoint list say; it succeeds when the answer is well formed. */
export function probe(endpoint: string, decider: Decider): Promise<Choice> {
  const settings = { ...decider.settings, enabled: true, endpoints: [endpoint] };
  return choose("probe", [PROBE_OPTION], { settings, io: decider.io });
}

/** Resolves true once `endpoint` accepts a connection, retrying every
 * `everyMs` until `budgetMs` has passed. */
export async function waitForListener(endpoint: string, budget: { readonly budgetMs: number; readonly everyMs: number }, io: DeciderIO): Promise<boolean> {
  const url = new URL(endpoint);
  const total = new AbortController();
  const cancel = io.schedule(() => total.abort(new Expired("timeout")), budget.budgetMs);
  const pause = (): Promise<void> =>
    new Promise((resolve) => {
      const stop = io.schedule(resolve, budget.everyMs);
      total.signal.addEventListener("abort", () => (stop(), resolve()), { once: true });
    });
  try {
    while (!total.signal.aborted) {
      if ((await connectWithin(url, io, total.signal)) === null) return true;
      if (!total.signal.aborted) await pause();
    }
    return false;
  } finally {
    cancel();
  }
}
