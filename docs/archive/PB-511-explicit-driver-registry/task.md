# PB-511 · Use one explicit driver registry and remove implicit harness defaults

- **Scope:** [Drivers](../../reference/05-drivers.md) and [Host](../../reference/02-host.md)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Previous order:** 10
- **Taken:** 2026-12-12

## Context

Two declaration formats and an implicit driver for missing names let a caller select an account without a launch decision. The owner has withdrawn the requirement to maintain the old selection API.

## Outcome criteria

- C1: The core registry and the public declarations expose one map with explicit driver IDs. An omitted or unknown ID cannot select a driver through a default or an inherited property.
- C2: New launches use the common role policy. Observation, recovery and Stop of an existing participant use its proven identity. Missing or contradictory evidence never authorizes an action.
- C3: All in-repository clients, examples and public types use the same contract. Another driver can join without a change to the common decision.

## Work to do

- Remove duplicate exports and fallback paths. Check the installed package, CLI help and diagnostics. Revisit adapters used only to preserve the superseded selection API.

## Out of scope

- Changing existing task files on disk, updating external consumers or publishing a release.

## Verification

- Check positive and negative launches, reordering and replacement of a driver, historical proof, missing identity and an unknown ID. Exercise both integration packages. Mutate the lookup, then run the repository gates.
