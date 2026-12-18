# PB-501 · Test installation and Git ownership with isolated fixtures

- **Scope:** [Installation and Git ownership](../../reference/README.md)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Previous order:** 10
- **Taken:** 2026-12-12

## Context

The harness test inventory includes eleven installation, hook, environment,
Codex and Git suites. Seven collect verdicts in long shared scenarios.
Repeated Git setup obscures which checkout and index a refusal protects.

## Outcome criteria

- C1: All eleven existing selectors work with node:test and isolated homes.
- C2: Refusals preserve foreign files, permissions, index state and generation identity.
- C3: The tests and their fixtures shrink in total and repeat fewer Git calls.

## Work to do

- Split scenarios by observable outcome and share only fixture preparation.
- Compare process counts and map old assertions to replacements.

## Out of scope

- Production code, runner changes, model routing and token telemetry.

## Verification

- Run the eleven selectors serially through integration preflight.
- Probe representative regressions after commit and verify restoration.
