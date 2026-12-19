import { ConfigError, decisionFilePath, loadDecisionFile } from "../core/config.ts";
import { HyprError } from "./ipc.ts";

// config/defaults/hypr.json, the measurements of the identity spike, parsed
// once into the fields the compositor client reads as rules.

export const EVENT_KINDS = ["open", "close", "title", "move", "active", "layer_open"] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

/** The named groups each event regex must carry. */
export const EVENT_FIELDS = {
  open: ["address", "workspace_address", "class", "title"],
  close: ["address"],
  title: ["address", "title"],
  move: ["address", "workspace_address", "workspace"],
  active: ["address"],
  layer_open: ["namespace"],
} as const satisfies Record<EventKind, readonly string[]>;

export type EventGrammar = Readonly<Record<EventKind, RegExp>>;

export const RESULT_CHANNELS = ["stdout", "file", "none"] as const;
export type ResultChannel = (typeof RESULT_CHANNELS)[number];

export interface HyprDecision {
  readonly event_grammar: EventGrammar;
  readonly expr_dispatch: boolean;
  readonly result_channel: ResultChannel;
  readonly tag: {
    /** What the compositor appends to a tag added through the dispatcher. */
    readonly dynamic_suffix: string;
    readonly event: RegExp | null;
  };
  readonly key_event: {
    /** Whether a key Tandem sends fires the owner's key event, so the
     * module's tracker must be told to ignore it. */
    readonly fires_for_synthetic: boolean;
  };
}

function invalid(key: string, expected: string): never {
  throw new ConfigError(`invalid hypr decision file: ${key}: expected ${expected}`, { key });
}

function record(value: unknown, key: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid(key, "an object");
  return value as Record<string, unknown>;
}

function regex(value: unknown, key: string): RegExp {
  if (typeof value !== "string") invalid(key, "a regular expression string");
  try {
    return new RegExp(value);
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    return invalid(key, `a valid regular expression (${e.message})`);
  }
}

// With an empty alternative added, a pattern matches the empty string and
// reports every group name it declares.
function groupNames(pattern: RegExp): readonly string[] {
  return Object.keys(new RegExp(`${pattern.source}|`).exec("")?.groups ?? {});
}

function eventRegex(grammar: Record<string, unknown>, kind: EventKind): RegExp {
  const key = `event_grammar.${kind}`;
  const pattern = regex(grammar[kind], key);
  const names = groupNames(pattern);
  for (const field of EVENT_FIELDS[kind]) {
    if (!names.includes(field)) invalid(key, `a named group "${field}"`);
  }
  return pattern;
}

export function parseHyprDecision(value: unknown): HyprDecision {
  const root = record(value, "hypr");
  const grammar = record(root["event_grammar"], "event_grammar");
  const tag = record(root["tag"], "tag");
  const keyEvent = record(root["key_event"], "key_event");
  const channel = RESULT_CHANNELS.find((name) => name === root["result_channel"]);
  if (channel === undefined) invalid("result_channel", RESULT_CHANNELS.join(" | "));
  if (typeof root["expr_dispatch"] !== "boolean") invalid("expr_dispatch", "a boolean");
  if (typeof tag["dynamic_suffix"] !== "string") invalid("tag.dynamic_suffix", "a string");
  if (typeof keyEvent["fires_for_synthetic"] !== "boolean") invalid("key_event.fires_for_synthetic", "a boolean");
  return {
    event_grammar: {
      open: eventRegex(grammar, "open"),
      close: eventRegex(grammar, "close"),
      title: eventRegex(grammar, "title"),
      move: eventRegex(grammar, "move"),
      active: eventRegex(grammar, "active"),
      layer_open: eventRegex(grammar, "layer_open"),
    },
    expr_dispatch: root["expr_dispatch"],
    result_channel: channel,
    tag: {
      dynamic_suffix: tag["dynamic_suffix"],
      event: tag["event"] === null ? null : regex(tag["event"], "tag.event"),
    },
    key_event: { fires_for_synthetic: keyEvent["fires_for_synthetic"] },
  };
}

/** The decision file of this machine. Without one nothing is known about
 * the compositor, so nothing that depends on it is supported. */
export function loadHyprDecision(): HyprDecision {
  const value = loadDecisionFile("hypr");
  if (value === undefined) {
    throw new HyprError("unsupported", `no compositor measurements: ${decisionFilePath("hypr")} is missing`);
  }
  return parseHyprDecision(value);
}
