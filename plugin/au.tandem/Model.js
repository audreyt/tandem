// Pure helpers for au.tandem: what the pill, the popup, the caption and the
// approval card show for a given state file, latch line and chord table.
// No `export` and no QML pragma, so QML imports this file as it is and the
// unit tests load the same file as a CommonJS module.
//
// Everything read from disk is untrusted. Strings are capped before they are
// displayed, with one exception: an approval payload is shown in full or the
// approval is not shown at all.

var PHASES = ["idle", "listening", "transcribing", "routing", "busy", "awaiting_approval"]
var ACTIONS = ["talk", "stop", "resume", "approve", "deny", "give", "take"]
var PAYLOAD_MAX = 400
var LAST_MAX = 5
var CAPS = { caption: 240, summary: 160, time: 32, tool: 48, outcome: 32, backend: 32, chord: 48 }

// Nerd Font Material Design glyphs, and the palette role each phase takes.
var PHASE_VIEW = {
  idle: { glyph: "\u{F167A}", role: "foreground" },
  listening: { glyph: "\u{F036C}", role: "accent" },
  transcribing: { glyph: "\u{F147D}", role: "accent" },
  routing: { glyph: "\u{F062C}", role: "accent" },
  busy: { glyph: "\u{F0493}", role: "accent" },
  awaiting_approval: { glyph: "\u{F0BC5}", role: "warning" },
  stopped: { glyph: "\u{F0667}", role: "urgent" },
  unknown: { glyph: "\u{F0625}", role: "muted" }
}

var LATCH_LINE = /^(0|[1-9]\d*) ([01])\n?$/

function codePoints(value) {
  var text = String(value)
  var out = []
  for (var i = 0; i < text.length; ) {
    var code = text.codePointAt(i)
    var size = code > 0xffff ? 2 : 1
    out.push(text.substr(i, size))
    i += size
  }
  return out
}

/** A display string of at most `max` code points; anything but a string is
 * empty. Control characters other than a line break become spaces. */
function cap(value, max) {
  if (typeof value !== "string") return ""
  var points = codePoints(value.replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, " "))
  if (points.length <= max) return points.join("")
  return points.slice(0, max - 1).join("") + "\u2026"
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Text or an already decoded value to a record, or null when it is neither. */
function decode(input) {
  if (isRecord(input)) return input
  if (typeof input !== "string") return null
  try {
    var parsed = JSON.parse(input)
    return isRecord(parsed) ? parsed : null
  } catch (e) {
    return null
  }
}

/** The latch as written in <runtime>/ctl. A missing file (null) is "never
 * stopped"; a line that is not `<epoch> <0|1>` reads as stopped. */
function parseLatch(text) {
  if (text === null || text === undefined) return { epoch: 0, stopped: false, readable: true }
  var match = LATCH_LINE.exec(String(text))
  var epoch = match ? Number(match[1]) : NaN
  if (!match || epoch >= Number.MAX_SAFE_INTEGER) return { epoch: 0, stopped: true, readable: false }
  return { epoch: epoch, stopped: match[2] === "1", readable: true }
}

function approvalFrom(raw) {
  if (!isRecord(raw)) return null
  if (typeof raw.id !== "string" || raw.id === "") return null
  if (typeof raw.payload_text !== "string" || typeof raw.payload_sha256 !== "string") return null
  if (typeof raw.epoch !== "number" || !Number.isSafeInteger(raw.epoch)) return null
  if (codePoints(raw.payload_text).length > PAYLOAD_MAX) return null
  return {
    id: raw.id,
    payload_sha256: raw.payload_sha256,
    epoch: raw.epoch,
    summary: cap(raw.summary, CAPS.summary),
    payload: raw.payload_text,
    expiresMs: typeof raw.expires_at === "string" ? Date.parse(raw.expires_at) : NaN
  }
}

function clock(value) {
  var ms = typeof value === "string" ? Date.parse(value) : NaN
  if (!isFinite(ms)) return cap(value, CAPS.time)
  var date = new Date(ms)
  function two(n) { return (n < 10 ? "0" : "") + n }
  return two(date.getHours()) + ":" + two(date.getMinutes()) + ":" + two(date.getSeconds())
}

function lastFrom(raw) {
  if (!Array.isArray(raw)) return []
  var out = []
  var recent = raw.slice(-LAST_MAX)
  for (var i = recent.length - 1; i >= 0; i--) {
    if (!isRecord(recent[i])) continue
    out.push({
      time: clock(recent[i].t),
      tool: cap(recent[i].tool, CAPS.tool),
      outcome: cap(recent[i].outcome, CAPS.outcome)
    })
  }
  return out
}

/**
 * Everything the surfaces show.
 *
 * `stateInput` is the state file's text, an already decoded object, or null
 * for a missing file (which is the idle default). `latch` is a parseLatch()
 * result, or null when no latch is consulted. `phaseOverride` names a phase
 * to show regardless of both; empty means derive it.
 */
function view(stateInput, latch, phaseOverride) {
  var missing = stateInput === null || stateInput === undefined
  var state = missing ? {} : decode(stateInput)
  var valid = state !== null
  if (!valid) state = {}

  var approval = approvalFrom(state.pending_approval)
  // A request made under another epoch, or before a stop, can no longer be
  // answered, so it is not displayed and cannot be approved.
  if (approval && latch && (latch.stopped || latch.epoch !== approval.epoch)) approval = null

  var phase
  if (phaseOverride) phase = phaseOverride === "stopped" || PHASES.indexOf(phaseOverride) >= 0 ? phaseOverride : "unknown"
  else if (latch && latch.stopped) phase = "stopped"
  else if (missing) phase = "idle"
  else phase = valid && PHASES.indexOf(state.phase) >= 0 ? state.phase : "unknown"

  var caption = isRecord(state.caption) ? state.caption : {}
  var captionText = cap(caption.text, CAPS.caption)
  var seat = isRecord(state.seat) ? state.seat : {}
  return {
    valid: valid,
    phase: phase,
    glyph: PHASE_VIEW[phase].glyph,
    role: PHASE_VIEW[phase].role,
    labelKey: "phase." + phase,
    caption: {
      text: captionText,
      done: caption.done === true,
      key: cap(caption.ts, CAPS.time) + "\n" + captionText
    },
    approval: approval,
    last: lastFrom(state.last),
    seat: { up: seat.up === true, backend: cap(seat.backend, CAPS.backend) }
  }
}

/** The decision file's content for the approval being displayed, copied
 * from that request, or null when nothing is displayed. */
function decisionFor(approval, decision) {
  if (!approval || (decision !== "approve" && decision !== "deny")) return null
  return { id: approval.id, decision: decision, payload_sha256: approval.payload_sha256, epoch: approval.epoch }
}

/** Whole seconds until `expiresMs`, never below zero; -1 when unknown. */
function secondsLeft(expiresMs, nowMs) {
  if (!isFinite(expiresMs) || !isFinite(nowMs)) return -1
  return Math.max(0, Math.ceil((expiresMs - nowMs) / 1000))
}

/** Chord hints from generated.json, in a fixed order; actions without a
 * chord are left out. A bind is `{chord}` or the chord itself. */
function hints(input) {
  var generated = decode(input)
  var binds = generated && isRecord(generated.binds) ? generated.binds : {}
  var out = []
  for (var i = 0; i < ACTIONS.length; i++) {
    var bind = binds[ACTIONS[i]]
    var chord = cap(isRecord(bind) ? bind.chord : bind, CAPS.chord)
    if (chord !== "") out.push({ action: ACTIONS[i], chord: chord })
  }
  return out
}

function chordFor(list, action) {
  for (var i = 0; i < (list || []).length; i++) {
    if (list[i].action === action) return list[i].chord
  }
  return ""
}

/** Catalog texts merged in order, later ones winning; only string entries
 * are kept and a text that is not a JSON object contributes nothing. */
function mergeCatalogs(texts) {
  var merged = {}
  for (var i = 0; i < texts.length; i++) {
    var catalog = decode(texts[i]) || {}
    for (var key in catalog) {
      if (typeof catalog[key] === "string" && catalog[key] !== "") merged[key] = catalog[key]
    }
  }
  return merged
}

if (typeof module !== "undefined") {
  module.exports = {
    PHASES: PHASES,
    ACTIONS: ACTIONS,
    PAYLOAD_MAX: PAYLOAD_MAX,
    CAPS: CAPS,
    PHASE_VIEW: PHASE_VIEW,
    cap: cap,
    parseLatch: parseLatch,
    view: view,
    decisionFor: decisionFor,
    secondsLeft: secondsLeft,
    hints: hints,
    chordFor: chordFor,
    mergeCatalogs: mergeCatalogs
  }
}
