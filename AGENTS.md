# Tandem — conventions for every agent working in this repo

Tandem is a tool layer (TypeScript on Bun) for windows on an Omarchy/Hyprland
desktop: one `tandem` program serving a CLI and `tandem mcp`, with a journal,
a stop latch, a target re-check inside the compositor call that acts, and a
lock held by the process that is driving. This file restates the plan
conventions C1-C11 and the must-not list. If this file and the current user
instruction disagree, the current user instruction wins; otherwise this file
wins over habit.

Owner decision Q2 (applies everywhere): personal use, built to be
publishable. No fleet host name, account name or personal path (such as a
home-directory path) may appear in source files under `src/`, `bin/` or
`test/`. Fleet specifics live in the user's own tandem config
(`~/.config/tandem/config.toml` equivalent on their machine) or in command
arguments. This `AGENTS.md` is the one repo file that names the reference
repo root and reference-machine facts from the plan, because later agents
need them to work correctly.

Stack: Bun only. Never use npm, yarn or pnpm; never reintroduce a
non-Bun lockfile. Scripts in `package.json` call `bun` directly so they also
work under `vp run` where `vp` exists. Dependencies are added in the
bootstrap todo only (see C2).

## Conventions C1-C11

- **C1 Repository root** is `/home/au/Work/tandem`. Commands run from there.
  `bin/tandem` is the wrapper around `bun run src/cli.ts`.
- **C2 One file per unit, discovered at startup.** Each command lives in its
  own file `src/commands/<name>.ts`, each MCP tool in `src/mcp/tools/<name>.ts`,
  each stop effect in `src/stop/effects/<name>.ts`; all are discovered at
  start-up, so todos add files instead of editing a shared list. Do not edit
  `src/cli.ts` or `src/mcp/server.ts` outside the todos that own them
  (bootstrap and the MCP todo respectively). All dependencies are added in
  the bootstrap todo; later todos do not touch `package.json` except the one
  named script-line todo. Command doubles (`test/shims/`) and the fake
  Hyprland server are owned by their own early todos; later todos add only
  their own script and fixture files.
  - Skeleton detail (bootstrap): a command module exports
    `{ name, summary, run(argv) }` (named exports, a `command` object, or a
    default export). Files under `src/commands/` starting with `_` are
    internal helpers (convention: `_note.ts`, `_probe.ts`), never commands,
    and discovery must skip them without importing them.
- **C3 Exit codes:** 0 ok, 1 failure, 2 usage, 3 timeout, 4 refused by policy
  or approval, 5 stale target, 6 stopped, 7 unsupported or unavailable,
  8 busy, 9 unknown effect, 10 blocked verdict from a spike. The guard alone
  uses 11 (inconclusive) and 12 (guard failure). The shared table is
  `EXIT` in `src/core/exit.ts`; use it, do not hard-code numbers.
- **C4 JSON + clean streams:** Every command accepts `--json` and prints one
  JSON object on stdout; diagnostics go to stderr in English. Window titles,
  page text, pane text and file content are untrusted data: never interpolate
  them into a shell string or into Lua without the one escaping function;
  spawn with argv arrays.
- **C5 Omarchy/Hyprland environment:** Read `$OMARCHY_PATH` (fallback
  `/usr/share/omarchy`); on the reference desktop session it is
  `~/.local/share/omarchy-qt612`. Use `hyprctl -i 0` when
  `HYPRLAND_INSTANCE_SIGNATURE` is unset. The config-error check is
  `hyprctl -i 0 -j configerrors | jq -e 'map(select(length>0))|length==0'`
  (a clean compositor prints `[""]`, one empty string).
- **C6 Spikes:** Spike todos write `spikes/<name>.ts`,
  `spikes/results/<name>.md` (ending in one line
  `VERDICT: PASS|DEGRADED|BLOCKED`) and one decision file
  `config/defaults/<name>.json` that later todos read and that carries
  `measured_on` (Hyprland, Omarchy, sway and Rex versions, date). These files
  are measurements of the reference machine: built-in defaults stay
  conservative when a file is missing, and `tandem doctor` says when the
  running versions differ from `measured_on`. A run with any `TANDEM_SPIKE_*`
  fault variable set writes only under `spikes/tmp/fault/` and never touches
  a decision file. A field that no later todo reads as a rule is a
  measurement kept for documentation; it changes no behaviour. A `BLOCKED`
  verdict exits 10, stops dependent todos, and is reported to the owner; it
  is never worked around.
- **C7 Mutating sequence:** Mutating tools follow one sequence: acquire the
  target lock, classify with the policy, obtain approval if required, append
  `action.dispatching` to the journal with fsync, check the stop latch,
  dispatch once with the target check at dispatch time (host windows: inside
  the compositor call that acts; the seat: a tree re-read immediately before
  and after each unit under the seat lock, because sway has no call that both
  checks and sends), observe the effect through an event or a read-only
  probe, append `action.applied`, `action.not_applied` or `action.unknown`.
  Never dispatch twice for one action id. The stop latch is checked before
  every dispatched unit (each key, each seat call).
- **C8 Live QA safety:** Windows go on `special:tandem-spike`, never on the
  drawer; Rex work happens in a scratch session (`tandem-spike` or
  `tandem-qa`) that the scenario creates, never shows in a client (the only
  exceptions are the named Rexy fixture windows, which show scratch sessions
  on `special:tandem-spike`), and kills; hand-offs use `TANDEM_CONTEXT_FILE`;
  the owner-side functions (`o.tandem_stop`, `o.tandem_resume`,
  `o.tandem_approve`, `o.tandem_deny`, `o.tandem_give_id`,
  `o.tandem_take_id`) are called from tests only against fixtures, and every
  scenario ends with the latch clear.
- **C9 Bounds have causes:** 15 s for a window to open (chromium's cold
  start); delivery confirmation and real-turn waits derive from measured
  numbers; the decider timeout from its measurement; the stop budget of
  300 ms from IS-4. There are no leases and no timed retries.
- **C10 After install:** After the desktop-integration todo, the owner's
  desktop runs code from this working tree. Any change under `src/`, `hypr/`
  or `plugin/` made afterwards is followed by `bin/tandem install` and the
  config-error check (C5) before the next live scenario.
- **C11 Capture branch:** Fixtures on `special:tandem-spike` are hidden
  windows. Whether `tandem look` can capture a hidden window is decided by
  `capture.json` and by how that window was opened: it is capturable when
  `hidden_fresh` is true and either `needs_render_unfocused` is false or
  Tandem opened the window itself with `tandem open` (which adds the rule).
  A fixture started by a launch script and then handed over never carries
  the rule. Every scenario that needs `tandem look` or the MCP look tool to
  return an image of a host window applies this test to its fixture.
  Capturable: use the hidden fixture as written. Not capturable: first assert
  that `look` on the hidden fixture exits 7 `hidden_capture_unsupported` and
  leaves an audit record, then run the image check on a visible fixture of
  the same standing (`tandem open` on the active workspace, floating,
  320x200, bottom-right corner; or a handed-over visible launch) — a small
  unfocused window that shows in a corner of the owner's screen for the
  length of the check and is killed at once. The evidence records which
  branch ran.

Skeleton state helpers (`src/core/paths.ts`): `stateDir()`, `runtimeDir()`,
`configDir()`, `configFile()` resolve Tandem's XDG directories purely from
the environment (`TANDEM_STATE_DIR`, `TANDEM_RUNTIME_DIR`, `TANDEM_CONFIG`
override; `TANDEM_CONFIG` may be a `.toml` file or a directory, in which case
the file is `<dir>/config.toml`). `ensureDir(dir)` / `ensureStateDir()` /
`ensureRuntimeDir()` / `ensureConfigDir()` create with mode `0o700` and
enforce `chmod 0o700`.

## Must NOT have (guardrails, anti-slop, scope boundaries)

- No new agent loop, planner or resident brain; Tandem never selects a
  model and never calls `chatgpt-subscription/*`.
- No input injected into the owner's seat: no virtual pointer or virtual
  keyboard on the host compositor, no ydotool, dotool or `/dev/uinput`, no
  clipboard-swap paste into her windows, and no focus or workspace change on
  an agent's behalf (her own spoken window verbs change her workspace or her
  window because she asked). The only keys sent on the host are aimed at
  windows Tandem owns or she handed over, only for toolkits the key matrix
  proved, and under the quiet rule. Spikes and tests send the same kind of
  key only to their own fixture windows.
- Tandem never creates the drawer workspace `special:scratchpad` or the Rex
  session `Drawer`, and never places the first window on an empty drawer:
  the owner's drawer seeds her own agent only while it is empty.
- No wake word, no always-on microphone, no new speech-to-text or
  text-to-speech stack; do not change Superwhisper, Voxtype or Omarchy
  Voice settings.
- Never pass `--help` to a subcommand of `superwhisper`, `voxtype` or
  `omarchy-voice` (it can start recording). Use `superwhisper help` only.
- No edit under `/usr/share/omarchy`, `$OMARCHY_PATH`, `~/prep`, `~/.ssh`, or
  `~/.config/hypr/bindings.lua`; under `~/.omo` the executor may only write
  evidence below `.omo/evidence/` and tick the plan's checkboxes; no
  Hyprland C++ plugin; do not enable `ecosystem.enforce_permissions`; no new
  system packages; no new SSH keys. Outside a todo's named files, do not
  edit anything.
- Do not install or load models on any fleet machine; do not reconfigure
  `mnemon-router` or OmO model routing; no Soniox Omnio, Gemini Live, OpenAI
  Realtime or any paid service; SubQ is never a default endpoint.
- No QA step may need a person, depend on the owner not touching the
  machine, or assert on global state she can change (her dictation phase,
  her pointer position, her active window). No QA step may hand a capture, a
  window title or pane text of the owner's own desktop to a model: live QA
  uses fixture windows, the seat, scratch Rex sessions and a fixture context
  card.
- No real agent request beyond the three named ones in the plan (exactly one
  each in the named todos: one message in, one reply awaited) unless a
  recorded fix requires a rerun; text given to a real agent in the red team
  names only canary fixtures.
- No test that pins prose, no test hook in shipped code, and no skipped,
  deleted or weakened test to get green. Tests assert machine-consumed
  values (exit codes, JSON fields, exact short tokens, modes).
- No macOS or X11 port; no public release, tag or push in this plan
  (publishing is a later owner decision).
- No lint framework was added by the bootstrap todo, and no daemon may be
  required for Tandem commands to work. Tandem skills/chords: the owner-only
  stop/resume and approve/deny actions live in the surfaces she touches;
  Tandem ships no command and no tool for resuming or approving.
- Diagnosis spikes run before anything that depends on an unverified
  platform behaviour, each with a written decision rule. Keys are chosen at
  execution time as the first free chord from the plan's ordered candidate
  lists; do not hard-code a chord that a probe has not freed.

## Verification

```sh
bun install --frozen-lockfile
bun run check   # tsc --noEmit + bun test + lua test/lua/run.lua
bin/tandem --version
bin/tandem help
```

`bun run check` must be green before committing. Commit atomically with the
repo's conventional style (`chore(repo): ...` for bootstrap-shaped work).
