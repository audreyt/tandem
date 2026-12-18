# Command doubles (shims)

Tests that need to control an external command (for example a compositor
CLI) do not call the real command. They put `test/shims/bin` first on
`PATH` so the name resolves to a small double owned by this directory.

## Layout

- `test/shims/shim.ts` — the one double. Every name below is a two-line
  `sh` wrapper that sets `TANDEM_SHIM_NAME` to its own file name and execs
  `shim.ts`. (Bun resolves a symlinked script to its target, so a symlink
  named `rex` could not tell the double which command it is playing.)
- `test/shims/bin/<command>` — the doubles: `rex`, `sway`, `swaymsg`,
  `grim`, `wtype`, `pw-record`, `superwhisper`, `voxtype`, `omarchy`,
  `omarchy-voice`, `omarchy-shell`, `ssh`, `systemctl`. A test prepends this
  directory to `PATH` for the child process only; nothing outside the test
  process sees the modified `PATH`.
- `test/shims/presets/<name>/` — a reusable canned behaviour: wrappers for
  the commands it concerns plus a `script.json`. A preset wrapper uses its
  own `script.json` unless `TANDEM_SHIM_SCRIPT` is set. Prepend the preset
  directory to `PATH`, ahead of `test/shims/bin` if both are used.
  - `no-rex` — `rex` is unavailable (exit 127).
  - `no-stt` — `superwhisper` and `voxtype` are unavailable (exit 127);
    `pw-record` is doubled with `until_signal` (it blocks until SIGINT or
    SIGTERM, then exits 0), so no real microphone is ever opened.
  - `voice-ready` — `omarchy-voice doctor --json` (and `omarchy voice doctor
    --json`) reports the real doctor schema (`runtime_dir`, `voice_model`,
    `audio`, `brain`, `speech_ready`, `brain_ready`, `ready`) with
    `speech_ready`, `brain_ready` and `ready` all true, and exits 0; `say`
    succeeds.
  - `voice-not-ready` — the same call reports the same schema with
    `speech_ready` and `ready` false (`brain_ready` still true), and exits 1.

## Environment

- `TANDEM_SHIM_LOG` — when set, each call appends one JSON line
  `{"cmd", "argv", "env", "matched"}` to this file, so a test can assert
  exactly what was called, and how many times.
- `TANDEM_SHIM_ENV` — names of environment variables to record in the `env`
  field of each log line, separated by `,` or `:`. A named variable that is
  unset is recorded as `null`.
- `TANDEM_SHIM_SCRIPT` — a JSON file holding an array of rules. The first
  rule whose `match` fits the call answers it:

  ```json
  [
    { "match": ["rex", "ls", "--json"], "stdout": "{\"sessions\":[]}\n" },
    { "match": ["pw-record", "*"], "stdout": "recording\n", "until_signal": true },
    { "match": "^ssh .*uptime$", "stderr": "unreachable\n", "exit": 255 }
  ]
  ```

  - `match` as an array is a prefix of the command name followed by its
    arguments; `"*"` stands for any one argument. `["rex"]` fits every `rex`
    call, `["rex", "ls"]` fits `rex ls` and `rex ls --json`.
  - `match` as a string is a regular expression tested against the command
    name and arguments joined by single spaces.
  - `stdout`, `stderr` (default empty) are written as given; `exit`
    (default 0) is the exit status.
  - `until_signal: true` writes the output, then stays alive until `SIGINT`
    or `SIGTERM` and exits with `exit`. It is how a long-running command
    (a recorder, a server) is doubled: the test waits for the output, does
    its work, then signals.

## Exit statuses of the double itself

- `127` — no rule matched the call (also when no script is set). The call
  is still logged, with `"matched": false`.
- `126` — the double cannot run as configured: `TANDEM_SHIM_NAME` is unset,
  or the script is missing, is not JSON, or holds a malformed rule.

## Rules for doubles

- A double is deterministic for a given script: same input, same stdout,
  stderr and exit status. There is no delay option and there never will be
  one; a test that needs a command to "take a while" uses `until_signal`
  and decides itself when the command ends.
- A double never touches real Hyprland/Rex/systemd state; it only logs and
  emits canned output.
- Doubles are test-only. Production code under `src/` must never depend on
  a shim being present, and must spawn external commands with argv arrays
  (convention C4), never through a shell string.
