# PB-522 · Reduce process startup and isolate timed checks in the full and local test runs

- **Scope:** [Local test groups](../../guides/contributing.md#local-test-groups)
- **Created:** 2026-12-13
- **Dependencies:** none
- **Cost:** —
- **Previous order:** 10
- **Taken:** 2026-12-13

## Context

The full run at 1f6d7d6b took 509.17 seconds on Homebrew Node 26.13.0 with six slots and no file history. Seven serial files used 167.83 seconds. A local change to one ordinary integration test selected 294 files.

## Outcome criteria

- C1: Reduce redundant Node launches and CLI loading. Preserve CLI status, diagnostics and real process witnesses.
- C2: Reduce serial time and elapsed time on the same runtime. Keep real heartbeat, deadline, ownership, failure and cleanup checks. Five minutes is a target.
- C3: Local test edits select a smaller set. Shared or unknown inputs still request full coverage and ordinary acceptance still runs every file.

## Work to do

- Measure process starts, separate timing measurements from event-driven checks and compare full and local plans.

## Out of scope

- Changing global Node selection, loosening deadlines, paid sessions and publication.

## Verification

- Compare per-file timings and process counts, exercise both sides of selection, probe committed changes, run the gates and request independent review.
