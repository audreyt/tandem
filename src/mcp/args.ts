// Tool arguments: each tool publishes a JSON Schema subset, and the arguments
// a client sends are parsed against it once, at the protocol boundary. Inside
// a tool the values are read through ToolArgs and are already the right type.

export type Prop =
  | { readonly type: "string"; readonly description: string; readonly enum?: readonly string[] }
  | { readonly type: "integer"; readonly description: string; readonly minimum?: number }
  | { readonly type: "number"; readonly description: string; readonly exclusiveMinimum?: number }
  | { readonly type: "boolean"; readonly description: string }
  | { readonly type: "array"; readonly description: string; readonly items: { readonly type: "string" }; readonly minItems: number };

export interface InputSchema {
  readonly type: "object";
  readonly properties: Readonly<Record<string, Prop>>;
  readonly required: readonly string[];
  readonly additionalProperties: false;
}

export const prop = {
  string: (description: string, choices?: readonly string[]): Prop =>
    choices === undefined ? { type: "string", description } : { type: "string", description, enum: choices },
  integer: (description: string, minimum?: number): Prop =>
    minimum === undefined ? { type: "integer", description } : { type: "integer", description, minimum },
  positive: (description: string): Prop => ({ type: "number", description, exclusiveMinimum: 0 }),
  boolean: (description: string): Prop => ({ type: "boolean", description }),
  strings: (description: string): Prop => ({ type: "array", description, items: { type: "string" }, minItems: 1 }),
};

export function schema(properties: Readonly<Record<string, Prop>> = {}, required: readonly string[] = []): InputSchema {
  return { type: "object", properties, required, additionalProperties: false };
}

export class ArgsError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function problem(name: string, spec: Prop, value: unknown): string | null {
  switch (spec.type) {
    case "string":
      if (typeof value !== "string") return `${name} must be a string`;
      return spec.enum === undefined || spec.enum.includes(value) ? null : `${name} must be one of ${spec.enum.join(", ")}`;
    case "integer":
      if (typeof value !== "number" || !Number.isSafeInteger(value)) return `${name} must be an integer`;
      return spec.minimum === undefined || value >= spec.minimum ? null : `${name} must be at least ${spec.minimum}`;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) return `${name} must be a number`;
      return spec.exclusiveMinimum === undefined || value > spec.exclusiveMinimum ? null : `${name} must be above ${spec.exclusiveMinimum}`;
    case "boolean":
      return typeof value === "boolean" ? null : `${name} must be a boolean`;
    case "array":
      if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) return `${name} must be an array of strings`;
      return value.length >= spec.minItems ? null : `${name} needs at least ${spec.minItems} item(s)`;
    default: {
      const unhandled: never = spec;
      throw new Error(`unhandled schema type ${JSON.stringify(unhandled)}`);
    }
  }
}

/** Reads the values of a parsed argument object. A getter for a required
 * value throws only when a tool asks for a name its schema does not require. */
export class ToolArgs {
  constructor(private readonly values: ReadonlyMap<string, unknown>) {}

  optString(name: string): string | undefined {
    const value = this.values.get(name);
    return typeof value === "string" ? value : undefined;
  }

  string(name: string): string {
    return this.present(name, this.optString(name));
  }

  optNumber(name: string): number | undefined {
    const value = this.values.get(name);
    return typeof value === "number" ? value : undefined;
  }

  number(name: string): number {
    return this.present(name, this.optNumber(name));
  }

  optBoolean(name: string): boolean | undefined {
    const value = this.values.get(name);
    return typeof value === "boolean" ? value : undefined;
  }

  boolean(name: string): boolean {
    return this.optBoolean(name) === true;
  }

  strings(name: string): readonly string[] {
    const value = this.values.get(name);
    return this.present(name, Array.isArray(value) ? value.map(String) : undefined);
  }

  private present<T>(name: string, value: T | undefined): T {
    if (value === undefined) throw new Error(`tool asked for ${name}, which its schema does not require`);
    return value;
  }
}

export function parseArgs(input: InputSchema, raw: unknown): ToolArgs {
  const given = raw ?? {};
  if (!isRecord(given)) throw new ArgsError("arguments must be an object");
  const values = new Map<string, unknown>();
  for (const [name, value] of Object.entries(given)) {
    const spec = input.properties[name];
    if (spec === undefined) throw new ArgsError(`unknown argument: ${name}`);
    const wrong = problem(name, spec, value);
    if (wrong !== null) throw new ArgsError(wrong);
    values.set(name, value);
  }
  const missing = input.required.find((name) => !values.has(name));
  if (missing !== undefined) throw new ArgsError(`${missing} is required`);
  return new ToolArgs(values);
}

export function option(flag: string, value: string | number | undefined): string[] {
  return value === undefined ? [] : [flag, String(value)];
}

export function toggle(flag: string, on: boolean): string[] {
  return on ? [flag] : [];
}
