# PB-509 · Separate warden delivery and Cursor Stop guarantees

- **Scope:** [Drivers](../../reference/05-drivers.md)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Previous order:** 10
- **Taken:** 2026-12-12

## Context

The warden and Cursor integration suites mix independent decisions with real process lifetimes. Repeated observation and fixture setup obscure failures and increase the serial tail.

## Outcome criteria

- C1: Native tests identify delivery, deadline, membership, recovery and cleanup failures independently while retaining negative and process coverage.
- C2: The ten files and their support shrink together. Measure serial phases and process counts without changing runner scheduling.

## Work to do

- Separate controlled decisions from real transport, share repeated setup and preserve file selectors.

## Out of scope

- Runtime, runner changes, live accounts and publication.

## Verification

- Select the ten suites with integration preflight and pool width one. Probe mutations on committed tests and check restoration.
