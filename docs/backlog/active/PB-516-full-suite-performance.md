# PB-516 · Shorten the full test run while preserving process guarantees

- **Scope:** [Suite isolation](../../guides/contributing.md#suite-isolation)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Previous order:** 10
- **Taken:** 2026-12-12

## Context

The last completed run on f25473e7 took about 531 seconds including the build, with 313 files, a pool of six and an empty ledger. Seven serial files accounted for about 201 seconds. In the two orchestration scenarios, the first reply alone took about 28 seconds each. The next run reached the 600-second gate timeout under different load. Its duration is unknown.

## Outcome criteria

- C1: The complete npm test run including the build gets faster. Five minutes is a target, not a reason to drop work. Show changes to both serial and pooled costs.
- C2: Real process, protocol, delivery, race, deadline, identity, teardown and negative guarantees remain exercised in the normal suite. Every cheaper replacement has a named behavioural counterpart and still detects a broken implementation.
- C3: Product performance fixes follow measured causes. Public behaviour, isolation, retries and production deadlines remain intact. No test-only fast path, hidden skip, weakened assertion or timeout increase.

## Work to do

- Profile expensive scenarios, waits, loading and process creation. Fix demonstrated bottlenecks in tests, fixtures, the runner or the product. Document the relevant behaviour and record per-file and per-phase evidence.

## Out of scope

- Changing model policy, compatibility policy, coverage requirements or paid sessions.

## Verification

- Run focused before/after checks with operation counts or CPU where possible. Probe committed test changes and confirm restoration. Report maps of changed scenarios, process checks and diagnostics. The owner reserved the full run for the assembled branch.
