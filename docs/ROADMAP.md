# Expansion Roadmap

The v0.1–v0.2 milestones cover Plan.md §9 phases 1–3 (project format, events, snapshots, replay,
branching, the ECS execution model) through a CLI. Each branch below can be used and tested
on its own. For each one, the roadmap lists **where it plugs in**, **the first increment**, and
**the acceptance test**, which is the Plan.md milestone turned into an automated test.

Suggested order: **0 → Phases 4–5 (mobile app) → A → B → C/D → E → G → F → H**, matching
Plan.md §9. Phase 0 finishes hardening the core. Phases 4–5 are the mobile-first app, which
completes the base MVP. A deepens debugging on top of the app's timeline. B and C/D show that the
`ExecutionModel` contract holds for more than ECS.

---

## 0. Harden the MVP

**Done in v0.2:**

| Item | Result (`npm run bench` against the v0.1 baseline) |
|---|---|
| Batch input (`dispatchBatch`, `mev batch`, `entity add --count`, chunked `run`) | Bulk creates now take 0.2 ms each, down from 2.6 ms each as separate commands |
| Copy-on-write in the ECS step | Commands at 10k entities: 12 ms → 3.8 ms (−68%); tick@10k: 139 → 71 ms (−49%) |
| Tick→seq index and seq-range reads | Restoring an arbitrary tick at 130k events: 67 → 28 ms |
| Snapshot header line and cached branch/snapshot metadata | Snapshot creation: 95 → 51 ms |
| Bounded head cache (LRU, 4 branches) | Memory no longer grows with every branch touched |
| Definition revisions recorded with history (`rev` on every event, `revisions/`) | Imports check each event against its own revision |
| `mev fsck [--repair]` | Safe tail truncation (with backup) and quarantine of corrupt snapshots |
| Store contract test suite (memory + fs) | Future stores (SQLite) must pass the same suite |
| Out-of-band benchmark runner (`bench/`) | Baseline comparison and regression flagging |

**Still open (next):**

| Item | Why |
|---|---|
| Bounded event cache / segmented logs | The fs store holds every event it has read in memory (~0.9 GB for 2.4M events). Read log segments on demand, keep a tick→byte-offset index, and archive old segments that snapshots cover (also needed for C's retention) |
| Cheaper event encoding | JSON serialization is about half of a tick's cost. Consider omitting `previous` from simulation `FieldSet` events, or a compact per-tick batch record |
| Benchmarks for multi-branch memory | Add a scenario that tracks peak heap across many branches and long runs, and gate on it |

## Phases 4–5 — Mobile app (MVP UI)

Plan.md §9 Phase 4 (ECS editing interface) and Phase 5 (timeline and historical inspection).
This is the mobile-first PWA that completes the base MVP (Plan.md §2: "a usable mobile-friendly
ECS editor"). Everything it needs already exists in the core and is exercised by the CLI.

* **Plugs into:** `Engine` (dispatch, batches, `state` at any point, `fork`, `updateDefinitions`),
  `History` (ticks, branches, snapshots) and `diffJson`, the same calls `src/app/cli.ts` makes.
* **First increment:**
  * A small HTTP API in `src/app/server.ts` (Node `http`, no framework) over `Engine`.
  * A React mobile-first PWA in `src/frontend/`. Screens: projects, components, entities,
    systems, a run panel, and a **timeline scrubber** (state at any tick, branch tree, diff view).
  * The WebSocket comes later, for live runs.
* **Open decisions:** scope of the first release (viewer + run, or full editor), where the
  engine runs (local server or in-browser with an IndexedDB store), and frontend tooling.
* **Acceptance:** Playwright tests at a phone-sized viewport drive the Plan.md §2.7 checklist end
  to end, and UI interactions respond in under 100 ms (Plan.md §8).

## A. Advanced simulation and debugging

* **Plugs into:** `History` (already supports arbitrary points, forks and diffs) and `StepResult.trace`.
  The Phase 5 timeline already shows state at any tick, branches and diffs; A adds the deeper
  debugging on top (single-step, traces, breakpoints, multi-branch comparison).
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
  structurally, an event inspector (`mev history --type`), and JSONL archive export.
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

## E. Interactive UI modeling

This branch is about modeling UIs **as an execution model**. The app's own mobile UI is
[Phases 4–5](#phases-45--mobile-app-mvp-ui), not this branch.

* **Plugs into:** a new `src/models/ui/` implementing `ExecutionModel`, with views, UI state, user
  events, bindings, conditional rendering and effects (effects are recorded as command events so
  replay stays deterministic). Previews render inside the Phase 4–5 app.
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
* **Already in place (v0.2):** definition revisions are archived (`revisions/<rev>.json`),
  every event records its `rev`, and bundles carry all revisions.
* **First increment:** `src/persistence/migrations/` with pure, ordered project-format
  migrations. Component migrations (rename a field, change a type with a transform) become a
  new revision plus ordinary mutation events that rewrite the existing instances on each branch.
* **Acceptance:** a v1.0.0 project gains a component field, and an existing project migrates.
  State stays valid, the migration is reproducible, the previous revision is recoverable, and
  incompatible changes are reported. Semantic versioning is optional and goes on top.

## H. Additional execution models and backends

* **Storage:** a SQLite `ProjectStores` adapter using the built-in `node:sqlite`
  (available now that the project targets Node ≥ 22.5; still flagged experimental in Node 22,
  so keep it behind the `ProjectStores` interface). It must pass
  the same integration suite as the fs store, so parameterize the tests by store factory.
* **Runtimes:** alternative ECS implementations (e.g. archetype/columnar storage for 100k+
  entities), external execution adapters, and opt-in sandboxed scripting for systems, which
  is explicitly out of the MVP.
* **Acceptance:** a new model or backend is added with no change to the `ExecutionModel`,
  `History` or storage interfaces, and the existing ECS suites stay green.

---

## Cross-cutting

* **Quality metrics (Plan.md §8):** deterministic-replay success rate (`mev verify` on every
  fixture), snapshot-restore success rate, import/export fidelity, test coverage
  (`node --test --experimental-test-coverage`), and the number of supported ops and transition types.
* **Shared test kit:** for every model, a contract test suite that checks that step equals
  replay, that step is deterministic, and that rollback on failure works.
* **Environment:** done. The devcontainer, `engines`, `@types/node` and the TS target are on
  Node 22, matching Plan.md. The benchmark baseline was re-recorded on Node 22.
