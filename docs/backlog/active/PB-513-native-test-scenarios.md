# PB-513 · Finish the transition to named tests and retire legacy verdicts

- **Scope:** [Contributing](../../guides/contributing.md)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Previous order:** 30
- **Taken:** 2026-12-12

## Context

The test runner has both a legacy verdict printer and native Node tests. The mixture obscures aborted files, duplicates setup and makes it hard to review what a new test protects.

## Outcome criteria

- C1: Every remaining legacy consumer has a named replacement with observable assertions or a recorded equivalent. No import starts an unreported test scenario.
- C2: The runner and probe keep exit, signal, cancellation, skip, empty-file and partial-run semantics. Once the last consumer moves, the verdict bridge and its exception list are gone.
- C3: Examples and automated checks guide additions toward isolated tests with explicit setup, actions, expected and actual results, and cleanup. Measurements include all support files.

## Work to do

- Complete the migration in the remaining domains, remove obsolete test infrastructure, and verify selectors, coverage and diagnostics. Update the contributor instructions and examples.

## Out of scope

- Dropping a check to meet a size or time target, increasing timeouts or changing credentials.

## Verification

- Compare the original and new guarantees by domain. Run mutation probes, the full suite, both integrations and repository gates. Record cold and repeated measurements and account for all failures.
