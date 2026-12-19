// What the front door understands without asking anyone, in Traditional
// Chinese and in English: OS_INTENTS, each one catalogue route with the
// arguments it may be run with, and WINDOW_VERB_INTENTS, Tandem's own actions
// on the pinned window. A form is understood only when every word of the
// utterance is one of its words, its slot or a filler, so nothing is guessed.
//
// A route that only toggles is given no word for "on" or "off": which of the
// two a toggle does depends on a state the utterance does not carry.

export type Words = readonly string[];

export type Slot =
  | { readonly kind: "number"; readonly required: boolean; readonly min: number; readonly max: number }
  | { readonly kind: "theme" }
  | { readonly kind: "reminder" };

export interface Heard {
  readonly number?: number;
  readonly theme?: string;
  readonly minutes?: number;
  readonly message?: string;
}

export interface Form {
  /** One word of every group must be heard. */
  readonly need: readonly Words[];
  /** Words that may be heard as well and change nothing. */
  readonly allow?: Words;
  readonly slot?: Slot;
  readonly args: (heard: Heard) => readonly string[];
}

export interface OsIntent {
  readonly route: string;
  readonly forms: readonly Form[];
  /** The argument grammar: whether the route may run with exactly these arguments. */
  readonly accepts: (args: readonly string[]) => boolean;
}

export const WINDOW_VERBS = ["workspace", "fullscreen", "float", "close"] as const;
export type WindowVerb = (typeof WINDOW_VERBS)[number];

export interface WindowVerbIntent {
  readonly verb: WindowVerb;
  /** Whether the verb acts on the pinned window; `workspace` acts on none. */
  readonly on_window: boolean;
  readonly forms: readonly Form[];
}

export const FILLERS: Words = [
  "請幫我", "麻煩幫我", "幫我", "幫忙", "麻煩", "請", "把", "將", "讓", "我要", "我想要", "我想", "給我",
  "點", "再", "吧", "啊", "喔", "了", "的", "嗎", "好嗎", "可以", "可不可以", "能不能",
  "please", "can you", "could you", "would you", "i want to", "the", "a", "an", "bit", "little", "my", "me", "it",
  "turn", "set", "make", "put", "just", "some",
];

/** "A little": fillers that begin with the numeral 一 and are no number. */
export const SOFTENERS: Words = ["一點點", "一點", "一些", "一下"];

const RAISE: Words = ["調大", "調高", "提高", "增加", "加大", "開大", "轉大", "大", "高", "up", "raise", "increase", "higher"];
const LOWER: Words = ["調小", "調低", "降低", "減少", "減小", "關小", "轉小", "小", "低", "down", "lower", "decrease", "reduce"];
const OFF: Words = ["關閉", "關掉", "關", "off"];
const TOGGLE: Words = ["切換", "toggle"];
const CANCEL: Words = ["取消", "離開", "退出", "結束", "關閉", "exit", "leave", "cancel", "stop"];
// "To" marks an absolute value; a form that raises or lowers does not allow it.
const SET_TO: Words = ["調整到", "調整為", "設定為", "設定成", "調到", "調成", "設為", "設成", "到", "為", "成", "to", "at"];
const SCREEN: Words = ["螢幕", "畫面", "電腦", "screen", "computer"];
const MACHINE: Words = ["電腦", "系統", "computer", "system"];
const THIS_WINDOW: Words = ["這個視窗", "視窗", "this window", "window"];

const VOLUME: Words = ["音量", "聲音", "volume", "sound"];
const LOUDER: Words = ["大聲", "louder"];
const QUIETER: Words = ["小聲", "quieter", "softer"];
const MUTE: Words = ["靜音", "mute"];
const MICROPHONE: Words = ["麥克風", "microphone", "mic"];
const BRIGHTNESS: Words = ["螢幕亮度", "亮度", "screen brightness", "brightness"];
const BRIGHTER: Words = ["調亮", "亮", "brighter"];
const DIMMER: Words = ["調暗", "暗", "dimmer", "dim"];
const KEYBOARD_LIGHT: Words = ["鍵盤背光", "鍵盤燈", "鍵盤亮度", "keyboard backlight", "keyboard brightness", "keyboard light"];

const PERCENT = "(?:100|[1-9]\\d?)";
// The step of Omarchy's own brightness keys, which its command evens out.
const BRIGHTNESS_STEP = 5;
const SYSTEM_ACTIONS: Words = ["suspend", "logout", "reboot", "shutdown"];

const none = (args: readonly string[]): boolean => args.length === 0;
const one =
  (pattern: RegExp) =>
  (args: readonly string[]): boolean =>
    args.length === 1 && pattern.test(args[0] ?? "");
const step: Slot = { kind: "number", required: false, min: 1, max: 100 };
const fixed =
  (...args: string[]) =>
  (): readonly string[] =>
    args;

export const OS_INTENTS: readonly OsIntent[] = [
  {
    // The route has no absolute form: "音量 30" names no direction and is not understood.
    route: "omarchy audio output volume",
    accepts: one(new RegExp(`^(?:raise|lower|mute-toggle|[+-]${PERCENT})$`)),
    forms: [
      { need: [VOLUME, RAISE], slot: step, args: ({ number }) => [number === undefined ? "raise" : `+${number}`] },
      { need: [LOUDER], allow: VOLUME, slot: step, args: ({ number }) => [number === undefined ? "raise" : `+${number}`] },
      { need: [VOLUME, LOWER], slot: step, args: ({ number }) => [number === undefined ? "lower" : `-${number}`] },
      { need: [QUIETER], allow: VOLUME, slot: step, args: ({ number }) => [number === undefined ? "lower" : `-${number}`] },
      { need: [MUTE], allow: [...VOLUME, ...TOGGLE], args: fixed("mute-toggle") },
    ],
  },
  {
    route: "omarchy audio input mute",
    accepts: none,
    forms: [{ need: [MICROPHONE, MUTE], allow: TOGGLE, args: fixed() }],
  },
  {
    route: "omarchy brightness display",
    accepts: one(new RegExp(`^(?:\\+${PERCENT}%|${PERCENT}%-|${PERCENT}%)$`)),
    forms: [
      { need: [BRIGHTNESS, RAISE], allow: SCREEN, slot: step, args: ({ number }) => [`+${number ?? BRIGHTNESS_STEP}%`] },
      { need: [BRIGHTER], allow: [...BRIGHTNESS, ...SCREEN], slot: step, args: ({ number }) => [`+${number ?? BRIGHTNESS_STEP}%`] },
      { need: [BRIGHTNESS, LOWER], allow: SCREEN, slot: step, args: ({ number }) => [`${number ?? BRIGHTNESS_STEP}%-`] },
      { need: [DIMMER], allow: [...BRIGHTNESS, ...SCREEN], slot: step, args: ({ number }) => [`${number ?? BRIGHTNESS_STEP}%-`] },
      { need: [BRIGHTNESS], allow: [...SET_TO, ...SCREEN], slot: { ...step, required: true }, args: ({ number }) => [`${number}%`] },
    ],
  },
  {
    route: "omarchy brightness keyboard",
    accepts: one(/^(?:up|down|cycle|off|restore)$/),
    forms: [
      { need: [KEYBOARD_LIGHT, [...RAISE, ...BRIGHTER]], args: fixed("up") },
      { need: [KEYBOARD_LIGHT, [...LOWER, ...DIMMER]], args: fixed("down") },
      { need: [KEYBOARD_LIGHT, OFF], args: fixed("off") },
    ],
  },
  {
    route: "omarchy toggle nightlight",
    accepts: none,
    forms: [{ need: [["夜間模式", "夜燈", "夜光", "night light", "nightlight", "night mode"]], allow: TOGGLE, args: fixed() }],
  },
  {
    route: "omarchy toggle notification silencing",
    accepts: none,
    forms: [{ need: [["勿擾模式", "請勿打擾", "勿擾", "do not disturb", "dnd"]], allow: [...TOGGLE, "mode"], args: fixed() }],
  },
  {
    route: "omarchy theme set",
    accepts: one(/^[^./-][^/]*$/),
    forms: [
      {
        need: [["佈景主題", "主題", "theme"]],
        allow: ["切換成", "切換到", "切換", "換成", "換", "改成", "改", "設為", "設成", "套用", "用", "到", "成", "為", "change", "switch", "use", "apply", "to"],
        slot: { kind: "theme" },
        args: ({ theme }) => [theme ?? ""],
      },
    ],
  },
  {
    route: "omarchy notification time",
    accepts: none,
    forms: [
      {
        need: [["現在幾點", "幾點了", "幾點", "現在時間", "時間", "今天幾號", "日期", "what time is it", "time", "date"]],
        allow: ["現在", "今天", "顯示", "show", "current", "what", "is"],
        args: fixed(),
      },
    ],
  },
  {
    route: "omarchy notification battery",
    accepts: none,
    forms: [
      {
        need: [["電池電量", "電量", "電池", "還有多少電", "剩多少電", "battery level", "battery status", "battery"]],
        allow: ["顯示", "查看", "還剩多少", "剩多少", "show", "check"],
        args: fixed(),
      },
    ],
  },
  {
    route: "omarchy reminder",
    accepts: (args) => (args.length === 1 || args.length === 2) && /^[1-9]\d{0,3}$/.test(args[0] ?? ""),
    forms: [
      {
        need: [["提醒我", "提醒", "remind me", "remind", "reminder"]],
        slot: { kind: "reminder" },
        args: ({ minutes, message }) => (message === undefined ? [String(minutes)] : [String(minutes), message]),
      },
    ],
  },
  {
    route: "omarchy system lock",
    accepts: none,
    forms: [{ need: [["鎖定", "上鎖", "鎖住", "鎖", "lock"]], allow: SCREEN, args: fixed() }],
  },
  {
    // Exactly these four. 休眠 is hibernate and "firmware" is the BIOS: neither
    // is a word here, so neither argument can be produced.
    route: "omarchy system",
    accepts: (args) => args.length === 1 && SYSTEM_ACTIONS.includes(args[0] ?? ""),
    forms: [
      { need: [["睡眠", "待機", "suspend", "sleep"]], allow: MACHINE, args: fixed("suspend") },
      { need: [["登出", "log out", "logout", "sign out"]], allow: MACHINE, args: fixed("logout") },
      { need: [["重新開機", "重開機", "重新啟動", "重啟", "reboot", "restart"]], allow: MACHINE, args: fixed("reboot") },
      { need: [["關機", "shut down", "shutdown", "power off", "poweroff"]], allow: MACHINE, args: fixed("shutdown") },
    ],
  },
];

const FULLSCREEN: Words = ["全螢幕", "全屏", "全畫面", "fullscreen", "full screen"];
const FLOAT: Words = ["浮動", "floating", "float"];

export const WINDOW_VERB_INTENTS: readonly WindowVerbIntent[] = [
  {
    // Omarchy gives every monitor the workspaces 1 to 10.
    verb: "workspace",
    on_window: false,
    forms: [
      {
        need: [["工作區", "桌面", "workspace", "desktop"]],
        allow: ["切換到", "切換", "切到", "切", "換到", "去", "到", "第", "號", "個", "switch", "go", "to", "number"],
        slot: { kind: "number", required: true, min: 1, max: 10 },
        args: ({ number }) => [String(number)],
      },
    ],
  },
  {
    verb: "fullscreen",
    on_window: true,
    forms: [
      { need: [FULLSCREEN], allow: [...THIS_WINDOW, "進入", "enter", "go"], args: fixed("on") },
      { need: [FULLSCREEN, CANCEL], allow: THIS_WINDOW, args: fixed("off") },
      { need: [FULLSCREEN, TOGGLE], allow: THIS_WINDOW, args: fixed("toggle") },
    ],
  },
  {
    verb: "float",
    on_window: true,
    forms: [
      { need: [FLOAT], allow: THIS_WINDOW, args: fixed("on") },
      { need: [FLOAT, CANCEL], allow: THIS_WINDOW, args: fixed("off") },
      { need: [["平鋪", "tile", "tiled", "tiling"]], allow: THIS_WINDOW, args: fixed("off") },
      { need: [FLOAT, TOGGLE], allow: THIS_WINDOW, args: fixed("toggle") },
    ],
  },
  {
    // The window is named in words: a bare "close", or "all windows", is not this verb.
    verb: "close",
    on_window: true,
    forms: [{ need: [["關閉", "關掉", "關", "close"], THIS_WINDOW], args: fixed() }],
  },
];
