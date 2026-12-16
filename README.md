# Mobile Event Viewer

Define a system, execute it, inspect exactly what happened, travel through its history, and
experiment with alternative outcomes. See [Plan.md](Plan.md) for the product vision.

This is the **first milestone**: a core library and CLI that prove the architecture
(projects → events → snapshots → replay → branches), using an Entity Component System as the
first execution model. There is no UI yet. See [docs/ROADMAP.md](docs/ROADMAP.md).

## Quickstart

```bash
npm install
npm test            # build + all unit/integration tests
npm run demo        # Plan.md §10 proof of concept, end to end

# Walk through the MVP by hand
alias mev="node $PWD/dist/src/app/cli.js"
export MEV_PROJECT=/tmp/movement
mev init "Movement"
mev component add Position --fields '{"x":"number","y":"number"}'
mev component add Velocity --fields '{"dx":"number","dy":"number"}'
mev entity add --with Position='{"x":0,"y":0}' --with Velocity='{"dx":1,"dy":2}'
mev system add examples/movement-system.json
mev run --ticks 10
mev state                        # current state
mev history --limit 10           # what happened, and why (cause = input or system)
mev state --tick 0               # the initial state
mev branch create alt --tick 5   # alternative timeline from tick 5
mev set e1 Velocity.dx 0 --branch alt
mev run --ticks 5 --branch alt
mev diff main alt                # compare timelines (also main@5, main#12)
mev verify                       # snapshots + replay == full replay, on every branch
mev export /tmp/movement.json && mev import /tmp/movement.json /tmp/movement-copy
```

`mev help` lists every command. Add `--json` for machine-readable output. Other useful commands:
`mev entity add --count 1000 …` (bulk, one commit), `mev batch inputs.jsonl` (apply many inputs
atomically), and `mev fsck [--repair]` (file-level check and safe repair).

## Performance benchmarks

These are separate from build and test. Run them when you want to know whether a change made
things faster or slower:

```bash
npm run bench                          # all scenarios, compared with bench/baseline.json
npm run bench -- --list                # scenario names and descriptions
npm run bench -- --filter tick         # subset
npm run bench -- --save-baseline       # accept current numbers as the new baseline
npm run bench -- --fail-on-regression  # exit 1 if any median is >15% slower (--threshold 0.1)
```

Each run is saved to `bench/results/` (gitignored), so any earlier run can be passed as
`--baseline <file>`. Numbers depend on the machine. The committed `bench/baseline.json` comes
from the machine recorded in its `meta`, so re-baseline on your own machine before comparing.
Scenarios live in `bench/scenarios.ts`. Their names are the comparison keys, so don't rename them.

## Layout

| Path | What |
|---|---|
| `src/core/` | Model-independent foundation: field types, events, `ExecutionModel` contract, `Engine`, `History`, project format and bundles |
| `src/models/ecs/` | ECS execution model: components, structured systems (no scripting), ticks |
| `src/persistence/` | Storage interfaces; in-memory and file (JSON/JSONL) implementations |
| `src/app/` | CLI and the §10 demo scenario |
| `tests/` | `node:test` suites (unit + integration, a store contract suite, a CLI end-to-end) |
| `bench/` | Out-of-band performance benchmarks and the committed baseline |
| `docs/` | [Architecture](docs/ARCHITECTURE.md) and [Roadmap](docs/ROADMAP.md) |

Requirements: Node.js ≥ 22.5 (the devcontainer uses `node:22`). The only dependencies are `typescript` and `@types/node`, both dev-only.

## License

[MIT](LICENSE)
