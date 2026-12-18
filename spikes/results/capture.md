# Capture spike: per-window capture freshness and screen-share rules

Measured on: hyprland=0.57.2, omarchy=4.6.0.r8994.gbffab22-1, sway=1.12, rex=1.0.1, grim=1.5.0-2, date=2026-12-18

- Live run: decision written to config/defaults/capture.json.
- gtk4 fixtures opened unfocused by `test/fixtures/launch.sh`. Nothing was focused, no workspace was switched, and no output or region was captured.
- A capture is `grim -T <stableId> -t ppm -` read from a pipe: the pixels are hashed in memory and no image file is written.
- Each fixture is left alone for 800 ms before its first capture, the longest animation this compositor is configured to run. During a window's open animation the compositor fails the frame and grim ends on SIGSEGV instead of reporting it; that was seen while this spike was written and the run does not provoke it.
- A trial: the baseline is the frame two consecutive captures agree on (the first capture of a hidden window can prompt one waiting repaint); then SIGUSR1 turns the fixture's background to #7a1f1f and captures follow back to back until the hash differs or 2000 ms pass. The delay runs from the signal to the end of the first capture that differs. One fixture per trial, 30 trials per row.
- One capture took a median of 15 ms (362 captures, slowest 28 ms).

## Freshness of a window that is not on screen

- The ordinary workspace is 91: unused before the run, never switched to, and checked before every trial not to be on any monitor.
- Stacked: a second fixture opened after the target, on the same workspace with the same position and size. Stacking order cannot be read back without showing the workspace; a newer floating window lies above an older one.

| Where the fixture is | Rule | Fresh trials | Fastest | Median | p95, stale counted at the bound | Slowest | Changed frames showing #7a1f1f | Captures per trial, median |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| hidden `special:tandem-spike` | none | 30/30 | 12 ms | 17 ms | 18 ms | 30 ms | 30 | 1 |
| ordinary workspace that is not shown | none | 30/30 | 15 ms | 17 ms | 18 ms | 19 ms | 30 | 1 |
| the same, under a second fixture | none | 30/30 | 13 ms | 17 ms | 19 ms | 19 ms | 30 | 1 |

## `render_unfocused` rule

- Not added: every placement was fresh without it.

## `no_screen_share` rule

- Added through a dispatched `hl.window_rule({ name, match = { title = "^tandem-fixture-nss$" }, no_screen_share = true, tag })`: exit 0, stdout "ok", stderr ""; config errors afterwards: none. A rule pattern has to match the whole title.
- `grim -T` on the hidden fixture titled `tandem-fixture-nss` with the rule: blank (99.7% of the frame is #000000); rule tag on the fixture: yes.
- The same title after the rule was disabled: content (the frame an unruled fixture gives); rule tag on the fixture: no.
- `no_screen_share_blocks_toplevel_capture`: true.

## Cleanup

- Every temporary rule disabled with `set_enabled(false)`: exit 0, stdout "ok", stderr "". A fixture opened afterwards with a matching title carries no rule tag: confirmed.
- Config errors after the run: none. Fixture windows left: 0. Fixture processes left: 0. Workspace 91 gone: yes.

## Decision

- `hidden_fresh`: true. `needs_render_unfocused`: false. `freshness_ms_p95`: 18.
- `tandem look` supports a window that is not on screen only when `hidden_fresh` is true, with the rule applied when `needs_render_unfocused`; otherwise `look` on such a window exits 7 with `hidden_capture_unsupported`.
- `hidden_fresh` is true only when every trial of every placement showed the change within the bound, without the rule or with it.
- `settle_ms_after_open`: 800. A window is not captured sooner than this after it opens, because a capture during the open animation ends grim on SIGSEGV; every capture counted above came after that wait.
- BLOCKED when no capture of a fixture window succeeded at all. DEGRADED when `hidden_fresh` is false, or when a measurement above could not be made or cleaned up.

## Guard

- The live phase ran once through `test/live/guard.sh run -- ...`: GUARD PASS.

VERDICT: PASS
