# Front-door benchmark

Measured 2026-12-19 on Hyprland 0.57.2, Omarchy 4.6.0.r8994.gbffab22-1, sway 1.12
and Rex 1.0.1 by `bun run spikes/bench.ts`: the 60 rows of
`test/fixtures/utterances.tsv` (30 Traditional Chinese, 30 English; 40 instant, 20 hand-off), each one
`tandem say --dry-run --json` process. An instant decision is right only with the expected route; a hand-off
where one was expected is no error. Times are wall time per decision, process start included.

| Pass | Precision | Recall | p50 (ms) | p95 (ms) |
| --- | --- | --- | --- | --- |
| Decider off | 1.000 | 1.000 | 30.7 | 38.7 |
| Decider on | unreachable | - | - | - |

Decider: unreachable (http://127.0.0.1:11438/v1/systemone#host=127.0.0.1:18089: timeout).
Decision (`config/defaults/decider.json`): `{"enabled":false}`
