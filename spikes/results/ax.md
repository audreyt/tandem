# Accessibility spike: AT-SPI inside the seat

Measured on: hyprland=0.57.2, omarchy=4.6.0.r8994.gbffab22-1, sway=1.12, rex=1.0.1, date=2026-12-19

Live run: decision in config/defaults/ax.json.
Fixtures: `test/fixtures/launch.sh <kind> --id ID --seat <display> --a11y`; chromium also gets ACCESSIBILITY_ENABLED=1, without which it never joins the accessibility bus (its --force-renderer-accessibility alone leaves it absent).
Seat: `bin/tandem seat up --workspace special:tandem-spike` (started for this run), wayland backend, display wayland-2, 1280x800.
Seat after the run: down (`bin/tandem seat status --json` reports up: false).

## Decision rule

- `tandem ax` is always present.
- An application that is not on the accessibility bus, or whose tree has 1 node or fewer (walked to depth 20), answers `no_tree`.
- `tandem seat click --ax` is allowed only for toolkits with `extents_ok`.
- A check is true only at 30 of 30 trials; the first failing trial ends that check.
- Verdict: PASS when every toolkit has a tree and passes all three checks, DEGRADED otherwise, BLOCKED when the seat did not start.
- The value of a password-role node is never read: helpers/atspi_probe.py reads only its role.

## Results

| Toolkit | --a11y | Nodes | Action (do_action 0) | Text (set_text_contents) | Extents click | Note |
| --- | --- | --- | --- | --- | --- | --- |
| gtk4 | true | 7 | 30/30 | 30/30 | 30/30 |  |
| qt | true | 6 | 30/30 | 30/30 | 30/30 |  |
| chromium | true | 187 | 30/30 | 0/30 (trial 1: atspi_probe set-text failed (no_target: no editable entry was found in the tree)) | 0/30 (trial 1: the page counted no click within 2000 ms) |  |

Confirmation: gtk4 and qt by their log (`toggle` and `text` lines); chromium by its title's click counter and its on/off label read from the tree, and its entry read back once through AT-SPI.

## Per toolkit

### gtk4

- First extents click: window-relative 24,70 1232x34, screen 0,0 1232x34; container rect 0,0 1280x800, window_rect 0,0 1280x800; aimed at 640,87.
- The fixture's own button allocation: 24,70 1232x34.
`atspi_probe.py find`:

```json
{
  "ok": true,
  "pid": 2461280,
  "found": true,
  "node_count": 7,
  "no_tree": false,
  "truncated": false,
  "password_nodes": 0,
  "roles": {
    "application": 1,
    "button": 1,
    "frame": 1,
    "label": 2,
    "panel": 1,
    "text": 1
  },
  "button": {
    "role": "button",
    "depth": 3,
    "actions": [
      "click"
    ]
  },
  "entry": {
    "role": "text",
    "depth": 3
  },
  "state": "off"
}
```

### qt

- First extents click: window-relative 24,60 80x24, screen 24,60 80x24; container rect 0,0 1280x800, window_rect 0,0 1280x800; aimed at 64,72.
- The fixture's own button allocation: 24,60 80x24.
`atspi_probe.py find`:

```json
{
  "ok": true,
  "pid": 2461923,
  "found": true,
  "node_count": 6,
  "no_tree": false,
  "truncated": false,
  "password_nodes": 0,
  "roles": {
    "application": 1,
    "button": 1,
    "filler": 1,
    "frame": 1,
    "label": 1,
    "text": 1
  },
  "button": {
    "role": "button",
    "depth": 3,
    "actions": [
      "Press",
      "Set Focus"
    ]
  },
  "entry": {
    "role": "text",
    "depth": 3
  },
  "state": "off"
}
```

### chromium

- First extents click: window-relative 24,57 56x21, screen 24,57 56x21; container rect 0,0 1280x800, window_rect 0,0 1280x800; aimed at 52,67.5.
- The fixture logs no allocation to compare.
`atspi_probe.py find`:

```json
{
  "ok": true,
  "pid": 2462337,
  "found": true,
  "node_count": 187,
  "no_tree": false,
  "truncated": false,
  "password_nodes": 0,
  "roles": {
    "application": 1,
    "button": 45,
    "document web": 1,
    "entry": 2,
    "frame": 1,
    "notification": 48,
    "page tab": 1,
    "page tab list": 1,
    "panel": 73,
    "section": 1,
    "separator": 1,
    "slider": 2,
    "static": 9,
    "tool bar": 1
  },
  "button": {
    "role": "button",
    "depth": 8,
    "actions": [
      "press",
      "showContextMenu"
    ]
  },
  "entry": null,
  "state": "off"
}
```

VERDICT: DEGRADED
