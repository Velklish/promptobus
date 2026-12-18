# PB-505 · Share driver contract tests and isolate protocol evidence

- **Scope:** [Driver protocols](../../reference/README.md)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Taken:** 2026-12-12

## Context

The driver suites mix repeated launch checks with native protocol evidence. A failed process can hide which operation failed.

## Outcome criteria

- C1: Named tests preserve the applicable driver guarantees, including refusal, corruption and ownership checks.
- C2: The test delta including helpers is negative and existing file selectors still work.

## Work to do

- Share applicable expectations, retain protocol-specific fixtures and compare old and new checks.
- Verify representative failures and restoration on the committed branch.

## Out of scope

- Production drivers, runner changes, live accounts, release and acceptance.

## Verification

- Run selected files with integration preflight and a single worker, then run mutation probes and check the tree.
