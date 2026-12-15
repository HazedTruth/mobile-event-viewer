# Expansion Roadmap

The v0.1 milestone covers Plan.md §9 phases 1–3 (project format, events, snapshots, replay,
branching, the ECS execution model) through a CLI. Each branch below can be used and tested
on its own. For each one, the roadmap lists **where it plugs in**, **the first increment**, and
**the acceptance test**, which is the Plan.md milestone turned into an automated test.

Suggested order: **0 → A → B → C/D → E → G → F → H**. Phase 0 and A make the MVP usable by
people. B and C/D show that the `ExecutionModel` contract holds for more than ECS, and they
should happen before any large UI investment.

---

## 0. Harden the MVP (next, small)

| Item | Why |
|---|---|
| Batch input (`dispatch(branch, inputs[])`) | Bulk setup costs ~7 ms/edit because every command clones the full state and fsyncs |
| Copy-on-write / per-entity cloning in `step` | Tick cost scales with total state, not with what changed |
| Tick→seq index (in-memory, rebuilt on open) | `resolveSeq({tick})` scans the lineage linearly |
| Definition versions recorded in history | Import currently checks old events against the *current* definitions (see ARCHITECTURE "Known MVP limitation") |
| `sde fsck --repair-tail` | Explicit, user-confirmed truncation of an incomplete trailing batch (today it is detected but not repaired) |
| Benchmark script for §8 metrics | Track 10k entities / 100k events / snapshot < 2 s in CI instead of by hand |

## A. Advanced simulation and debugging

* **Plugs into:** `History` (already supports arbitrary points, forks and diffs) and `StepResult.trace`.
* **First increment:** `Engine.stepSystem()` to run a single system at a time; a per-system
  trace stored *separately* from canonical history (diagnostic, prunable); breakpoints as
  `Expr` predicates checked after each system; `compare(branches[], tick)`.
* **Acceptance:** a 100-tick simulation. Inspect tick 25, fork at 25, change an input, run 75
  ticks, diff against the original, and confirm both histories are intact and that replaying
  each one equals uninterrupted execution.

## B. State machines (the second execution model)

* **Plugs into:** a new `src/models/state-machine/` implementing `ExecutionModel`, registered in
  `src/models/index.ts`. Reuses `FieldDef` for machine context. History, branches, bundles and
  the CLI's history/diff/verify commands work without changes.
* **First increment:** named states, transitions on events, guards (reuse the ECS `Expr`
  evaluator, extracted to `core/`), entry/exit actions. Timed, nested and parallel states come later.
* **Events:** `TransitionTaken { from, to, event }`, `TransitionRejected` (recorded as a `command`
  category with its reason, so history explains every attempt), `ContextSet`.
* **Acceptance:** an order lifecycle `Draft → Submitted → Paid → Completed` with cancellation and
  validation. Valid transitions succeed, invalid ones fail, the current state is correct, and the
  history explains every transition.
* **Architectural check:** this is the first proof of Branch H ("a new model without changing core
  contracts"). Any core change it needs should be made generic, not ECS-specific.

## C. Event sourcing

* **Plugs into:** `src/models/event-sourced/`, which has typed and **versioned** event definitions
  (`FieldDef` payloads) and per-aggregate streams (a stream = a key inside one branch's log at
  first). Reuses snapshots and replay as they are.
* **First increment:** event types with schemas, aggregates with apply-reducers declared
  structurally, an event inspector (`sde history --type`), and JSONL archive export.
* **Acceptance:** a bank account with `AccountCreated, MoneyDeposited(100), MoneyWithdrawn(25),
  MoneyDeposited(50)`. Balance 125, replay gives 125, an intermediate snapshot gives the
  intermediate balance, and replay from that snapshot gives 125.
* **Retention:** add archival of old segments (`events/<branch>.<n>.jsonl.archive`) once snapshots
  cover them. Pruning stays explicit and is refused if it would break a promised replay.

## D. CQRS and projections

* **Plugs into:** new `core/commands/` and `core/queries/`. Command handlers validate and emit
  events. Projections are pure folds over events into read models and can be rebuilt from
  history. This works with C or with a plain state model; event sourcing stays optional.
* **Acceptance:** account commands `CreateAccount / DepositMoney / WithdrawMoney`. Invalid
  withdrawals are rejected, successful commands emit events, queries don't modify state, and
  rebuilding projections gives identical read models.

## E. Interactive UI modeling (and the first real UI)

Two separate tracks:
1. **App shell (do this first):** a small HTTP API in `src/app/server.ts` (Node `http`, no
   framework) over `Engine`, plus a React mobile-first PWA in `src/frontend/`. Screens:
   projects, components, entities, systems, a run panel, and a **timeline scrubber** (state at any
   tick, branch tree, diff view). Playwright tests drive the §2.7 checklist. The WebSocket
   comes later, for live runs.
2. **UI as an execution model:** `src/models/ui/` with views, UI state, user events, bindings,
   conditional rendering and effects (effects are recorded as command events so replay stays
   deterministic).
* **Acceptance:** a login flow (`EmailChanged, PasswordChanged, LoginSubmitted, LoginSucceeded`)
  that reproduces the same UI state and rendered output from the initial state and that event sequence.

## F. Accounts and collaboration

* **Plugs into:** a server-side `ProjectStores` implementation (SQLite or Postgres), revision ids
  on `project.json` and branches, and optimistic concurrency. `History.append` already rejects
  stale heads with `ConflictError`; extend this to definitions.
* **Order:** auth, then ownership and permissions (read-only vs. edit), then sync with conflict
  detection, then revision history. Real-time co-editing comes only after that.
* **Acceptance:** two clients on one project. Both load it, read-only is enforced, changes sync,
  conflicting edits are detected rather than overwritten, and revisions can be inspected.

## G. Versioning and migrations

* **Plugs into:** `formatVersion` (in projects and bundles since v0.1) and `Engine.updateDefinitions`,
  which already rejects incompatible changes with a "requires a migration" message.
* **First increment:** `src/persistence/migrations/` with pure, ordered project-format migrations.
  Definition revisions get recorded as `metadata` events in history, so replay knows which
  schema applied when. Component migrations (rename field, change type with a transform) are
  emitted as ordinary mutation events on a new revision.
* **Acceptance:** a v1.0.0 project gains a component field, and an existing project migrates.
  State stays valid, the migration is reproducible, the previous revision is recoverable, and
  incompatible changes are reported. Semantic versioning is optional and goes on top.

## H. Additional execution models and backends

* **Storage:** a SQLite `ProjectStores` adapter (needs Node ≥ 22.5 for `node:sqlite`; the
  devcontainer is currently `node:20`, so bump the image or use `better-sqlite3`). It must pass
  the same integration suite as the fs store, so parameterize the tests by store factory.
* **Runtimes:** alternative ECS implementations (e.g. archetype/columnar storage for 100k+
  entities), external execution adapters, and opt-in sandboxed scripting for systems, which
  is explicitly out of the MVP.
* **Acceptance:** a new model or backend is added with no change to the `ExecutionModel`,
  `History` or storage interfaces, and the existing ECS suites stay green.

---

## Cross-cutting

* **Quality metrics (Plan.md §8):** deterministic-replay success rate (`sde verify` on every
  fixture), snapshot-restore success rate, import/export fidelity, test coverage
  (`node --test --experimental-test-coverage`), and the number of supported ops and transition types.
* **Shared test kit:** for every model, a contract test suite that checks that step equals
  replay, that step is deterministic, and that rollback on failure works.
* **Environment:** Plan.md assumes Node 22, but the container runs Node 20. Upgrade the
  devcontainer before H (SQLite) or E (if tooling requires it).
