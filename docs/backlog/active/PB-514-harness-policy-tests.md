# PB-514 · Verify participant policies and approver lifecycle with node:test

- **Scope:** [Participant policies](../../reference/README.md)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Taken:** 2026-12-12

## Context

The approver suite shares mutable launch state across unrelated checks. Its lifecycle double only intercepts the unbound stop path. Repeated inputs obscure which permission, storage and review boundaries a failure violates.

## Outcome criteria

- C1: Native context and driver tests identify the refused input and retain their no-write and legacy controls.
- C2: Approver and review ladder tests run under node:test and verify the actual selected stop operation before cleanup.
- C3: The four existing selectors still work and the total line count falls including helpers.

## Work to do

- Share repeated inputs within each suite and exercise both positive and negative outcomes.

## Out of scope

- Production code, runner changes and full integration gates.

## Verification

- Run the four files through integration preflight, compare against the original checks and mutate each family after committing.
