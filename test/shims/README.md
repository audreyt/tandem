# Command doubles (shims)

Tests that need to control an external command (for example a compositor
CLI) do not call the real command. They put `test/shims/bin` first on
`PATH` so the name resolves to a small double owned by this directory.

## Convention

- `test/shims/bin/<command>` — executable doubles. A test prepends this
  directory to `PATH` for the child process only; nothing outside the test
  process sees the modified `PATH`.
- `$TANDEM_SHIM_LOG` — when set, each double appends one line per
  invocation (command name and argv) to this file, so a test can assert
  exactly what was called, and how many times.
- `$TANDEM_SHIM_SCRIPT` — points at a per-test script the double reads
  instead of its built-in behaviour (canned stdout, stderr, exit code).
- `$TANDEM_SHIM_ENV` — points at a file the double sources/reads for
  per-invocation settings such as the exit code to return.
- `test/shims/presets/` — named, reusable canned behaviours (for example a
  preset that makes a command fail with a given error). A test selects a
  preset through `$TANDEM_SHIM_SCRIPT` or `$TANDEM_SHIM_ENV` rather than
  growing a new double.

## Rules for doubles

- A double must be deterministic for a given script/env input: same input,
  same stdout, stderr and exit code. No sleeps, no timing dependence.
- A double never touches real Hyprland/Rex/systemd state; it only logs and
  emits canned output.
- Doubles are test-only. Production code under `src/` must never depend on
  a shim being present, and must spawn external commands with argv arrays
  (convention C4), never through a shell string.
