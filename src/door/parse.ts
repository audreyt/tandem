import { FILLERS, SOFTENERS } from "./verbs.ts";
import type { Form, Heard, Words } from "./verbs.ts";

const SOFT_PUNCTUATION = new Set(",.!?:'\"()-。、「」『』“”‘’…—");

type CharKind = "space" | "han" | "digit" | "word" | "other";

function kindOf(char: string): CharKind {
  if (/\s/u.test(char) || SOFT_PUNCTUATION.has(char)) return "space";
  if (/\p{Script=Han}/u.test(char)) return "han";
  if (/[0-9]/.test(char)) return "digit";
  if (/[\p{L}\p{M}\p{N}]/u.test(char)) return "word";
  return "other";
}

/** The text as it is matched: NFKC, sentence punctuation as spaces, and one
 * space wherever Han text, other words, digits and symbols meet. Every other
 * symbol stays, so `;`, `~` or `$` is a word no form accounts for. */
export function canonical(text: string): string {
  let out = "";
  let last: CharKind = "space";
  for (const char of text.normalize("NFKC")) {
    const kind = kindOf(char);
    if (kind === "space") {
      if (last !== "space") out += " ";
    } else {
      if (last !== "space" && last !== kind) out += " ";
      out += char;
    }
    last = kind;
  }
  return out.trim();
}

const compiled = new Map<string, RegExp>();

// Han words are found anywhere in a run of Han text; any other word only
// between spaces, so "lock" is not heard in "unlock".
function pattern(word: string, flags: "iu" | "giu"): RegExp {
  const key = `${flags} ${word}`;
  let made = compiled.get(key);
  if (made === undefined) {
    const form = canonical(word);
    const body = form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    made = new RegExp(/^\p{Script=Han}+$/u.test(form) ? body : `(?<![^ ])${body}(?![^ ])`, flags);
    compiled.set(key, made);
  }
  return made;
}

function present(text: string, word: string): boolean {
  return pattern(word, "iu").test(text);
}

function take(text: string, word: string): string | null {
  return present(text, word) ? text.replace(pattern(word, "iu"), " ") : null;
}

function strip(text: string, words: Words): string {
  let out = text;
  for (const word of [...words].sort((a, b) => b.length - a.length)) out = out.replace(pattern(word, "giu"), " ");
  return out;
}

// Every way to take one word of each group out of `text`. A word is not
// tried while a longer word of its group that contains it is there: 提醒 in
// 提醒我 would leave 我 behind to be read as something else.
function* takeEach(text: string, groups: readonly Words[]): Generator<string> {
  const [group, ...rest] = groups;
  if (group === undefined) {
    yield text;
    return;
  }
  const heard = group.filter((word) => present(text, word));
  for (const word of heard) {
    if (heard.some((other) => other.length > word.length && other.includes(word))) continue;
    const left = take(text, word);
    if (left !== null) yield* takeEach(left, rest);
  }
}

const NUMERALS = "零〇一二兩三四五六七八九十百";
const NUMBER = `(?:[0-9]+|[${NUMERALS}]+)`;
const QUANTITY = new RegExp(`(?:百分之 ?)?(${NUMBER})(?: ?(?:%|percent(?![^ ])|趴))?`, "giu");
const SOFTENER = new RegExp(`(?<![${NUMERALS}0-9] ?)(?:${[...SOFTENERS].sort((a, b) => b.length - a.length).join("|")})`, "gu");
const DURATION = new RegExp(
  `(?:in )?(${NUMBER}|半) ?(分鐘|分|小時|鐘頭|(?:minutes?|mins?|hours?|hrs?)(?![^ ]))(?: ?(?:之後|以後|後|later|from now))?`,
  "iu",
);
const BEFORE_DURATION: Words = [...FILLERS, "在", "過", "after"];
const MAX_MINUTES = 24 * 60;

const DIGIT: Readonly<Record<string, number>> = { 零: 0, 〇: 0, 一: 1, 二: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
// 一百二十, 一百零五, 三十, 十五. 一百五 is left out: it is said for 150 and written like 105.
const POSITIONAL = /^(?:([一二兩三四五六七八九])百)?(零)?(?:([一二兩三四五六七八九])?(十))?([一二三四五六七八九])?$/u;

function numberOf(text: string): number | null {
  if (/^[0-9]+$/.test(text)) return Number(text);
  if (!/[十百]/u.test(text)) return [...text].reduce((value, char) => value * 10 + (DIGIT[char] ?? 0), 0);
  const match = POSITIONAL.exec(text);
  if (match === null) return null;
  const [, hundreds, zero, tens, ten, ones] = match;
  if (hundreds !== undefined && ones !== undefined && ten === undefined && zero === undefined) return null;
  return (
    (hundreds === undefined ? 0 : (DIGIT[hundreds] ?? 0) * 100) +
    (ten === undefined ? 0 : (tens === undefined ? 1 : (DIGIT[tens] ?? 0)) * 10) +
    (ones === undefined ? 0 : (DIGIT[ones] ?? 0))
  );
}

function silent(text: string, form: Form): boolean {
  return strip(text, [...(form.allow ?? []), ...FILLERS]).trim() === "";
}

// The message is the owner's own words after the duration, as letters and
// digits only; the words before it must all be fillers.
function hearReminder(left: string): Heard | null {
  const match = DURATION.exec(left);
  if (match === null) return null;
  const [whole, amount = "", unit = ""] = match;
  const hours = /^(?:小時|鐘頭|h)/iu.test(unit);
  const count = amount === "半" ? (hours ? 0.5 : null) : numberOf(amount);
  if (count === null) return null;
  const minutes = hours ? count * 60 : count;
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_MINUTES) return null;
  if (strip(left.slice(0, match.index), BEFORE_DURATION).trim() !== "") return null;
  const message = left
    .slice(match.index + whole.length)
    .replace(/ +/g, " ")
    .trim()
    .replace(/^(?:to|that) /i, "");
  if (!/^[\p{L}\p{M}\p{N} ]*$/u.test(message)) return null;
  return message === "" ? { minutes } : { minutes, message };
}

/** What the form hears in what its needed words left over, or null when
 * something is left that it has no place for. */
function hear(form: Form, left: string, themes: readonly string[]): Heard | null {
  const slot = form.slot;
  if (slot?.kind === "reminder") return hearReminder(left);
  if (slot?.kind === "theme") {
    const named = themes.filter((theme) => {
      const rest = take(left, theme.replaceAll("-", " "));
      return rest !== null && silent(rest, form);
    });
    const [theme] = named;
    return theme !== undefined && named.length === 1 ? { theme } : null;
  }
  const softened = left.replace(SOFTENER, " ");
  const quantities = [...softened.matchAll(QUANTITY)];
  const [quantity] = quantities;
  if (quantity === undefined) {
    return slot?.required !== true && silent(softened, form) ? {} : null;
  }
  if (slot === undefined || quantities.length > 1) return null;
  const number = numberOf(quantity[1] ?? "");
  if (number === null || number < slot.min || number > slot.max) return null;
  const rest = softened.slice(0, quantity.index) + " " + softened.slice(quantity.index + quantity[0].length);
  return silent(rest, form) ? { number } : null;
}

export function understand(forms: readonly Form[], said: string, themes: readonly string[]): (readonly string[])[] {
  const found = new Map<string, readonly string[]>();
  for (const form of forms) {
    for (const left of takeEach(said, form.need)) {
      const heard = hear(form, left, themes);
      if (heard === null) continue;
      const args = form.args(heard);
      found.set(JSON.stringify(args), args);
    }
  }
  return [...found.values()];
}

/** The arguments of every form whose needed words are all heard, read with
 * its slot empty: what an utterance no form accounts for may mean. A form
 * whose slot must be filled reads as nothing, so no argument comes from the
 * utterance's own words. */
export function readings(forms: readonly Form[], said: string): (readonly string[])[] {
  const found = new Map<string, readonly string[]>();
  for (const form of forms) {
    if (form.slot !== undefined && (form.slot.kind !== "number" || form.slot.required)) continue;
    if (!form.need.every((group) => group.some((word) => present(said, word)))) continue;
    const args = form.args({});
    found.set(JSON.stringify(args), args);
  }
  return [...found.values()];
}

/** 100 for each needed group with a word in the text, plus that word's length. */
export function scoreOf(forms: readonly Form[], said: string): number {
  return Math.max(
    ...forms.map((form) =>
      form.need.reduce((score, group) => {
        const lengths = group.filter((word) => present(said, word)).map((word) => word.length);
        return lengths.length === 0 ? score : score + 100 + Math.max(...lengths);
      }, 0),
    ),
  );
}
