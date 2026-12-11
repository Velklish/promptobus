# PB-497 · Reduce repeated process setup in mixed and end-to-end tests

- **Scope:** [Driver lifecycle](../../reference/05-drivers.md)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Taken:** 2026-12-12

## Context

The serial Claude and mixed loops each wait for real notifications. Mixed hygiene also repeats the entire participant exchange for independent filesystem faults.

## Outcome criteria

- C1: Both lineups prove delivery, turn state, session identity and teardown with real local processes.
- C2: Unknown models, hung stops, unreadable observations and changed user paths still fail with specific evidence.
- C3: The suite starts fewer participants and shrinks including shared fixtures.

## Work to do

- Separate hygiene faults from successful delivery and group assertions by observable behavior.
- Select Claude explicitly for both roles. Preserve the shared live scenario API.

## Out of scope

- Production code, runner scheduling, live accounts and publication.

## Verification

- Run selected files through integration preflight with one lane, compare verdicts and process counts, then probe committed tests and verify restoration.
