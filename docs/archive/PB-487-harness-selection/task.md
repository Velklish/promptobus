# PB-487 · Select a launch harness without a preferred driver

- **Scope:** [Host](../../reference/02-host.md)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Previous order:** 10
- **Taken:** 2026-12-12

## Context

Implicit launches can select a different client when registry order or the host declaration changes.

## Outcome criteria

- C1: New launches intersect enabled drivers and role capabilities before accepting an explicit choice, route or sole candidate.
- C2: Invalid, conflicting and ambiguous choices refuse before writes, including pending recovery. Preview never prompts.
- C3: Existing records keep their binding and the published legacy declaration remains compatible.

## Work to do

- Share resolution across role planners and migrate affected calls and tests.

## Out of scope

- Native lifecycle changes, publication and acceptance.

## Verification

- Run targeted planner, CLI and policy tests, then mutate the committed selection guard.
