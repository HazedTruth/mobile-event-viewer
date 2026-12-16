# Mobile Event Viewer

Product Vision, MVP, Architecture & Expansion Roadmap

| | |
|---|---|
| **Document status** | Initial proposal |
| **Version** | 0.2 |
| **Last updated** | 2026-12-16 |
| **Primary language** | TypeScript |
| **Initial platform** | Responsive web application / mobile-first PWA |
| **Development environment** | Offline Linux container |

## Contents

- [Current status](#current-status)
- [1. Product vision](#1-product-vision)
- [2. Base MVP](#2-base-mvp)
- [3. Shared platform architecture](#3-shared-platform-architecture)
- [4. Expansion roadmap](#4-expansion-roadmap)
- [5. Event history and storage strategy](#5-event-history-and-storage-strategy)
- [6. Technical stack](#6-technical-stack)
- [7. Suggested source structure](#7-suggested-source-structure)
- [8. Engineering quality metrics](#8-engineering-quality-metrics)
- [9. Recommended development order](#9-recommended-development-order)
- [10. First technical proof of concept](#10-first-technical-proof-of-concept)
- [11. Explicitly out of scope for the base MVP](#11-explicitly-out-of-scope-for-the-base-mvp)
- [12. Long-term product definition](#12-long-term-product-definition)

## Current status

*Added in v0.2.* Where the project stands against the phases in [§9](#9-recommended-development-order).

| Phase | Deliverable | Status |
|---|---|---|
| 1 | Project format and event infrastructure | ✅ Done |
| 2 | Snapshots and replay | ✅ Done |
| 3 | ECS execution model | ✅ Done |
| 4 | ECS editing interface (**mobile app**) | ⬜ Not started (editing works from the CLI) |
| 5 | Timeline and historical inspection (**mobile app**) | 🟨 Core done (CLI only), UI not started |
| 6–10 | State machines through advanced versioning | ⬜ Not started |

- The [§10 proof of concept](#10-first-technical-proof-of-concept) is done: a CLI (`mev`) plus 56 automated tests.
- **The mobile UI is Phase 4 (ECS editing interface) and Phase 5 (timeline and historical inspection).** Together they complete the base MVP and come next, after the remaining hardening work (Phase 0 in the roadmap).
- Detail: [docs/ROADMAP.md](docs/ROADMAP.md) (plan per area) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) (how it is built).

## 1. Product vision

Build a mobile-first, extensible development environment for creating, executing, inspecting, and testing stateful systems.

The platform should allow users to define data, model behavior, execute state changes, and inspect the history of those changes.

The initial implementation will focus on Entity Component System (ECS) projects, but the architecture should support additional paradigms:

- Entity Component Systems.
- Finite state machines.
- Event-driven applications.
- Event sourcing and CQRS.
- Interactive UI and user events.
- Simulations and agent-based systems.
- Workflow and business process models.

The defining characteristic of the platform is that state changes are observable, reproducible, and historically inspectable.

### Core principles

- **Event-first:** Meaningful state changes are recorded.
- **Snapshot-backed:** Historical states can be reconstructed efficiently.
- **Deterministic:** Simulations can be reproduced from their inputs and definitions.
- **Branchable:** Users can explore alternative histories without destroying existing work.
- **Model-independent:** Different execution paradigms can coexist.
- **Portable:** Projects can be exported and imported.
- **Offline-capable:** Core functionality does not require internet access.
- **Extensible:** New execution models can be added without rewriting the foundation.

## 2. Base MVP

### Objective

Deliver a usable mobile-friendly ECS editor capable of creating projects, defining components and systems, executing deterministic simulations, and inspecting historical state.

The MVP should prove the underlying architecture before introducing more advanced execution paradigms.

### 2.1 Project management

**Capabilities:**

- Create a project.
- Open an existing project.
- Save project changes.
- Rename and duplicate projects.
- Import and export projects.
- Validate project structure.

**Acceptance criteria:**

- Projects can be created and reopened.
- Project data survives application restarts.
- Exporting and importing produces equivalent project definitions.
- Invalid project data produces actionable errors.
- Projects have stable identifiers.

### 2.2 Component definitions

**Capabilities:**

- Define components.
- Add, rename, and remove fields.
- Support number, integer, boolean, string, array, object, and vector types.
- Define default values.
- Validate component instances.

**Acceptance criteria:**

- Components can be created and edited.
- Invalid field values are rejected.
- Existing entities can be inspected by component type.
- Schema changes are validated against existing instances.

### 2.3 Entity management

**Capabilities:**

- Create and delete entities.
- Attach and detach components.
- Edit component instance values.
- Search and filter entities.

**Acceptance criteria:**

- Entities have stable identifiers.
- Component instances conform to their definitions.
- Changes are persisted.
- Entities can be inspected through a structured interface.

### 2.4 System definitions

Start with structured systems rather than arbitrary scripting.

**Supported operations:**

- Read component fields.
- Set component fields.
- Add and subtract values.
- Compare values.
- Conditional execution.
- Create and delete entities.
- Add and remove components.

**Acceptance criteria:**

- Systems can declare required components.
- Systems execute against matching entities.
- System execution order is explicit.
- Invalid references are detected.
- System failures are reported.

### 2.5 Simulation

**Capabilities:**

- Configure an initial state.
- Run one tick.
- Run exactly X ticks.
- Reset execution.
- Inspect resulting state.
- Save simulation results.

**Acceptance criteria:**

- A simulation can execute multiple ticks.
- Identical inputs and definitions produce identical results.
- Execution errors do not silently corrupt state.
- The resulting state can be inspected and saved.

### 2.6 Historical state

**Capabilities:**

- Record meaningful state changes.
- Create snapshots.
- Restore snapshots.
- Replay events after a snapshot.
- Inspect historical state.
- Compare two points in time.

**Acceptance criteria:**

- State can be reconstructed at a specified sequence number.
- Snapshot restoration produces the expected state.
- Event replay produces the same state as uninterrupted execution.
- Historical records are not modified in place.

### 2.7 MVP definition of done

A user can:

1. Create a project.
2. Define Position and Velocity components.
3. Create entities.
4. Attach components.
5. Define a MovementSystem.
6. Run a simulation for 10 ticks.
7. Inspect the resulting positions.
8. View the execution history.
9. Restore the initial snapshot.
10. Replay to an arbitrary historical point.
11. Create an alternative simulation branch.
12. Export and reopen the project.

This is the first complete product milestone.

## 3. Shared platform architecture

The platform should consist of a common execution foundation and independently implemented execution models.

### Shared primitives

- Project.
- Definitions.
- State containers.
- Events.
- Commands.
- Handlers.
- Transitions.
- Queries.
- Projections.
- Snapshots.
- Branches.
- Execution traces.

### Execution models

| Model | Concepts |
|---|---|
| **ECS** | Entities, components, systems, and ticks. |
| **State machines** | States, transitions, guards, and actions. |
| **Event-sourced applications** | Commands, domain events, aggregates, and replay. |
| **CQRS** | Separate write operations and read models. |
| **Interactive UI** | Views, user events, state, transitions, and effects. |

Each execution model should have its own semantics while using shared infrastructure where appropriate.

## 4. Expansion roadmap

Each expansion should be independently useful and independently testable.

### Branch A — Advanced simulation and debugging

**Goal:** Turn the basic simulator into a development and debugging environment.

**Capabilities:**

- Single-step execution.
- Arbitrary historical inspection.
- State diffs.
- System execution traces.
- Breakpoints.
- Replay.
- Alternative simulation branches.
- Multiple initial conditions.
- Simulation comparisons.

**Testable milestone:** Given a simulation with 100 ticks:

- Inspect state at tick 25.
- Restore tick 25.
- Change an input.
- Execute another 75 ticks.
- Compare the alternative result against the original.
- Preserve both histories.

**Success metric:** Historical reconstruction and deterministic replay produce identical results for equivalent execution inputs.

### Branch B — State machines

**Goal:** Support applications and workflows modeled as explicit state machines.

**Capabilities:**

- Named states.
- Transitions.
- Transition guards.
- Entry and exit actions.
- Timed transitions.
- Nested states.
- Parallel states.

**Testable milestone:** Create an order lifecycle:

`Draft → Submitted → Paid → Completed`

Include cancellation and validation rules.

Execute a sequence of events and verify that:

- Valid transitions succeed.
- Invalid transitions fail.
- The current state is correct.
- The execution history explains every transition.

**Success metric:** All defined state-machine test scenarios produce their expected states and histories.

### Branch C — Event sourcing

**Goal:** Make event history a first-class development and persistence capability.

**Capabilities:**

- Typed event definitions.
- Event streams.
- Event schema versions.
- Event ordering.
- Replay.
- Snapshots.
- Event inspection.
- Event archives.
- Branchable event histories.

**Testable milestone:** Create a bank account and process:

1. `AccountCreated`
2. `MoneyDeposited(100)`
3. `MoneyWithdrawn(25)`
4. `MoneyDeposited(50)`

**Verify:**

- Current balance is 125.
- Replay produces 125.
- Restoring an intermediate snapshot produces the correct intermediate balance.
- Replaying from that snapshot reproduces the final balance.

**Success metric:** Event replay and snapshot reconstruction are equivalent to uninterrupted execution.

> **Important distinction:** Immutable means records cannot be changed in place. It does not require retaining every record forever.
>
> Archival and explicit retention policies can reduce local storage requirements.

### Branch D — CQRS and projections

**Goal:** Support applications that separate state modification from state inspection.

**Capabilities:**

- Command definitions.
- Command handlers.
- Validation.
- Domain event generation.
- Query definitions.
- Read models.
- Projection rebuilding.

**Testable milestone:** Implement an account model with:

| Commands | Events | Queries |
|---|---|---|
| `CreateAccount` | `AccountCreated` | `GetBalance` |
| `DepositMoney` | `MoneyDeposited` | `GetTransactionHistory` |
| `WithdrawMoney` | `MoneyWithdrawn` | |

**Verify:**

- Invalid withdrawals are rejected.
- Successful commands produce events.
- Queries do not modify state.
- Rebuilding projections from history produces the same read models.

**Success metric:** All command, event, and projection scenarios pass automated tests.

> **Note:** CQRS should work independently of event sourcing. Event sourcing is an optional persistence strategy for individual models.

### Branch E — Interactive UI modeling

> *Added in v0.2:* This branch is about modeling UIs **as an execution model** (like the login flow below). The app's own mobile UI is **Phases 4–5** in [§9](#9-recommended-development-order), not this branch.

**Goal:** Make the platform capable of modeling interactive application behavior.

**Capabilities:**

- UI definitions.
- UI state.
- User events.
- Event bindings.
- Conditional rendering.
- Navigation.
- State transitions.
- Effects.
- Interactive previews.

**Testable milestone:** Build a login interface with:

- Email input.
- Password input.
- Submit button.
- Loading state.
- Success state.
- Error state.

Execute:

1. `EmailChanged`
2. `PasswordChanged`
3. `LoginSubmitted`
4. `LoginSucceeded`

**Verify:**

- Input changes update UI state.
- Submission triggers the correct command.
- Loading state is activated.
- Success updates authentication state.
- The interface renders the correct resulting state.

**Success metric:** The entire interaction can be reproduced from a defined initial state and event sequence.

> **Future possibility:** Export modeled interfaces as functional web or mobile applications.

### Branch F — Accounts and collaboration

**Goal:** Enable projects to be shared and developed by multiple people.

**Capabilities:**

- Authentication.
- Cloud project storage.
- Project ownership.
- Invitations.
- Read-only access.
- Editing permissions.
- Synchronization.
- Revision history.
- Conflict detection.
- Collaborative editing.

**Testable milestone:** Two separate clients access the same project.

**Verify:**

- Both clients can load the project.
- Read-only permissions are enforced.
- Changes made by one client synchronize to the other.
- Conflicting edits are detected.
- Historical revisions remain inspectable.

**Success metric:** Two clients can collaborate without silently overwriting each other's changes.

> Introduce real-time collaborative editing only after reliable synchronization and revision management exist.

### Branch G — Advanced versioning and migrations

**Goal:** Make project evolution safe and manageable.

**Capabilities:**

- Project revisions.
- Definition versions.
- Event schema versions.
- Component migrations.
- System migrations.
- Semantic versioning.
- Compatibility validation.

**Testable milestone:** Create a project at version 1.0.0, add a component field, and migrate an existing project.

**Verify:**

- Existing state remains valid.
- The migration is reproducible.
- The previous revision remains recoverable.
- Incompatible changes are reported.

**Success metric:** Project upgrades and rollbacks preserve data integrity.

> Semantic versioning is optional and should follow revision history and migrations.

### Branch H — Additional execution models and backends

**Goal:** Make the platform extensible beyond its original ECS implementation.

**Potential capabilities:**

- Additional ECS implementations.
- Custom simulation runtimes.
- Scripting.
- External execution adapters.
- Domain-specific engines.

**Testable milestone:** Implement a second execution model using the shared project and history infrastructure.

**Verify:**

- The model can define and execute its own operations.
- Events and snapshots are persisted.
- State can be inspected and reconstructed.
- Existing ECS functionality remains unaffected.

**Success metric:** A new execution model can be introduced without changing the core persistence and project management contracts.

## 5. Event history and storage strategy

The preferred architecture is snapshot-backed immutable event history.

### Reconstruction

State at sequence N is calculated from:

1. The latest valid snapshot at or before N.
2. All applicable events after that snapshot through N.

### Storage layers

> *Added in v0.2:* The MVP currently stores everything as JSON/JSONL files behind storage interfaces. SQLite is planned as an additional storage adapter.

| Format | Holds |
|---|---|
| **SQLite** | Project metadata, event indexes, snapshots, branch metadata, revision information. |
| **JSON** | Project definitions, configuration, portable state representations. |
| **JSONL** | Event archives, debugging exports, interchange formats. |

### Event categories

- Project events.
- Domain events.
- Command records.
- Execution events.
- State mutation records.
- Metadata events.

### Storage retention

Suggested initial experimental budget: **256 MB of active history per project.**

**Policies:**

- Snapshot periodically.
- Archive old event segments.
- Retain important project and domain history.
- Apply configurable retention to high-volume simulation traces.
- Make irreversible history pruning explicit.
- Never silently remove history needed for a promised replay capability.

Diagnostic traces should be separate from canonical state history.

High-frequency internal operations do not all need permanent event records.

### Branching

Branches should contain:

- Branch identifier.
- Parent branch.
- Parent sequence.
- New events.
- Branch-specific snapshots.
- Metadata.

Creating an alternative execution should not modify the original history.

## 6. Technical stack

The development environment is a Linux container with no internet, GPU, Docker, or sound.

### Available resources

| Resource | Details |
|---|---|
| CPU | 4 cores |
| Memory | 16 GB RAM |
| Disk | More than 200 GB free |
| Runtime | Node.js 22, npm, TypeScript support through npm |
| Databases | SQLite, PostgreSQL, MariaDB, Redis |
| Tools | Git, Chrome, Playwright |

### Recommended stack

| Layer | Technology |
|---|---|
| Language | TypeScript |
| Runtime | Node.js 22 |
| Frontend | React |
| Styling | CSS |
| Backend | Node.js |
| API | HTTP, later WebSocket |
| Persistence | SQLite *(MVP currently uses JSON/JSONL files; see §5)* |
| Project interchange | JSON |
| Event archives | JSONL |
| Testing | Node test runner |
| UI testing | Playwright |
| Build | npm and TypeScript compiler |
| Version control | Git |

Keep the core execution engine independent of React and the persistence implementation.

Avoid unnecessary dependencies, especially packages that may not be present in the offline npm mirror.

The application should work without a network connection.

## 7. Suggested source structure

```text
src/
├── app/
│   ├── server.ts
│   └── api/
│
├── core/
│   ├── project/
│   ├── definitions/
│   ├── state/
│   ├── events/
│   ├── commands/
│   ├── queries/
│   ├── execution/
│   └── history/
│
├── models/
│   ├── ecs/
│   ├── state-machine/
│   ├── event-sourced/
│   └── ui/
│
├── persistence/
│   ├── event-store/
│   ├── snapshot-store/
│   ├── project-store/
│   └── migrations/
│
├── frontend/
│   ├── projects/
│   ├── components/
│   ├── entities/
│   ├── systems/
│   ├── state-machines/
│   ├── event-inspector/
│   ├── timeline/
│   └── simulation/
│
└── tests/
    ├── unit/
    ├── integration/
    └── fixtures/
```

This is an initial organizational proposal. It should evolve as domain boundaries become clearer.

## 8. Engineering quality metrics

Use measurable metrics to assess progress.

| Metric | Initial target |
|---|---|
| Entities per test project | 10,000 |
| Events per simulation | 100,000 |
| Snapshot creation | Under 2 seconds |
| Snapshot restoration | Under 2 seconds |
| Typical local command processing | Under 50 ms |
| Local UI response | Under 100 ms |
| Initial active history budget | 256 MB |
| Project import/export | Under 5 seconds for a modest project |

These are targets to benchmark, not guaranteed performance figures.

**Additional quality metrics:**

- Deterministic replay success rate.
- Snapshot restoration success rate.
- Automated test coverage.
- Project import/export fidelity.
- Number of supported system operations.
- Number of supported transition types.
- Number of concurrent collaborators.
- Number of execution models.

## 9. Recommended development order

| Phase | Deliverable | Priority | Status *(v0.2)* |
|---|---|---|---|
| 1 | Project format and event infrastructure | Essential | ✅ Done |
| 2 | Snapshots and replay | Essential | ✅ Done |
| 3 | ECS execution model | Essential | ✅ Done |
| 4 | ECS editing interface | Essential | ⬜ Not started |
| 5 | Timeline and historical inspection | Essential | 🟨 Core done, UI not started |
| 6 | State machines | High | ⬜ |
| 7 | Event sourcing and CQRS | High | ⬜ |
| 8 | UI modeling | High | ⬜ |
| 9 | Accounts and collaboration | Later | ⬜ |
| 10 | Advanced versioning and adapters | Later | ⬜ |

> *Added in v0.2:* **Phases 4–5 are the mobile-first app (the PWA).** They complete the base MVP and come next after Phase 0 hardening (see [docs/ROADMAP.md](docs/ROADMAP.md)).

The first milestone should be a command-line proof of concept, not a fully developed mobile application.

Prove that projects, events, snapshots, replay, and branching work before building the complete interface.

## 10. First technical proof of concept

Implement a small deterministic ECS simulation.

**Scenario:**

1. Define Position.
2. Define Velocity.
3. Create a Player entity.
4. Create MovementSystem.
5. Run 10 ticks.
6. Record events.
7. Create a snapshot.
8. Run another 10 ticks.
9. Restore the earlier snapshot.
10. Replay to tick 15.
11. Create an alternative branch.
12. Change velocity.
13. Execute the alternative branch.
14. Compare the results.

**Automated tests should verify:**

- Identical inputs produce identical results.
- Event replay matches uninterrupted execution.
- Snapshot restoration produces the expected state.
- Branches do not mutate their parent.
- Alternative branches can produce different results.
- Export and import preserve project definitions.
- Storage failures do not silently corrupt canonical history.

This is the first major architectural proof.

## 11. Explicitly out of scope for the base MVP

To keep the initial project achievable:

- No user authentication.
- No cloud storage.
- No real-time collaboration.
- No arbitrary scripting.
- No multiple execution backends.
- No mandatory semantic versioning.
- No distributed event infrastructure.
- No complex visual UI builder.
- No external game engine integration.

These are expansion opportunities, not MVP prerequisites.

## 12. Long-term product definition

The long-term product is a structured development environment for stateful systems.

It combines:

- Data modeling.
- Behavioral modeling.
- Event processing.
- Simulation.
- Historical inspection.
- Deterministic replay.
- Visual debugging.
- Testing.
- Collaboration.

ECS is the first execution model, not the limit of the platform.

The product should eventually allow someone to define an interactive application, a game simulation, or an event-driven business workflow using the same underlying project, history, and execution infrastructure.

> **The central product promise:** Define a system, execute it, inspect exactly what happened, travel through its history, and experiment with alternative outcomes.
