# Tandem

Tandem is a tool layer for working with windows on an Omarchy/Hyprland
desktop: one TypeScript-on-Bun program that serves a CLI (`bin/tandem`) and
an MCP server (`tandem mcp`), so a coding agent can open, find, arrange,
inspect and hand back windows under strict ownership, approval and stop
rules. It is personal software built to be publishable: no host names,
account names or personal paths belong in source files.

This repository currently contains the CLI skeleton: dynamic command
discovery, the shared exit-code table, XDG path helpers, and the test
harnesses (Bun tests, a standalone Lua runner, and the command-double
convention under `test/shims/`). Commands such as `windows`, `open`,
`status` and `doctor` are added by later work as new files under
`src/commands/`; `src/cli.ts` does not need editing for that.

## Usage

```sh
bin/tandem help            # list commands
bin/tandem --version       # print the version (0.1.0)
bin/tandem version --json  # machine-readable output: {"ok":true,"version":"0.1.0"}
```

Every command accepts `--json` and prints one JSON object on stdout;
diagnostics go to stderr in English. Exit codes follow convention C3 in
`AGENTS.md` (0 ok, 1 failure, 2 usage, ...).

## Development

Bun is the only package manager used here (no npm/yarn/pnpm). The same
scripts also work under `vp run` where `vp` is installed.

```sh
bun install
bun run check   # typecheck (tsc --noEmit) + bun test + lua test/lua/run.lua
```

State, runtime and config locations follow XDG, with `TANDEM_STATE_DIR`,
`TANDEM_RUNTIME_DIR` and `TANDEM_CONFIG` overrides (see `src/core/paths.ts`).
See `AGENTS.md` for the conventions (C1-C11) and the must-not list that
every change in this repository follows.

MIT licensed; see `LICENSE`.
