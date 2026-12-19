import { readFileSync } from "node:fs";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { sha256Hex } from "../core/audit.ts";
import { EXIT } from "../core/exit.ts";

// What a tool call returns: the command's own JSON on success, or one named
// error. A failed call carries `isError: true` and the same object twice, as
// JSON text and as structured content: { error, code, reason?, message?, detail }.

export type ErrorName =
  | "failure"
  | "invalid_arguments"
  | "timeout"
  | "not_owned"
  | "denied"
  | "stale_target"
  | "stopped"
  | "unsupported"
  | "busy"
  | "unknown_effect";

const TOKEN = /^[a-z][a-z0-9_]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The short reason token a command reports: `reason` (look) or a
 * token-shaped `error` (the window, key, seat and ax commands). */
export function reasonOf(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined;
  const { reason, error } = body;
  if (typeof reason === "string") return reason;
  return typeof error === "string" && TOKEN.test(error) ? error : undefined;
}

/** Exit 4 is a refusal: by approval (`denied`, or `timeout` when nobody
 * answered) and otherwise by ownership or policy, named `not_owned`. */
export function errorName(exit: number, reason: string | undefined): ErrorName {
  switch (exit) {
    case EXIT.USAGE:
      return "invalid_arguments";
    case EXIT.TIMEOUT:
      return "timeout";
    case EXIT.REFUSED:
      if (reason === "timeout" || reason === "approval_timeout") return "timeout";
      return reason === "denied" ? "denied" : "not_owned";
    case EXIT.STALE_TARGET:
      return "stale_target";
    case EXIT.STOPPED:
      return "stopped";
    case EXIT.UNSUPPORTED:
      return "unsupported";
    case EXIT.BUSY:
      return "busy";
    case EXIT.UNKNOWN_EFFECT:
      return "unknown_effect";
    default:
      return "failure";
  }
}

function structured(body: unknown): Record<string, unknown> {
  return isRecord(body) ? body : { result: body };
}

export function okResult(body: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: structured(body) };
}

export interface ErrorFields {
  readonly reason?: string;
  readonly message?: string;
  readonly detail?: unknown;
}

export function errorResult(error: ErrorName, code: number, fields: ErrorFields = {}): CallToolResult {
  const payload = { error, code, ...fields };
  return { isError: true, content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload };
}

export function commandError(exit: number, body: unknown): CallToolResult {
  const reason = reasonOf(body);
  const message = isRecord(body) ? body["message"] ?? body["error"] : undefined;
  return errorResult(errorName(exit, reason), exit, {
    ...(reason === undefined ? {} : { reason }),
    ...(typeof message === "string" ? { message } : {}),
    detail: body,
  });
}

export interface ImageFields {
  readonly path: string;
  readonly hash: string;
}

// Paths into the capture store stay on this side: the client gets the bytes
// and the audited hash, never a location to read the store from.
const STORE_FIELDS: ReadonlySet<string> = new Set(["path", "latest"]);

export function imageResult(body: unknown, fields: ImageFields): CallToolResult {
  const record = structured(body);
  const path = record[fields.path];
  const hash = record[fields.hash];
  if (typeof path !== "string" || typeof hash !== "string") {
    return errorResult("failure", EXIT.FAILURE, { reason: "no_image", message: "the capture reported no image", detail: body });
  }
  const bytes = readFileSync(path);
  if (sha256Hex(bytes) !== hash) {
    return errorResult("failure", EXIT.FAILURE, { reason: "image_changed", message: "the stored image no longer matches its audit hash" });
  }
  const meta = Object.fromEntries(Object.entries(record).filter(([key]) => !STORE_FIELDS.has(key)));
  return {
    content: [
      { type: "image", data: bytes.toString("base64"), mimeType: "image/png" },
      { type: "text", text: JSON.stringify(meta) },
    ],
    structuredContent: meta,
  };
}
