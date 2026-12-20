# Tandem

[臺灣華語版](README.zh-TW.md)

Tandem is a supervised workspace layer for coding agents that work next to
you on an Omarchy/Hyprland desktop. It's one TypeScript-on-Bun program,
`bin/tandem`, that serves a CLI and an MCP server (`tandem mcp`). With it an
agent can open, find, arrange, look at and type into windows, but only the
ones it opened or you handed over, and only under your approval and stop
chords. GUI work that needs a pointer happens on a second seat of its own,
so your cursor and keyboard stay yours.

Personal software, built to be publishable. Dedicated to the public domain under CC0 1.0; see [LICENSE](LICENSE).

## The four surfaces

```
  you                                       the agent (any harness)
   |                                              |
   | F8 hold / release                            | tandem <command>   or   tandem mcp
   v                                              v
+-------------------------------+     +-----------------------------------------+
| 1. Front door                 |     | 2. Host windows (Hyprland)              |
|    tandem listen / tandem say |     |    windows, wait, open, arrange,        |
|    voxtype transcript         |     |    look, key, close, return             |
|    -> instant command, or     |     |    only windows Tandem opened or you    |
|    -> hand-off to the Rex     |     |    handed over (SUPER+CTRL+grave)       |
|       session "Drawer",       |     +-----------------------------------------+
|       block "tandem"          |     +-----------------------------------------+
+-------------------------------+     | 3. Second seat (nested sway)            |
                                      |    one host window, class "wlroots",    |
+-------------------------------+     |    output WL-1, 1280x800                |
| 4. Quickshell plugin au.tandem|     |    seat "tandem": virtual pointer and   |
|    bar pill, captions,        |     |    keyboard of its own                  |
|    approval card              |     |    seat "owner": your real devices      |
|    (approve / deny chords)    |     |    AT-SPI: tandem ax tree/find/press/...|
+-------------------------------+     +-----------------------------------------+
```

1. **Front door.** Hold `F8`, speak, let go. `tandem listen` records the
   microphone, the local `voxtype` engine transcribes it, and the caption
   shows what was heard. A known OS or window command runs at once with no
   model call. Anything else goes to your drawer agent with a context card.
   `tandem say --text` does the same for typed text.
2. **Host windows.** The agent works with windows on your Hyprland desktop
   through `tandem windows`, `wait`, `open`, `arrange`, `look`, `key`,
   `close` and `return`. A window counts only when Tandem opened it or you
   handed it over with the give chord.
3. **Second seat.** `tandem seat up` starts a nested sway session inside one
   host window. It has its own seat, named `tandem`, with a virtual pointer
   and a virtual keyboard. Your real pointer and keyboard stay on the seat
   named `owner`, so nothing the agent does there moves your cursor or
   takes your focus. Apps opened with `tandem seat open --a11y` are driven
   through their accessibility tree first (`tandem ax`), pixels second.
4. **Quickshell plugin `au.tandem`.** A bar pill says what Tandem is doing.
   Captions show what was heard and what the agent reports. The approval
   card shows the exact payload of an action that waits for you. Both
   overlays carry Hyprland's `no_screen_share` rule.

### How the second seat stays isolated

The measurement in [`config/defaults/seat.json`](config/defaults/seat.json)
is the contract:

- The nested sway declares its seats in the order `owner`, `tandem`. The two
  host-backed devices it sees (`0:0:wayland-pointer-Hyprland` and
  `0:0:wayland-keyboard-Hyprland`) belong to `owner`; the agent's virtual
  pointer and keyboard belong to `tandem` (`owner_input: "separate"`).
- `helpers/seat_input.py` connects only to the display recorded for the
  nested seat. It refuses the host display in `WAYLAND_DISPLAY`, and any
  other display, and exits 2 before it opens a socket.
- The seat window needs Hyprland's `render_unfocused` rule
  (`needs_render_unfocused: true`), which `tandem seat up` applies.
- One caveat from the seat spike: an input device that appears after the
  seat started is attached to nothing and would land on the fallback seat
  `tandem`. Membership is whatever sway's `get_seats` shows at the time.

On the host side Tandem never injects input: no virtual pointer or keyboard
on Hyprland, no `ydotool`, `dotool` or `/dev/uinput`. The only host keys are
Hyprland's own `send_shortcut` and `send_key_state`, aimed at one owned or
handed-over window, for toolkits the key spike proved.

## Install and uninstall

You need Bun, Hyprland with Omarchy's Quickshell shell, Rex, sway, `grim`,
`pw-record` and `voxtype` with the model the speech spike chose.

```sh
bun install --frozen-lockfile
bun run check
bin/tandem install --drawer-seed '["<your drawer launcher>"]' --dotfiles-status '["<your dotfiles status command>"]'
bin/tandem doctor --json
```

Both options take a JSON array of strings (an argv, never a shell string)
and are written into a new `config.toml`; an existing one is left alone and
the install warns about recommended keys it lacks. `--drawer-seed` is the
command that starts your drawer agent when the Rex session `Drawer` doesn't
exist yet: Tandem never creates that session itself. `--dotfiles-status` is
a command Tandem runs after install and uninstall so you see whether your
dotfiles tool noticed the change; exit 2 means a file needs your decision,
and Tandem doesn't act on it.

`tandem install` runs ten steps and records every path it touches in an
install manifest:

1. a launcher at `~/.local/bin/tandem`;
2. a generated chord table under Tandem's state directory;
3. the shell plugin `au.tandem`, linked into Omarchy's plugin directory and
   enabled in `shell.json`;
4. the Hyprland module: a loader and one managed line in `hypr/host.lua`,
   then a reload and the config-error check;
5. the agent skill at `~/.agents/skills/tandem/SKILL.md`;
6. a post-update hook at `omarchy/hooks/post-update.d/tandem-contracts`
   under your config directory, which runs `tandem doctor --contracts`
   after each Omarchy update and speaks up only when a contract broke;
7. a record of the current contracts;
8. `config.toml`, when missing;
9. the dotfiles status command, when configured;
10. the decider tunnel, when one was saved before.

A failure in steps 1 to 8 puts every path back as the run found it.
`hypr/bindings.lua` is never edited; the install only records its hash.

```sh
tandem uninstall           # remove what install added, keep config, journal and audit log
tandem uninstall --purge   # also delete config.toml and the whole state directory
```

Uninstall reloads Hyprland and checks `host.lua` against the copy saved
before install. If someone else edited it meanwhile, it says
`INCONCLUSIVE` instead of guessing.

## Key chords

Chosen by the binds spike as the first free chord of each candidate list
([`config/defaults/binds.json`](config/defaults/binds.json)). Only you
use them; there's no command or MCP tool behind approve, deny or resume.

| Action | Chord | Mode |
| --- | --- | --- |
| Talk | `F8` | hold |
| Stop | `SUPER + CTRL + Escape` | press |
| Resume | `SUPER + CTRL + ALT + Escape` | press |
| Approve | `SUPER + CTRL + Y` | press |
| Deny | `SUPER + CTRL + ALT + BackSpace` | press |
| Give the active window to the agent | `SUPER + CTRL + grave` | press |
| Take it back | `SUPER + CTRL + SHIFT + grave` | press |

## A five-minute tour

Every step below uses a real subcommand. Replace `<id>` with a stable id
from the step before.

```sh
# 1. Is everything wired up?
tandem doctor
tandem status

# 2. Open a window the agent owns, unfocused, on workspace 9.
#    Without --workspace it goes to drawer.workspace, your drawer.
tandem open --workspace 9 --float --size 640x400 -- foot
tandem windows --owned

# 3. Look at it. The PNG lands in the capture store and the attempt in the audit log.
tandem look <id>
tandem audit verify
tandem audit tail -n 1

# 4. Type into it (foot is one of the toolkits the key spike proved).
#    Keys wait until you've stopped typing for key.quiet_s seconds,
#    hence the pause after your own Enter; otherwise it exits 8.
sleep 3; tandem key <id> --text "echo hello"
sleep 3; tandem key <id> Return

# 5. See how an utterance would be routed, without running it.
tandem say --text "把音量調小一點" --dry-run --json
tandem say --text "summarise the open pull request" --dry-run --json

# 6. The second seat: GUI work without your pointer.
tandem seat up
tandem seat open --a11y -- <a GTK or Qt app>
tandem seat windows
tandem ax tree --pid <pid>
tandem seat look
tandem seat down

# 7. What happened, with monotonic timings.
tandem replay --last 10

# 8. Close the window Tandem opened (owned, so no approval needed).
tandem close <id>
```

Then try the chords. Focus one of your own windows and press
`SUPER + CTRL + grave`; `tandem windows --handed` now lists it, and
`SUPER + CTRL + SHIFT + grave` takes it back. Hold `F8` and say
"現在幾點" or "what time is it": the caption shows the transcript and the
instant command runs. Press `SUPER + CTRL + Escape` and `tandem status`
reports the stop; only `SUPER + CTRL + ALT + Escape` clears it.

## Commands

`tandem help` lists them; every command accepts `--json` and prints one
JSON object on stdout, with diagnostics on stderr.

| Command | What it does |
| --- | --- |
| `arrange` | Move, float, resize or place a window Tandem opened |
| `audit` | Verify or tail the hash-chained capture audit log |
| `ax` | Read and drive the accessibility tree of an application in the seat |
| `caption` | Store a plain-text caption in the shared state file |
| `close` | Close a window Tandem opened, or a handed-over one with approval |
| `config` | Show the resolved Tandem configuration |
| `doctor` | Check every component Tandem depends on, read-only |
| `install` | Install Tandem into this desktop: launcher, Hyprland module, shell plugin, skill and update check |
| `key` | Send one chord or typed text to an owned or handed-over window |
| `listen` | Push-to-talk: record the microphone, transcribe it and run the utterance |
| `look` | Capture one owned or handed-over window as an audited PNG |
| `mcp` | Serve Tandem's tools over MCP on stdio, or print the config a harness needs |
| `open` | Start a program on a workspace, unfocused, and own its window |
| `replay` | Show journaled actions with their monotonic timings |
| `return` | Give a handed-over window back on the owner's workspace, unfocused |
| `say` | Run an utterance as an instant command, or hand it to the drawer agent with a context card |
| `seat` | Bring the agent's nested seat up or down, show its state, or drive the windows inside it |
| `skill` | Print the agent guide for this Tandem version |
| `status` | Show the state file merged with the latch and held locks |
| `stop` | Set the stop latch and run every stop effect |
| `tunnel` | Install or remove the SSH tunnel to the typed decider |
| `uninstall` | Remove what tandem install added; --purge also deletes Tandem's config and state |
| `version` | Print the Tandem version |
| `wait` | Wait for one window event and print it as JSON |
| `windows` | List windows; titles only for owned or handed-over ones |

## Exit codes

From [`src/core/exit.ts`](src/core/exit.ts). Over MCP the same outcomes
arrive as named errors.

| Code | Name | Meaning |
| --- | --- | --- |
| 0 | `OK` | Done. |
| 1 | `FAILURE` | Something failed; stderr says what. |
| 2 | `USAGE` | Bad arguments or an invalid config key. |
| 3 | `TIMEOUT` | A wait or an operation ran out of time. |
| 4 | `REFUSED` | Refused by policy or by you (`not_owned`, a denial, or an approval nobody answered). |
| 5 | `STALE_TARGET` | The window or control changed after it was picked. |
| 6 | `STOPPED` | The stop latch is set, or its epoch moved. |
| 7 | `UNSUPPORTED` | Not supported or not available here, such as an unproven toolkit or a hidden window that can't be captured fresh. |
| 8 | `BUSY` | Another session holds the lock, or you're typing (`owner_typing`). |
| 9 | `UNKNOWN_EFFECT` | Tandem can't tell whether the action happened; it is never repeated automatically. |
| 10 | `BLOCKED` | A spike returned a blocked verdict. |
| 11 | `INCONCLUSIVE` | Used only by the live-QA guard. |
| 12 | `GUARD_FAIL` | Used only by the live-QA guard. |

## What Tandem will not do

- Move your pointer or type into your seat. No virtual pointer or keyboard
  on Hyprland, no `ydotool`, `dotool` or `/dev/uinput`, no clipboard-swap
  paste, and no focus or workspace change on an agent's behalf.
- Let an agent approve, deny, resume or decide anything. Tandem ships no
  command and no MCP tool for those; they live in your chords and the shell
  plugin you touch.
- Call a hosted model. Instant commands and the hand-off need no model at
  all. The one model Tandem can call is an optional typed decider you run
  yourself, reached over `tandem tunnel` at a configured LAN decider
  endpoint, and it's off by default.
- Read a window that is neither owned nor handed over. `tandem look`
  refuses it, and `tandem windows` withholds its title.
- Edit `hypr/bindings.lua`, anything under `$OMARCHY_PATH`, or your
  dictation settings.
- Read your `Drawer` session outside an explicit hand-off. Tandem types
  only into the block labelled `tandem`, never creates the session, and
  reads a pane only to build the context card of an utterance you made.
- Listen all the time. There's no wake word; the microphone is open only
  while you hold `F8`, capped at `listen.max_seconds` (60 by default).

## Measured limits

Every capability below is stated as the spikes left it on the reference
machine (Hyprland 0.57.2, sway 1.12, Rex 1.0.1). The decision files live in
[`config/defaults/`](config/defaults/), the reports in
[`spikes/results/`](spikes/results/). `tandem doctor` tells you when your
versions differ from the measured ones.

**Host keys** ([`key-support.json`](config/defaults/key-support.json), verdict DEGRADED).

| Toolkit (initial class) | Shortcut | Text | Trials passed |
| --- | --- | --- | --- |
| GTK 4 fixture `^org\.tandem\.fixture$` | yes | yes | 30/30 |
| Chromium apps `^chrome-.+$` | yes | yes | 30/30 |
| foot `^foot$` | yes | yes | 30/30 |
| Qt QML `^org\.qt-project\.qml$` | **no** | **no** | 0/30 |

Any class not in this table is unsupported, and `tandem key` exits 7
(`unsupported_toolkit`). The spike also found `focus_swap_visible: true`:
your focused window notices a targeted send. So Tandem sends keys only
after you've stopped typing for `key.quiet_s` seconds (2 by default) and
otherwise exits 8 with `owner_typing`. No stray key reached the focused
window and the pointer didn't move (`stray_key_to_focused: false`,
`pointer_moved: false`). The identity spike never saw Hyprland's key event
fire for a real key press (`fires_for_real: "unobserved"`), since nobody
typed during that run.

**Accessibility in the seat** ([`ax.json`](config/defaults/ax.json), verdict DEGRADED).

| Toolkit | Nodes | Press an action | Set text | Click by extents |
| --- | --- | --- | --- | --- |
| GTK 4 | 7 | yes | yes | yes |
| Qt | 6 | yes | yes | yes |
| Chromium | 187 | yes | **no** | **no** |

In Chromium `tandem ax set-text` found no editable entry
(`text_ok: false`), and `tandem seat click --ax` is refused because it's
allowed only for toolkits with `extents_ok`. Chromium joins the
accessibility bus only with `ACCESSIBILITY_ENABLED=1`.

**Capture** ([`capture.json`](config/defaults/capture.json), verdict PASS).
A window that isn't on screen still captures fresh (`hidden_fresh: true`,
p95 18 ms) without the `render_unfocused` rule
(`needs_render_unfocused: false`). A window Tandem opened isn't captured
sooner than 800 ms after it opens (`settle_ms_after_open`). A window under
Hyprland's `no_screen_share` rule captures blank
(`no_screen_share_blocks_toplevel_capture: true`).

**Second seat** ([`seat.json`](config/defaults/seat.json), verdict PASS).
Wayland backend, output `WL-1` at 1280x800, `owner_input: "separate"`,
`needs_render_unfocused: true`. Idle, the seat used 121104 kB of memory
(sway plus the input helper).

**Speech** ([`stt.json`](config/defaults/stt.json), verdict PASS). The
backend is `voxtype` 1.3.2 with the local model `Qwen3-ASR-0.6B-Q8_0.gguf`
(GGUF engine, run with `-c /dev/null` so your Voxtype config is neither
read nor changed). It passed the English and the Taiwanese Mandarin sample; the
slower of the two took 1964 ms. Nothing was pasted (`pasted: false`).
Superwhisper wasn't on `PATH` during the spike, so it wasn't chosen, and
its History check recorded no row (`history_row: false`).

**Decider** ([`decider.json`](config/defaults/decider.json)).
`enabled: false`. With it off, the front door scored precision 1.000 and
recall 1.000 on 60 utterances, p50 30.7 ms and p95 38.7 ms per decision;
the decider endpoint was unreachable during the run. Details in
[docs/BENCHMARKS.md](docs/BENCHMARKS.md).

**Hand-off** ([`handoff.json`](config/defaults/handoff.json), verdict PASS).
The first reply of a real agent turn took 14850 ms; text typed mid-turn
showed after 69 ms. The interrupt key is `escape`: it stops the output,
and the agent program keeps running.

What Tandem guards, what it can't, and the red-team results are in
[docs/SECURITY.md](docs/SECURITY.md).

## Development

```sh
bun install --frozen-lockfile
bun run check   # tsc --noEmit, bun test, the Lua tests and the helper tests
```

Conventions for anyone changing this repository are in [AGENTS.md](AGENTS.md).
