# Identity spike: compositor identity, events, in-compositor execution, tags and the key event

Measured on: hyprland=0.57.2, omarchy=4.6.0.r8994.gbffab22-1, sway=1.12, rex=1.0.1, date=2026-12-18

- Live run: decision written to config/defaults/hypr.json, fixtures to test/fixtures/hypr/.
- Two gtk4 fixtures (`fx1`, `fx2`) on `special:tandem-spike`; nothing was focused, made fullscreen or reloaded.

## (a) Event stream

- Subscribed to `.socket2.sock` and synchronised with a custom marker before any action; 15 lines about the two fixtures are kept in events.txt, every other line was dropped unwritten.
- Kept event names: windowtitle, windowtitlev2, urgent, openwindow, movewindow, movewindowv2, changefloatingmode, closewindow.

| Event | Regex | Checked against | Result |
| --- | --- | --- | --- |
| open | `^openwindow>>(?<address>[0-9a-f]+),(?<workspace_address>[^,]*),(?<class>[^,]*),(?<title>.*)$` | recorded fx1 line | matches `openwindow>>aaabb0bf1340,special:tandem-spike,org.tandem.fixture,tandem-fixture-fx1` |
| close | `^closewindow>>(?<address>[0-9a-f]+)$` | recorded fx1 line | matches `closewindow>>aaabb0bf1340` |
| title | `^windowtitlev2>>(?<address>[0-9a-f]+),(?<title>.*)$` | recorded fx1 line | matches `windowtitlev2>>aaabb0bf1340,tandem-fixture-fx1-retitled` |
| move | `^movewindowv2>>(?<address>[0-9a-f]+),(?<workspace_address>[^,]*),(?<workspace>.*)$` | recorded fx1 line | matches `movewindowv2>>aaabb0bf1340,special:tandem-spike2,special:tandem-spike2` |
| active | `^activewindowv2>>(?<address>[0-9a-f]*)$` | 2 line(s) of the session, content not recorded | 2/2 match |
| layer_open | `^openlayer>>(?<namespace>.*)$` | 0 line(s) of the session, content not recorded | documented form `openlayer>>NAMESPACE`, none seen |

- A fixture became the active window: no.

## (b) stableId

- fx1 at open: `18000026`; after the move to `special:tandem-spike2`: `18000026`; after the float toggle (floating true -> false): `18000026`.
- fx2: `18000027`.
- Unchanged across move and float: true. Different between the two fixtures: true.
- Inside the compositor, `stable_id` of fx2 reads as `string:18000027` (type:value); `hyprctl -j clients` shows `18000027`.

## (c) In-compositor execution

- Lua environment of a dispatched expression: `os.rename` is function, `io.open` is function.
- `(function() <work> return hl.dsp.exec_cmd("true") end)()`, where the work finds fx2 by `stable_id`, checks pid and class and writes the class with `io.open` to `<runtime>/tandem-spike-dispatch-*/fx2.out`: file holds `org.tandem.fixture`; hyprctl: exit 0, stdout "ok", stderr "".
- The same form with empty work: exit 0, stdout "ok", stderr "".
- An expression that returns a string instead of a dispatcher: exit 7, stdout "error: return hl.dispatch((function() return \"tandem-spike-\" .. \"returned\" end)()):1: hl.dispatch: expected a dispatcher (e.g. hl.dsp.window.close()) or a lua function", stderr "". hyprctl prints the returned value: false.
- Work that calls `error(...)`: exit 7, stdout "error: [string \"return hl.dispatch((function() error(\"tandem-...\"]:1: tandem-spike-raised", stderr "". Reply differs from the successful one: true; it carries the error message: true.
- Temporary function `o._tandem_spike_fn` (defined: exit 0, stdout "ok", stderr ""):
  - bare name `o.<name>`: ran 1 time(s); exit 0, stdout "ok", stderr ""; dispatches: true.
  - call with arguments `o.<name>(1)`: ran 1 time(s); exit 7, stdout "error: return hl.dispatch(o._tandem_spike_fn(1)):1: hl.dispatch: expected a dispatcher (e.g. hl.dsp.window.close()) or a lua function", stderr ""; dispatches: false.
  - wrapper `(function() o.<name>(2) return hl.dsp.exec_cmd("true") end)()`: ran 1 time(s); exit 0, stdout "ok", stderr ""; dispatches: true.
- `call_form`: `(function() o.<name>(<args>) return hl.dsp.exec_cmd("true") end)()`. `result_channel`: file. `expr_dispatch`: true. `errors_reported`: true.

## (d) Tag round trip

- `hl.dsp.window.tag({ tag = "+tandem-spike", window = "address:<addr>" })`: exit 0, stdout "ok", stderr ""; `hyprctl -j clients` then shows `tandem-spike`, so a tag added through the dispatcher carries the suffix "".
- Other tags on the same fixture, put there by window rules: `omarchy-titlebar*`.
- Event lines for the tag change: none; `tag.event`: none.
- `tag = "-tandem-spike"`: exit 0, stdout "ok", stderr ""; tag gone afterwards: true.

## (e) Key event

- `hl.on("input.keyboard.key", ...)` registered: yes (subscription is a userdata). The handler counts calls and names the fields of its arguments; it reads no value.
- Synthetic `send_key_state` down and up pair to unfocused fx2 (exit 0, stdout "ok", stderr ""): counter moved by 0 during the down and 0 during the up, read inside the compositor around each send.
- The fixture's own log shows a key arriving: yes.
- Counter before the pair: 0; right after the up: 0; at the end: 0. Moved outside the pair: 0; moved between the down and the up without belonging to either: 0.
- Handler arguments by position: never called; field names of table arguments: none.
- `fires_for_synthetic`: false. `fires_for_real`: unobserved.

## Cleanup

- Handler unsubscribed: true; `_G._tandem_spike_key_probe` is nil; `o._tandem_spike_fn` is nil.
- Windows still carrying the `tandem-spike` tag: 0. Config errors after the run: none.
- Both fixtures closed through kill.sh, the dispatch scratch directory and the fixture logs removed.

## Decision

- BLOCKED when stableId changes on a move or repeats across windows, when `expr_dispatch` is false, when `result_channel` is none or when `io.open` is missing. DEGRADED when any other measurement above could not be made or cleaned up.

## Guard

- The live phase ran once through `test/live/guard.sh run -- ...`: GUARD PASS.

VERDICT: PASS
