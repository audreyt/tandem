# Binds spike audit

## Sources checked

- Hyprland binds: live `hyprctl -i 0 -j binds` - 338 entries, 281 distinct chords, 50 skipped.
- Superwhisper shortcuts: live `superwhisper shortcuts show`; JSON - 279 chord strings, 279 distinct chords, 0 skipped.
- Forbidden chords (never chosen): Super_R, SUPER + Escape, SUPER + ALT + Escape, SUPER + CTRL + Return, SUPER + CTRL + BackSpace (Super_R also in its SUPER-modmask form).
- No bind was registered in Hyprland or Superwhisper; both sources were read-only.
- Live run: decision written to config/defaults/binds.json.

Measured on: hyprland=0.57.2, omarchy=4.6.0.r8994.gbffab22-1, sway=1.12, rex=1.0.1, date=2026-12-18

## Candidates

| Action | # | Chord | Mode | Canonical | Status |
| --- | --- | --- | --- | --- | --- |
| talk | 1 | F8 | hold | f8 | free |
| talk | 2 | CTRL + F9 | hold | CTRL+f9 | free |
| talk | 3 | SUPER + CTRL + ALT + SPACE | press | ALT+CTRL+SUPER+space | free |
| stop | 1 | SUPER + CTRL + Escape | press | CTRL+SUPER+escape | free |
| stop | 2 | SUPER + CTRL + SHIFT + Escape | press | CTRL+SHIFT+SUPER+escape | free |
| resume | 1 | SUPER + CTRL + ALT + Escape | press | ALT+CTRL+SUPER+escape | free |
| approve | 1 | SUPER + CTRL + Y | press | CTRL+SUPER+y | free |
| approve | 2 | SUPER + CTRL + ALT + Return | press | ALT+CTRL+SUPER+return | free |
| deny | 1 | SUPER + CTRL + ALT + BackSpace | press | ALT+CTRL+SUPER+backspace | free |
| deny | 2 | SUPER + CTRL + backslash | press | CTRL+SUPER+backslash | free |
| give | 1 | SUPER + CTRL + grave | press | CTRL+SUPER+grave | free |
| give | 2 | SUPER + CTRL + ALT + grave | press | ALT+CTRL+SUPER+grave | free |
| take | 1 | SUPER + CTRL + SHIFT + grave | press | CTRL+SHIFT+SUPER+grave | free |

## Chosen

| Action | Chord | Mode |
| --- | --- | --- |
| talk | F8 | hold |
| stop | SUPER + CTRL + Escape | press |
| resume | SUPER + CTRL + ALT + Escape | press |
| approve | SUPER + CTRL + Y | press |
| deny | SUPER + CTRL + ALT + BackSpace | press |
| give | SUPER + CTRL + grave | press |
| take | SUPER + CTRL + SHIFT + grave | press |

VERDICT: PASS
