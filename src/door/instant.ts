import type { TandemConfig } from "../core/config.ts";
import { classify } from "../core/policy.ts";
import type { Origin, PolicySnapshot, Target } from "../core/policy.ts";
import type { Catalog } from "./catalog.ts";
import { choose } from "./decider.ts";
import type { Decider, DeciderOption } from "./decider.ts";
import { matchPhrase } from "./phrases.ts";
import type { Phrase } from "./phrases.ts";
import { canonical, readings, scoreOf, understand } from "./parse.ts";
import { OS_INTENTS, WINDOW_VERBS, WINDOW_VERB_INTENTS } from "./verbs.ts";
import type { Form, WindowVerb } from "./verbs.ts";

export { canonical };

// The instant matcher: whether an utterance is a command that can run at
// once. The owner's phrases come first; then the verb tables and the
// catalogue name at most CANDIDATE_LIMIT candidates, and the utterance is
// `exact` only when one of them accounts for every word of it. Anything else
// is handed off. The argv of an exact command is built from the tables; the
// only words of the utterance that reach it are a number, an installed
// theme's name and a reminder's message. When two or more readings remain,
// the optional typed decider may pick one; the pick passes the same gate.

export type InstantLists = TandemConfig["instant"];

export const INSTANT_DEFAULTS: InstantLists = {
  allow_routes: OS_INTENTS.map((intent) => intent.route),
  confirm_routes: ["omarchy system"],
  window_verbs: WINDOW_VERBS,
  confirm_window_verbs: ["close"],
};

/** The lists in force: each configured list, or its default while it is
 * empty (the built-in configuration leaves all four empty). */
export function instantLists(configured: InstantLists): InstantLists {
  const pick = (key: keyof InstantLists): readonly string[] =>
    configured[key].length > 0 ? configured[key] : INSTANT_DEFAULTS[key];
  return {
    allow_routes: pick("allow_routes"),
    confirm_routes: pick("confirm_routes"),
    window_verbs: pick("window_verbs"),
    confirm_window_verbs: pick("confirm_window_verbs"),
  };
}

export type HandoffReason =
  | "no_match"
  | "not_exact"
  | "ambiguous"
  | "too_long"
  | "requires_sudo"
  | "route_missing"
  | "route_not_allowed"
  | "arguments_not_allowed"
  | "verb_not_allowed"
  | "no_target";

export type Decision =
  /** A program to start. `route` is its catalogue route when it is an Omarchy command. */
  | {
      readonly kind: "instant";
      readonly run: "command";
      readonly argv: readonly string[];
      readonly confirm: boolean;
      readonly via: "phrase" | "exact" | "decider";
      readonly route?: string;
      /** The decider's probability for its pick, when `via` is `decider`. */
      readonly probability?: number;
    }
  /** Tandem's own action; `argv` is the verb and its argument, never a program.
   * `target` is the stable id of the pinned window the verb acts on. */
  | {
      readonly kind: "instant";
      readonly run: "window_verb";
      readonly verb: WindowVerb;
      readonly argv: readonly string[];
      readonly confirm: boolean;
      readonly via: "exact" | "decider";
      readonly target?: string;
      readonly probability?: number;
    }
  | { readonly kind: "handoff"; readonly reason: HandoffReason }
  /** The policy denies the action; `reason` is the rule. */
  | { readonly kind: "refused"; readonly reason: string };

export interface DoorContext {
  readonly catalog: Catalog;
  readonly phrases: readonly Phrase[];
  readonly themes: readonly string[];
  readonly policy: PolicySnapshot;
  readonly origin: Origin;
  readonly target: Extract<Target, { readonly kind: "window" | "none" }>;
}

export const CANDIDATE_LIMIT = 8;
// An instant command is a few words; a longer text is a request for an agent.
const MAX_CHARS = 200;


export type Match =
  | { readonly run: "command"; readonly route: string; readonly args: readonly string[] }
  | { readonly run: "window_verb"; readonly verb: WindowVerb; readonly args: readonly string[] };

export interface Candidate {
  /** A catalogue route, or `window:<verb>`. */
  readonly id: string;
  readonly score: number;
  /** Present when the candidate accounts for the whole utterance in one way. */
  readonly match?: Match;
}

function candidate(id: string, forms: readonly Form[], said: string, themes: readonly string[], match: (args: readonly string[]) => Match): Candidate | null {
  const score = scoreOf(forms, said);
  if (score === 0) return null;
  const understood = understand(forms, said, themes);
  const [args] = understood;
  return args !== undefined && understood.length === 1 ? { id, score, match: match(args) } : { id, score };
}

function tableCandidates(said: string, themes: readonly string[]): Candidate[] {
  return [
    ...OS_INTENTS.map((intent) =>
      candidate(intent.route, intent.forms, said, themes, (args) => ({ run: "command", route: intent.route, args })),
    ),
    ...WINDOW_VERB_INTENTS.map((intent) =>
      candidate(`window:${intent.verb}`, intent.forms, said, themes, (args) => ({ run: "window_verb", verb: intent.verb, args })),
    ),
  ].filter((found): found is Candidate => found !== null);
}

/** The candidates for an utterance, at most CANDIDATE_LIMIT: those that
 * account for all of it first, then by keyword score. */
export function rank(text: string, ctx: Pick<DoorContext, "catalog" | "themes">): Candidate[] {
  const said = canonical(text);
  const found = new Map(tableCandidates(said, ctx.themes).map((item) => [item.id, item]));
  const words = said.toLowerCase().split(" ").filter((word) => /^[a-z0-9]{3,}$/.test(word));
  for (const hit of ctx.catalog.search(words, CANDIDATE_LIMIT)) {
    const known = found.get(hit.entry.route);
    found.set(hit.entry.route, known === undefined ? { id: hit.entry.route, score: hit.score } : { ...known, score: known.score + hit.score });
  }
  return [...found.values()]
    .sort((a, b) => Number(b.match !== undefined) - Number(a.match !== undefined) || b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, CANDIDATE_LIMIT);
}

/** The window verb the text is, when it is exactly one and nothing else;
 * `say` reads it to pin the window before anything slow happens. */
export function windowVerbIn(text: string): { readonly verb: WindowVerb; readonly on_window: boolean } | undefined {
  if ([...text].length > MAX_CHARS) return undefined;
  const exact = tableCandidates(canonical(text), []).filter((item) => item.match !== undefined);
  const match = exact[0]?.match;
  if (match?.run !== "window_verb" || exact.length !== 1) return undefined;
  return WINDOW_VERB_INTENTS.find((intent) => intent.verb === match.verb);
}

const NO_TARGET = { kind: "none" } as const;

function handoff(reason: HandoffReason): Decision {
  return { kind: "handoff", reason };
}

// The one gate every program passes, a phrase's as well as an exact match's:
// an Omarchy command runs only when it needs no root, its route is allowed
// and its arguments are ones the route's grammar accepts.
function command(argv: readonly string[], via: "phrase" | "exact" | "decider", ctx: DoorContext, expected?: string): Decision {
  const resolved = ctx.catalog.resolve(argv);
  if (resolved === undefined || (expected !== undefined && resolved.entry.route !== expected)) {
    // A phrase may run a program that is no Omarchy command: it is the owner's own file.
    return via === "phrase" && resolved === undefined ? { kind: "instant", run: "command", argv, confirm: false, via } : handoff("route_missing");
  }
  const route = resolved.entry.route;
  if (resolved.entry.requires_sudo) return handoff("requires_sudo");
  if (!ctx.policy.allow_routes.includes(route)) return handoff("route_not_allowed");
  const intent = OS_INTENTS.find((item) => item.route === route);
  if (intent !== undefined && !intent.accepts(resolved.args)) return handoff("arguments_not_allowed");
  const verdict = classify({ kind: "instant", route }, NO_TARGET, ctx.policy);
  if (verdict.decision === "deny") return { kind: "refused", reason: verdict.rule };
  return { kind: "instant", run: "command", argv, confirm: verdict.decision === "confirm", via, route };
}

function windowVerb(verb: WindowVerb, args: readonly string[], via: "exact" | "decider", ctx: DoorContext): Decision {
  if (!ctx.policy.window_verbs.includes(verb)) return handoff("verb_not_allowed");
  const onWindow = WINDOW_VERB_INTENTS.some((intent) => intent.verb === verb && intent.on_window);
  const target = onWindow ? ctx.target : NO_TARGET;
  if (onWindow && target.kind !== "window") return handoff("no_target");
  const verdict = classify({ kind: "window_verb", verb, origin: ctx.origin }, target, ctx.policy);
  if (verdict.decision === "deny") return { kind: "refused", reason: verdict.rule };
  return {
    kind: "instant",
    run: "window_verb",
    verb,
    argv: [verb, ...args],
    confirm: verdict.decision === "confirm",
    via,
    ...(target.kind === "window" ? { target: target.stable_id } : {}),
  };
}

export function decide(text: string, ctx: DoorContext): Decision {
  const phrase = matchPhrase(ctx.phrases, text);
  if (phrase !== undefined) return command(phrase.run, "phrase", ctx);
  if ([...text].length > MAX_CHARS) return handoff("too_long");

  const candidates = rank(text, ctx);
  const exact = candidates.flatMap((item) => (item.match === undefined ? [] : [item.match]));
  const [match] = exact;
  if (match === undefined) return handoff(candidates.length === 0 ? "no_match" : "not_exact");
  if (exact.length > 1) return handoff("ambiguous");
  return gate(match, "exact", ctx);
}

function gate(match: Match, via: "exact" | "decider", ctx: DoorContext): Decision {
  if (match.run === "window_verb") return windowVerb(match.verb, match.args, via, ctx);
  return command([...match.route.split(" "), ...match.args], via, ctx, match.route);
}

// Only an utterance of words is offered: one with a symbol (`;`, `|`, `$`)
// is never sent to be guessed at.
const WORDS_ONLY = /^[\p{L}\p{M}\p{N} ]*$/u;

interface Offer {
  readonly option: DeciderOption;
  readonly match: Match;
}

function offerOf(match: Match, ctx: DoorContext): Offer {
  if (match.run === "window_verb") {
    const id = [`window:${match.verb}`, ...match.args].join(" ");
    return { option: { id, summary: `Tandem's window action: ${id}.` }, match };
  }
  const argv = [...match.route.split(" "), ...match.args];
  const id = argv.join(" ");
  const known = ctx.catalog.resolve(argv)?.entry.summary ?? "";
  return { option: { id, summary: `${known} Runs: ${id}`.trim() }, match };
}

/** What the decider may choose from: the exact matches when there are
 * several, else every reading of the tables; keyed by option id. */
function offers(text: string, ctx: DoorContext): Map<string, Offer> {
  const said = canonical(text);
  if (!WORDS_ONLY.test(said)) return new Map();
  const exact = rank(text, ctx).flatMap((item) => (item.match === undefined ? [] : [item.match]));
  const matches: Match[] =
    exact.length > 1
      ? exact
      : [
          ...OS_INTENTS.flatMap((intent) => readings(intent.forms, said).map((args): Match => ({ run: "command", route: intent.route, args }))),
          ...WINDOW_VERB_INTENTS.flatMap((intent) => readings(intent.forms, said).map((args): Match => ({ run: "window_verb", verb: intent.verb, args }))),
        ];
  return new Map(matches.map((match) => offerOf(match, ctx)).map((offer) => [offer.option.id, offer]));
}

/** `decide`, and when it hands off because two or more readings remain, the
 * decider's pick among them. The pick only selects: it passes the gate an
 * exact match passes. A decider that is off, unreachable or unsure leaves
 * the hand-off as it was; an exact match never asks it. */
export async function decideWithDecider(text: string, ctx: DoorContext, decider: Decider): Promise<Decision> {
  const decided = decide(text, ctx);
  if (decided.kind !== "handoff" || (decided.reason !== "ambiguous" && decided.reason !== "not_exact")) return decided;
  const offered = offers(text, ctx);
  if (offered.size < 2) return decided;
  const choice = await choose(text, [...offered.values()].map((offer) => offer.option), decider);
  const picked = choice.available && choice.accepted ? offered.get(choice.choice) : undefined;
  if (picked === undefined || !choice.available) return decided;
  const gated = gate(picked.match, "decider", ctx);
  return gated.kind === "instant" ? { ...gated, probability: choice.p } : gated;
}
