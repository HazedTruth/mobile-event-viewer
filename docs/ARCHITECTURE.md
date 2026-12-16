# Architecture (v0.2)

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
  ticks both go through `Engine.dispatch(branch, input)` or `dispatchBatch(branch, inputs)`. A
  model computes events without mutating its input state. Only when a step succeeds are its
  events appended. A failing system therefore rolls back its entire tick.
* **Batches** make one durable append. They are atomic by default. With `{ atomic: false }`,
  the inputs before the failing one are committed and the failure is reported in `failed`.
  `runEcsTicks` (and `mev run`) commit ticks in chunks of 32 this way, so each tick is still
  all-or-nothing. Automatic snapshots are taken at every boundary inside a batch.
* **Copy-on-write (ECS).** A step makes a shallow copy of the entity map. An entity is copied
  (two levels deep) only when an event first touches it. `apply` replaces field values and never
  mutates them in place, so earlier states are never changed by later steps. A test checks this.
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
* Ticks never decrease along a lineage (`History.append` enforces this). That allows a tick
  index per branch (the last seq of each tick), so `{ tick }` is resolved by binary search
  instead of scanning. The index is built lazily and extended incrementally. A randomized test
  compares it with a linear scan.

## Reconstruction

`state(branch, N)` works like this:
1. Walk the branch lineage (root first). Each ancestor is visible only up to its child's `parentSeq`.
2. Take the latest snapshot at or before N anywhere in that lineage. Its sha256 checksum is verified.
3. Apply the lineage events after the snapshot through N. The result must end exactly at N.

`replayFromScratch` skips snapshots. Tests and `mev verify` check that both paths produce
identical states.

## Branches

`{ id, parentId, parentSeq }`. A branch's own events start at `parentSeq + 1` and are written
only to its own log, so parents are never touched. Restoring a point is a read-only
reconstruction. To continue from that point you fork a branch, which means history is never
rewritten.

## On-disk format (fs store)

```
<project>/project.json            { formatVersion, id, name, model, revision, definitions, config }
<project>/revisions/<rev>.json    archived definitions of every revision
<project>/branches.json           { branches: BranchMeta[] }
<project>/events/<branch>.jsonl   one EventRecord per line; last line of each batch has "commit": true
<project>/snapshots/<branch>/<seq>.json   line 1: {branchId, seq, tick, checksum}; line 2: state
```

The snapshot header line lets snapshots be listed without parsing their states. The stores
assume **a single writer process per project directory** and cache what they read (branch
metadata, snapshot lists, event logs).

* Whole-file writes are atomic: temp file, then fsync, then rename. Appends are a single
  write followed by fsync.
* On load, an unparsable line, a sequence gap, a missing trailing newline, or a batch without
  its commit marker raises `CorruptHistoryError`. Nothing is skipped silently.
* A failed append leaves the in-memory head unchanged, so the engine stays consistent with disk.
* `mev fsck` checks files without replaying them. `--repair` applies only safe fixes and keeps a
  backup: it truncates a log whose *only* damage is an incomplete trailing batch (the original is
  kept as `.bak-N`), and it moves unreadable or checksum-failing snapshots aside (`.corrupt`),
  since they are rebuilt from events. Damage in the middle of a log is reported, never repaired.
* The engine keeps at most 4 branch head states in memory, evicting the least recently used.

## Project bundles (export/import)

One JSON file: `{ format: "mev-project-bundle", formatVersion, project, branches, events, revisions }`.
Snapshots are not included; they are rebuilt on import. An import runs these checks entirely
in memory before anything is written: shape, definitions (every archived revision too), the
branch tree, per-event validation against **the revision the event was recorded under**, full
replay of every branch, and final state against current definitions.
`--new-id` (and `duplicate`) assign a fresh project id.

## Definition changes

`Engine.updateDefinitions` accepts a change only when the new definitions are valid **and**
the head state of every branch satisfies them. New fields read as their default. Removing or
retyping a field, or removing a component, is rejected while instances still use it; that will
need migrations (Roadmap G).

Each accepted change increments `project.revision` and archives the new definitions under
`revisions/`; the archive is written before `project.json`. Every event records the revision
(`rev`) it was produced under. Events from before v0.2 have no `rev` and are checked against
the current definitions.

## Errors

`ValidationError` (with `issues[]` paths), `ExecutionError` (system context), `CorruptHistoryError`,
`NotFoundError`, `ConflictError`. All extend `MevError`. The CLI prints the message and exits with 1.

## Performance

Measured with `npm run bench`. The numbers in `bench/baseline.json` come from the machine
recorded in its `meta`. Plan.md §8 targets that apply are checked in the output (command
< 50 ms, snapshot and restore < 2 s, import/export < 5 s).

Known costs at v0.2:
* **Every event is held in memory.** The fs store caches each log in full once it has been read
  (about 0.35 KB per event, so roughly 0.9 GB per 2.4M events). This is the main scalability
  limit; see the Roadmap.
* **A tick costs about 3.6 µs per entity** on Node 22 (about 7 µs on Node 20), split roughly
  evenly between the step and JSON serialization, plus about 2 ms of fsync per committed batch.
