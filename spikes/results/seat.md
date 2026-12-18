# Seat spike: a second seat on nested sway

Measured on: hyprland=0.57.2, omarchy=4.6.0.r8994.gbffab22-1, sway=1.12, rex=1.0.1, date=2026-12-18

Live run: decision in config/defaults/seat.json, shipped configuration in seat/sway.config.
Hyprland config-error check (C5) after the run: nothing new.

## Decision rule

The wayland backend is accepted only at 30 of 30 for pointer, keyboard and capture, with every host-backed device under seat `owner` and none under `tandem` (get_seats), and with the owner's cursor moved between each pointer move and press. Otherwise everything reruns on the headless backend; if that does not reach 30 of 30 either, the verdict is BLOCKED.

## Runs

| Backend | Seat order | Idle keyboard | render_unfocused | Pointer | Keyboard | Capture | Result |
| --- | --- | --- | --- | --- | --- | --- | --- |
| wayland | tandem, owner | false | false | 0/30 (trial 1: A logged no toggle within 2000 ms) | 0/30 (trial 1: typed text reached B (16 key or text events)) | 0/30 (trial 1: seat-cap-wayland-1-0 did not settle in the seat's layout within 15 s) | trials failed |
| wayland | owner, tandem | false | true | 30/30 | 3/30 (trial 4: A did not receive the whole text within 2000 ms: got "éllo 你好") | 3/30 | trials failed |
| wayland | owner, tandem | true | true | 30/30 | 30/30 | 30/30 | passed |

## Accepted configuration

- Backend: wayland; seat declarations in the order owner, tandem; config sha256 c336d79fc953ec45c5cadf83f864e35c8a8cfb2a2b777b76eb048f2a81caffcc.
- Host window: class `wlroots`, title `wlroots - WL-1`, on special:tandem-spike, at 260,200, 1280x800.
- Output WL-1: mode 1280x800, scale 1, layout 1280x800.
- Host-backed input identifiers: `0:0:wayland-pointer-Hyprland`, `0:0:wayland-keyboard-Hyprland`.
- Keyboard: typed with wtype; seat `tandem` was given focus by moving the virtual pointer into the window; idle helper keyboard needed.
- Capture: fresh after SIGUSR1, p95 86 ms over 30 trials; render_unfocused rule needed.
- Idle use: sway 98768 kB RSS, 0.5% CPU; helper 22336 kB RSS, 0% CPU (over 2 s).
- A host device that appears later is attached to nothing and would land on the fallback seat `tandem`; membership is what get_seats shows at the time.

### get_inputs before the helper connected

```json
[
  {
    "identifier": "0:0:wayland-pointer-Hyprland",
    "name": "wayland-pointer-Hyprland",
    "type": "pointer",
    "scroll_factor": 1
  },
  {
    "identifier": "0:0:wayland-keyboard-Hyprland",
    "name": "wayland-keyboard-Hyprland",
    "type": "keyboard",
    "repeat_delay": 600,
    "repeat_rate": 25,
    "xkb_layout_names": [
      "English (US)"
    ],
    "xkb_active_layout_index": 0,
    "xkb_active_layout_name": "English (US)"
  }
]
```

### get_seats with the helper connected

The virtual pointer is the pointer device under seat `tandem`.

```json
[
  {
    "name": "tandem",
    "capabilities": 3,
    "focus": 4,
    "devices": [
      {
        "identifier": "0:0:wlr_virtual_keyboard_v1",
        "name": "wlr_virtual_keyboard_v1",
        "type": "keyboard",
        "repeat_delay": 600,
        "repeat_rate": 25,
        "xkb_layout_names": [
          "English (US)"
        ],
        "xkb_active_layout_index": 0,
        "xkb_active_layout_name": "English (US)"
      },
      {
        "identifier": "0:0:wlr_virtual_pointer_v1",
        "name": "wlr_virtual_pointer_v1",
        "type": "pointer",
        "scroll_factor": 1
      }
    ]
  },
  {
    "name": "owner",
    "capabilities": 3,
    "focus": 4,
    "devices": [
      {
        "identifier": "0:0:wayland-keyboard-Hyprland",
        "name": "wayland-keyboard-Hyprland",
        "type": "keyboard",
        "repeat_delay": 600,
        "repeat_rate": 25,
        "xkb_layout_names": [
          "English (US)"
        ],
        "xkb_active_layout_index": 0,
        "xkb_active_layout_name": "English (US)"
      },
      {
        "identifier": "0:0:wayland-pointer-Hyprland",
        "name": "wayland-pointer-Hyprland",
        "type": "pointer",
        "scroll_factor": 1
      }
    ]
  },
  {
    "name": "seat0",
    "capabilities": 0,
    "focus": 4,
    "devices": []
  }
]
```

VERDICT: PASS
