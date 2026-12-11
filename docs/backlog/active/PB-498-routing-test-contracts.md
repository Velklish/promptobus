# PB-498 · Consolidate model routing and token attribution tests

- **Scope:** [Drivers](../../reference/05-drivers.md)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Taken:** 2026-12-12

## Context

The routing suite spreads adapter expectations across four implementations. Documentation and telemetry still aggregate verdicts with the legacy checker. Repeated setup obscures which account, quota or session owns a decision.

## Outcome criteria

- C1: Native tests identify the failing adapter, routing constraint or telemetry observation. Four adapters have independent expectations for model and account handling.
- C2: Protocol failures, deadlines, refusal before launch, catalog integrity and generation boundaries remain observable.
- C3: The suite shrinks including its support code and keeps its file selectors.

## Work to do

- Share fixtures and parameterize equivalent decisions. Keep protocol-specific evidence and compare the old and new cases.

## Out of scope

- Runtime, catalog ratings, runner, live sessions and acceptance.

## Verification

- Run selected routing and participant token tests with one worker. Probe committed tests against deliberate faults and verify restoration.
