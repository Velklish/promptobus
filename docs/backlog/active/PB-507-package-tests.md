# PB-507 · Verify packaging, live cleanup and BB contracts with isolated fixtures

- **Scope:** [Reference](../../reference/README.md)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Taken:** 2026-12-12

## Context

The package gate implements a second TypeScript scanner. Live tests and both BB suites repeat setup for the same boundaries, making regressions hard to localise.

## Outcome criteria

- C1: Native tests identify individual contracts and keep failure details and cleanup.
- C2: Real installation, publication refusals, BB permissions and route checks retain negative controls.
- C3: The assigned tests and their helpers shrink together.

## Work to do

- Compare fixture costs, consolidate repeated setup and migrate legacy assertions by behaviour.
- Select Claude explicitly in the live E2E scenario and abort fixture.

## Out of scope

- Runner changes, shared documentation, production integrations and paid sessions.

## Verification

- Run selected files through preflight and both integration test commands.
- Probe mutations on committed changes and confirm restoration.
