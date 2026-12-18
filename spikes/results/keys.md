# Key spike: targeted keys to unfocused windows and what the focused window sees

Measured on: hyprland=0.57.2, omarchy=4.6.0.r8994.gbffab22-1, sway=1.12, rex=1.0.1, date=2026-12-18

- Live run: decision written to config/defaults/key-support.json.
- Every send names its window by `address:` and checks the window's `stable_id` inside the same compositor call; nothing on the live session was focused.

## Part 1: delivery to unfocused fixtures on the live session

- Each fixture hidden on `special:tandem-spike`. 30 trials of: `send_shortcut` ctrl+a; `x` as a `send_key_state` down and up pair 50 ms apart; `z` the same way, which must arrive with no modifier.
- A step counts when the fixture reported exactly the key sent and nothing else within 1000 ms. The gtk4 and qt fixtures log key and modifiers, the foot fixture the bytes its terminal wrote, the chromium fixture only a count of key presses in its title, so a stuck modifier cannot show there.
- The gtk4, qt and foot fixtures give no sign that they are ready to read input, so the first key follows the window's opening at once; a key lost to a slow start counts against the fixture.

| Fixture | initialClass pattern | ctrl+a | x | z | all three | stuck modifier | slowest arrival | first step that failed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| gtk4 | `^org\.tandem\.fixture$` | 30/30 | 30/30 | 30/30 | 30/30 | no | 65 ms | none |
| qt | `^org\.qt-project\.qml$` | 0/30 | 0/30 | 0/30 | 0/30 | no | none arrived | trial 1, ctrl+a: the fixture saw nothing |
| chromium | `^chrome-.+$` | 30/30 | 30/30 | 30/30 | 30/30 | not reported | 221 ms | none |
| foot | `^foot$` | 30/30 | 30/30 | 30/30 | 30/30 | no | 57 ms | none |

## Part 2: collateral effect in a nested Hyprland

- A nested Hyprland started from `spikes/nested-hypr.lua` as a hidden, unfocused window on `special:tandem-spike`; two gtk4 fixtures inside it, A focused there, B the target.
- The same 30 trials aimed at B through `hyprctl -i <nested instance>`: ctrl+a 30/30, x 30/30, z 30/30; first step that failed: none.
- A logged `focus_lost` 150 time(s) during the sends: `focus_swap_visible` is true.
- A received a key during the sends: `stray_key_to_focused` is false.
- A key of A's own sent afterwards arrived with a modifier, or a key reached A or B with one it was not sent with: no.
- Nested `cursorpos` before `207,300` and after `207,300`: `pointer_moved` is false.
- The nested instance at the end: it exited on `hl.dsp.exit()`. The process recorded in `spikes/tmp/nested.pid` is not alive.

## Decision

- A capability is true only at 30 of 30 with no modifier stuck (`text` needs both x and z). If the focused window received a key, a modifier stuck or the pointer moved, every capability is false. If the collateral trial could not be measured, `focus_swap_visible` is "unmeasured" and every capability is false.
- A modifier stuck anywhere: no. `focus_swap_visible`: true. `stray_key_to_focused`: false. `pointer_moved`: false.
- `^org\.tandem\.fixture$`: shortcut true, text true.
- `^org\.qt-project\.qml$`: shortcut false, text false.
- `^chrome-.+$`: shortcut true, text true.
- `^foot$`: shortcut true, text true.
- PASS when every fixture kind was tested and holds both capabilities; DEGRADED otherwise.

## Guard

- The live phase ran once through `test/live/guard.sh run -- ...`: GUARD PASS.

VERDICT: DEGRADED
