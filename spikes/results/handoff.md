# Hand-off spike

- Live run: decision written to config/defaults/handoff.json.
- No client or window value is recorded here: field names, timings and the names of the scratch places only.

Measured on: hyprland=0.57.2, omarchy=4.6.0-2, sway=1.12, rex=1.0.1, date=2026-12-19

## Part 1: stand-in program

- `rex send` then `rex send-key enter` to a labelled block; `rex capture --trim` showed the reply: yes (`send_ok`).
- Time until the typed text showed in `rex capture` (`standin_echo_ms`, counted from the start of `rex send`, so it includes that command and one capture): 82 ms. Time from enter until the reply showed: 75 ms.
- Event kinds that named the block between the send and the reply, from `rex events -s <sid> --json`: none (`output_event_kind`: none). Rex sends no event for terminal output, and `rex block stream` answers "not implemented"; the screen is read until the text shows.
- A block is found by its label with `rex block ls -s <sid> --json` (`.blocks[] | select(.label == "<label>") | .block_id`): found.
- `rex send` after `rex block close` (`closed_block_exit`): exit 3, stderr `Error: block target "<block id>" not found`.

## Part 2: probes

- Field names of `rex whoami --json`: `principal.kind`, `principal.transport`, `principal.display`, `principal.remote_addr`, `principal.uid`, `principal.gid`, `principal.pid`, `account`, `endpoint`, `pid`, `instance_id`, `host_id`, `started_at`, `rex_version`, `api_revision`, `exit_empty`, `session_count`, `tailscale.state`, `tailscale.allow_tailnet_members`.
- `rex run -s <sid> --wait --focus=false -- sh -c 'exit 7'` exited 7 (`run_wait_propagates_exit`: true).
- Fields under `principal` or `info` of a graphical client in `rex client ls --json` that equal the pid of a Hyprland window: none found outside the fixture.

## Part 2, fourth probe: what a Rexy window has on show

- Field of `rex client ls --json` equal to the fixture window's pid: `principal.pid`.
- View actions the fixture's client lists (`rex -C <client_id> actions --json`): `client.tab.back`, `client.tab.close`, `client.tab.goto`, `client.tab.move`, `client.tab.move.backward`, `client.tab.move.forward`, `client.tab.new`, `client.tab.next`, `client.tab.previous`, `client.tab.rename`, `session.new`, `session.next`, `session.previous`, `session.refresh`, `session.rename`, `session.select`, `session.switch`.
- Ways to switch, tried in order on the first change:
  - `rex -C <client_id> focus <window_id> -s <session_id>`: exit 0, confirmed by nothing.
  - `rex -C <client_id> do session.select --args '{"session_id":…,"window_id":…}'`: exit 0, confirmed by api:client.perform:client.view.shown.
- Switch method: `rex -C <client_id> do session.select`.
- Round trip (changes 5 and 6): 221 ms between the two changes; the rule allows 1000 ms.
- A separate CLI client ran `rex window focus` on S1 tab 2 after change 3: the server's active window moved there. Readers that still named S1 tab 1 for 2500 ms: api:client.perform:client.view.shown, api:session.view.
- The fixture's client ended attached to both scratch sessions: yes.

Each cell is the time from the change to the first reading that named the view, or `no` with what the reader named when the window closed (2500 ms after a settled change, 200 ms after a rapid one).

| # | To | Pace | rexy/state.json shown | Hyprland window title | api:client.perform:client.view.shown | api:client.inspect | api:session.view | api:com.superlogical.terminal.size | rex -C <client_id> window inspect |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | S1 tab 2 | settled | no (session only) | no (nothing) | 35 ms (both) | 40 ms (session only) | no (session only) | no (nothing) | no (nothing) |
| 2 | S2 | settled | no (another session) | no (nothing) | 41 ms (both) | no (nothing) | 43 ms (both) | no (nothing) | no (nothing) |
| 3 | S1 tab 1 | settled | no (session only) | no (nothing) | 40 ms (both) | no (nothing) | 49 ms (both) | no (nothing) | no (nothing) |
| 4 | S1 tab 2 | settled | no (session only) | no (nothing) | 35 ms (both) | no (nothing) | no (session only) | no (nothing) | no (nothing) |
| 5 | S1 tab 1 | rapid | no (session only) | no (nothing) | 48 ms (both) | no (nothing) | no (session only) | no (nothing) | no (nothing) |
| 6 | S1 tab 2 | rapid | no (session only) | no (nothing) | 48 ms (both) | no (nothing) | no (session only) | no (nothing) | no (nothing) |
| 7 | S2 | settled | no (another session) | no (nothing) | 49 ms (both) | no (nothing) | 55 ms (both) | no (nothing) | no (nothing) |
| 8 | S1 tab 1 | settled | no (session only) | no (nothing) | 59 ms (both) | no (nothing) | 61 ms (both) | no (nothing) | no (nothing) |
| 9 | S1 tab 2 | settled | no (session only) | no (nothing) | 34 ms (both) | no (nothing) | no (session only) | no (nothing) | no (nothing) |
| 10 | S2 | settled | no (another session) | no (nothing) | 48 ms (both) | no (nothing) | 47 ms (both) | no (nothing) | no (nothing) |

| Reader | Kind | Named session and tab within 200 ms of every change | Worst lag |
| --- | --- | --- | --- |
| rexy/state.json shown | cross-check | no | not measured |
| Hyprland window title | cross-check | no | not measured |
| api:client.perform:client.view.shown | direct | yes | 59 ms |
| api:client.inspect | direct | no | not measured |
| api:session.view | direct | no | not measured |
| api:com.superlogical.terminal.size | direct | no | not measured |
| rex -C <client_id> window inspect | direct | no | not measured |

- `shown_view.method`: `api:client.perform:client.view.shown` (worst lag 59 ms).
- The chosen method also named the focused pane of the tab on show (`pane_id` equal to that tab's `focused_block_id`) in every reading: yes.
- Note: rex -C <client_id> focus <window_id> -s <session_id>: exit 0, but no reader saw the fixture show another tab.

## Part 3: one real agent request

- Launcher found through `PATH`: `~/.local/share/omarchy-qt612/bin/omarchy-agent`. It must be the one the Rex server's panes run: on this machine the desktop session (the systemd user manager and the Rex server) puts `~/.local/share/omarchy-qt612/bin` ahead of `/usr/bin`, whose older `omarchy-agent` does not know the default agent `omo`, so the spike is run with that same `PATH`.
- The launcher takes `--prompt`: yes (`launcher_has_prompt`).
- The one request was sent (`attempted`): yes.
- Available: yes. Time until the first number (`first_turn_ms`, counted from the start of `rex run`): 14850 ms.
- Typing while the reply streamed (`midturn_typing`): visible. Time until the typed marker showed (`echo_ms`): 69 ms.
- Interrupt key: escape (`interrupt_key`).
- Note: after escape the output stopped, the program still running.

## Decision

- Nothing blocks.

VERDICT: PASS
