# Stateful Development Environment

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
alias sde="node $PWD/dist/src/app/cli.js"
export SDE_PROJECT=/tmp/movement
sde init "Movement"
sde component add Position --fields '{"x":"number","y":"number"}'
sde component add Velocity --fields '{"dx":"number","dy":"number"}'
sde entity add --with Position='{"x":0,"y":0}' --with Velocity='{"dx":1,"dy":2}'
sde system add examples/movement-system.json
sde run --ticks 10
sde state                        # current state
sde history --limit 10           # what happened, and why (cause = input or system)
sde state --tick 0               # the initial state
sde branch create alt --tick 5   # alternative timeline from tick 5
sde set e1 Velocity.dx 0 --branch alt
sde run --ticks 5 --branch alt
sde diff main alt                # compare timelines (also main@5, main#12)
sde verify                       # snapshots + replay == full replay, on every branch
sde export /tmp/movement.json && sde import /tmp/movement.json /tmp/movement-copy
```

`sde help` lists every command. Add `--json` for machine-readable output.

## Layout

| Path | What |
|---|---|
| `src/core/` | Model-independent foundation: field types, events, `ExecutionModel` contract, `Engine`, `History`, project format and bundles |
| `src/models/ecs/` | ECS execution model: components, structured systems (no scripting), ticks |
| `src/persistence/` | Storage interfaces; in-memory and file (JSON/JSONL) implementations |
| `src/app/` | CLI and the §10 demo scenario |
| `tests/` | `node:test` suites (unit + integration, including a CLI end-to-end) |
| `docs/` | [Architecture](docs/ARCHITECTURE.md) and [Roadmap](docs/ROADMAP.md) |

Requirements: Node.js ≥ 20. The only dependencies are `typescript` and `@types/node`, both dev-only.
