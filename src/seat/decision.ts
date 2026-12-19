import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { ConfigError, decisionFilePath, seatConfigPath } from "../core/config.ts";
import type { TandemConfig } from "../core/config.ts";
import { SeatError } from "./error.ts";

// What the seat spike measured, as the fields the lifecycle reads as rules,
// and the check that seat/sway.config is still the file it measured.

const SEAT_BACKENDS = ["wayland", "headless"] as const;
export type SeatBackend = (typeof SEAT_BACKENDS)[number];

export interface SeatDecision {
  readonly backend: SeatBackend;
  readonly needs_render_unfocused: boolean;
  readonly width: number;
  readonly height: number;
  readonly pointer_seat: string;
  readonly keyboard_seat: string;
  readonly helper_keyboard: boolean;
  readonly config_sha256: string;
  readonly host_input_identifiers: readonly string[];
}

type SeatSection = TandemConfig["seat"];

function invalid(key: string, expected: string): never {
  throw new ConfigError(`invalid seat decision: seat.${key}: expected ${expected}`, { key: `seat.${key}` });
}

function flag(seat: SeatSection, key: string): boolean {
  const value = seat[key];
  return typeof value === "boolean" ? value : invalid(key, "a boolean");
}

function name(seat: SeatSection, key: string): string {
  const value = seat[key];
  return typeof value === "string" && value !== "" ? value : invalid(key, "a non-empty string");
}

function pixels(seat: SeatSection, key: string): number {
  const value = seat[key];
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : invalid(key, "a positive integer");
}

function identifiers(seat: SeatSection, key: string): readonly string[] {
  const value = seat[key];
  if (!Array.isArray(value)) return invalid(key, "an array of strings");
  return value.map((item: unknown) => (typeof item === "string" ? item : invalid(key, "an array of strings")));
}

/** The seat section of the resolved configuration as a decision. With no
 * backend there is no measurement, so no seat is supported (exit 7). */
export function parseSeatDecision(seat: SeatSection): SeatDecision {
  if (seat.backend === "") {
    throw new SeatError("seat_unmeasured", `no seat measurements: ${decisionFilePath("seat")} is missing`);
  }
  const backend = SEAT_BACKENDS.find((candidate) => candidate === seat.backend);
  if (backend === undefined) invalid("backend", SEAT_BACKENDS.join(" | "));
  const sha = name(seat, "config_sha256");
  if (!/^[0-9a-f]{64}$/.test(sha)) invalid("config_sha256", "a sha256 in lowercase hex");
  return {
    backend,
    needs_render_unfocused: flag(seat, "needs_render_unfocused"),
    width: pixels(seat, "width"),
    height: pixels(seat, "height"),
    pointer_seat: name(seat, "pointer_seat"),
    keyboard_seat: name(seat, "keyboard_seat"),
    helper_keyboard: flag(seat, "helper_keyboard"),
    config_sha256: sha,
    host_input_identifiers: identifiers(seat, "host_input_identifiers"),
  };
}

/** The path of the seat configuration, once it is proven to be the file the
 * spike measured. Every seat line in it, and the order of its seat
 * declarations, is a measured result: a file that differs is refused, and
 * changing it means measuring again. */
export function verifiedSeatConfig(decision: SeatDecision): string {
  const path = seatConfigPath();
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (e) {
    if (!(e instanceof Error)) throw e;
    throw new SeatError("seat_config_unreadable", `cannot read the seat configuration ${path}: ${e.message}`);
  }
  const sha = createHash("sha256").update(bytes).digest("hex");
  if (sha !== decision.config_sha256) {
    throw new SeatError(
      "seat_config_changed",
      `${path} is not the measured seat configuration (sha256 ${sha}, measured ${decision.config_sha256})`,
    );
  }
  return path;
}
