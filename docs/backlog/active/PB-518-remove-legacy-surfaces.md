# PB-518 · Remove obsolete compatibility paths and versioned code names

- **Scope:** [Protocol](../../reference/04-protocol.md)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Previous order:** 30
- **Taken:** 2026-12-12

## Context

The sole bus implementation uses versioned names throughout code and tests. Some compatibility paths interpret records from previous implementations. Other similarly named paths serve current launches and must continue to work.

## Outcome criteria

- C1: Use one API without version suffixes, transitional aliases or obsolete compatibility paths. Move source, tests, test data and published schema paths away from v1 naming. Keep format identifiers, references, wire versions and external protocol values intact.
- C2: Reject unsupported or ambiguous historical state without adopting a session, guessing an owner, mutating data or deleting a worktree. Current launches, recovery, delivery and cleanup remain functional.
- C3: Freshly compiled and packed consumers resolve the new names and paths. No stale build artifact is required. Separately list the breaking changes for external consumers.

## Work to do

- Inventory retained and removed behaviours by current callers and writers. Update references, schemas, identifiers in code, fixtures, package checks and corresponding documentation. Keep protective refusals and current driver functions regardless of their old names.

## Out of scope

- Changing supported data versions or external protocols, migrating user data, editing external consumers or changing model selection policy.

## Verification

- Prove current writes and reads, negative and ambiguous cases, fresh compilation, packaged imports, schema reference resolution and affected integration checks. Probe committed changes. The owner reserved the full run for the assembled branch.
