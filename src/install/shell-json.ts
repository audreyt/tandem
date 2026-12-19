// Turning a user plugin on and off in ~/.config/omarchy/shell.json the way
// the shell's own plugin registry does: a bar widget is enabled by its entry
// in bar.layout (in the manifest's default section), and disabled by
// removing that entry and any plugins[] record. No other entry is touched.

const SECTIONS = ["left", "centerBegin", "center", "centerEnd", "tray", "right"] as const;
type Section = (typeof SECTIONS)[number];

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parse(text: string): Json {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) throw new Error("shell.json is not a JSON object");
  return parsed;
}

function render(config: Json, original: string): string {
  return `${JSON.stringify(config, null, 2)}${original.endsWith("\n") ? "\n" : ""}`;
}

function entryId(entry: unknown): string {
  return String(isRecord(entry) ? entry["id"] : entry);
}

function layout(config: Json): Json | undefined {
  const bar = config["bar"];
  return isRecord(bar) && isRecord(bar["layout"]) ? bar["layout"] : undefined;
}

export function isPluginEnabled(text: string, id: string): boolean {
  const config = parse(text);
  const sections = layout(config) ?? {};
  const inBar = SECTIONS.some((section) => {
    const entries = sections[section];
    return Array.isArray(entries) && entries.some((entry) => entryId(entry) === id);
  });
  const plugins = config["plugins"];
  return inBar || (Array.isArray(plugins) && plugins.some((entry) => entryId(entry) === id));
}

/** The section a manifest asks for; "center" and unknown names mean centerEnd, as in the shell. */
export function defaultSection(manifest: unknown): Section {
  const asked = isRecord(manifest) && isRecord(manifest["barWidget"]) ? manifest["barWidget"]["defaultSection"] : undefined;
  return SECTIONS.find((section) => section === asked && section !== "center") ?? "centerEnd";
}

/** The new text, or null when the plugin is already on. */
export function enablePlugin(text: string, id: string, section: Section): string | null {
  if (isPluginEnabled(text, id)) return null;
  const config = parse(text);
  if (!isRecord(config["bar"])) config["bar"] = {};
  const bar = config["bar"] as Json;
  if (!isRecord(bar["layout"])) bar["layout"] = {};
  const sections = bar["layout"] as Json;
  const entries = sections[section];
  sections[section] = [...(Array.isArray(entries) ? entries : []), { id }];
  const disabled = config["disabledPlugins"];
  if (Array.isArray(disabled) && disabled.includes(id)) {
    const rest = disabled.filter((entry) => entry !== id);
    if (rest.length === 0) delete config["disabledPlugins"];
    else config["disabledPlugins"] = rest;
  }
  return render(config, text);
}

/** The new text, or null when the plugin is not on. */
export function disablePlugin(text: string, id: string): string | null {
  if (!isPluginEnabled(text, id)) return null;
  const config = parse(text);
  const sections = layout(config) ?? {};
  for (const section of SECTIONS) {
    const entries = sections[section];
    if (Array.isArray(entries)) sections[section] = entries.filter((entry) => entryId(entry) !== id);
  }
  const plugins = config["plugins"];
  if (Array.isArray(plugins)) config["plugins"] = plugins.filter((entry) => entryId(entry) !== id);
  return render(config, text);
}
