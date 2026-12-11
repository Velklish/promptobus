# PB-508 · Consolidate managed admission and standalone root tests

- **Scope:** [Drivers](../../reference/05-drivers.md)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Taken:** 2026-12-12

## Context

The standalone root integration test runs serially. Its fixtures repeat HTTP and process setup. Seven related files exercise admission, driver authentication and managed launch, often reporting several independent failures as one boolean.

## Outcome criteria

- C1: Native tests identify the rejected stage and retain generation, process, legacy record and cleanup checks.
- C2: Eight files remain selectable by basename. Tests and their support shrink in total.
- C3: Process counts and phase timings distinguish saved work from machine load.

## Work to do

- Group checks by behavior, share repeated fixture paths and measure the serial fixture.

## Out of scope

- Runtime, runner, shared migration list, live providers and release gates.

## Verification

- Run the eight selected files serially, probe each family after committing and verify restoration.
