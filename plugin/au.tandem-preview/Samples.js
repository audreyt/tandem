// Fixture content for the preview: a state file as Tandem writes it and a
// chord table as `tandem install` renders it. Nothing here comes from a
// running Tandem.

var EXPIRES_AT = "2026-01-01T00:00:42.000Z"
// Forty-two seconds before EXPIRES_AT, so the countdown always reads 42.
var NOW_MS = Date.parse("2026-01-01T00:00:00.000Z")

var TEXT = {
  en: {
    caption: "Opened the notes window and typed the meeting title.",
    summary: "Close the window “Release notes – draft”"
  },
  "zh-TW": {
    caption: "已開啟筆記視窗，並輸入會議標題。",
    summary: "關閉視窗「發布說明 – 草稿」"
  }
}

function state(language) {
  var text = TEXT[language] || TEXT.en
  return {
    v: 1,
    phase: "awaiting_approval",
    caption: { text: text.caption, ts: "2026-01-01T00:00:00.000Z", done: true },
    pending_approval: {
      id: "preview-0001",
      summary: text.summary,
      payload_text: "hl.dsp.window.close({ window = \"address:0x55d0c0ffee00\" })\nclass: org.gnome.TextEditor\ntitle: Release notes – draft",
      payload_sha256: "0000000000000000000000000000000000000000000000000000000000000000",
      epoch: 0,
      expires_at: EXPIRES_AT
    },
    last: [],
    seat: { up: false, backend: "" }
  }
}

var GENERATED = {
  binds: {
    approve: { chord: "SUPER + CTRL + Y", mode: "press" },
    deny: { chord: "SUPER + CTRL + ALT + BackSpace", mode: "press" }
  }
}
