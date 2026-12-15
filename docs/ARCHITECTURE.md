# Architecture (v0.1)

## Layers

```
app/ (CLI, later HTTP + PWA)
  └── core/execution/Engine ── one opened project: definitions + model + history
        ├── ExecutionModel  (models/ecs today; state machines, event-sourced, UI later)
        ├── History         (append, reconstruct, snapshot, fork; model-independent)
        └── persistence/    (ProjectStore, EventStore, SnapshotStore, BranchStore)
              ├── memory/   tests, ephemeral sessions
              └── fs/       project dir: project.json, branches.json, events/*.jsonl, snapshots/
```

The core has no React or storage dependency. Everything is reached through interfaces in
`src/persistence/types.ts` and `src/core/execution/model.ts`.

## The ExecutionModel contract

```ts
interface ExecutionModel<Def, State, Input> {
  id: string;                                         // stored in project.json ("ecs")
  validateDefinitions(def): Issue[];
  validateState(def, state): Issue[];                 // definition-change compatibility, import
  validateEvent(def, event): Issue[];                 // import
  initialState(def): State;
  step(def, state, input): { events, state, trace? }; // pure, deterministic, throws on failure
  apply(state, event): void;                          // replay; mutates in place
  clockOf(state): number;                             // logical time (ECS: ticks)
}
```

* **Every change is an input → events.** User edits (create entity, set field) and simulation
  ticks both go through `Engine.dispatch(branch, input)`. A model computes events on a private
  copy of the state. Only when the whole step succeeds are the events appended. A failing
  system therefore rolls back its entire tick.
* **Replay uses recorded mutations, not re-execution.** ECS events are field-level state changes
  (`FieldSet`, `ComponentAdded`, …) with a `cause` (`input` or the system name). Reconstruction
  does not depend on the current system definitions, so editing a system never rewrites the past.
* **Determinism.** The engine never uses `Date` or `Math.random`. Entities are processed in
  numeric id order and systems in explicit `order`. Entity ids come from a counter that lives
  in the state.

## Events, ticks and positions

* `seq` is 1-based and contiguous along a branch lineage. Seq 0 is the model's initial state.
* `tick` on an event is the tick it belongs to. Setup edits are tick 0, and all events of tick
  N's execution carry N. **State at tick T** is every event with `tick <= T`, including edits
  made at tick T after it completed.
* A history point is `head`, `{ seq }` or `{ tick }`. On the CLI these are written
  `main`, `main#15` and `main@20`.

## Reconstruction

`state(branch, N)` works like this:
1. Walk the branch lineage (root first). Each ancestor is visible only up to its child's `parentSeq`.
2. Take the latest snapshot at or before N anywhere in that lineage. Its sha256 checksum is verified.
3. Apply the lineage events after the snapshot through N. The result must end exactly at N.

`replayFromScratch` skips snapshots. Tests and `sde verify` check that both paths produce
identical states.

## Branches

`{ id, parentId, parentSeq }`. A branch's own events start at `parentSeq + 1` and are written
only to its own log, so parents are never touched. Restoring a point is a read-only
reconstruction. To continue from that point you fork a branch, which means history is never
rewritten.

## On-disk format (fs store)

```
<project>/project.json            { formatVersion, id, name, model, definitions, config }
<project>/branches.json           { branches: BranchMeta[] }
<project>/events/<branch>.jsonl   one EventRecord per line; last line of each batch has "commit": true
<project>/snapshots/<branch>/<seq>.json
```

* Whole-file writes are atomic: temp file, then fsync, then rename. Appends are a single
  write followed by fsync.
* On load, an unparsable line, a sequence gap, a missing trailing newline, or a batch without
  its commit marker raises `CorruptHistoryError`. Nothing is skipped silently.
* A failed append leaves the in-memory head unchanged, so the engine stays consistent with disk.

## Project bundles (export/import)

One JSON file: `{ format: "sde-project-bundle", formatVersion, project, branches, events }`.
Snapshots are not included; they are rebuilt on import. An import runs these checks entirely
in memory before anything is written: shape, definitions, the branch tree, per-event
validation, full replay of every branch, and final state against definitions.
`--new-id` (and `duplicate`) assign a fresh project id.

## Definition changes

`Engine.updateDefinitions` accepts a change only when the new definitions are valid **and**
the head state of every branch satisfies them. New fields read as their default. Removing or
retyping a field, or removing a component, is rejected while instances still use it; that will
need migrations (Roadmap G).

Known MVP limitation: definitions are not yet versioned alongside history. Bundle import checks
historic events against the *current* definitions.

## Errors

`ValidationError` (with `issues[]` paths), `ExecutionError` (system context), `CorruptHistoryError`,
`NotFoundError`, `ConflictError`. All extend `SdeError`. The CLI prints the message and exits with 1.

## Measured (v0.1, fs store, 4-core container)

| Plan.md §8 metric | Target | Measured |
|---|---|---|
| Local command at 10k entities | < 50 ms | ~14 ms |
| Tick, 10k entities (20k events) | — | ~67 ms |
| Snapshot creation (10k entities) | < 2 s | ~0.1 s |
| Reopen + restore (130k events in log) | < 2 s | ~0.2 s |
| Bulk setup (10k single edits) | — | ~7 ms/edit (full-state clone + fsync per command), see Roadmap |
