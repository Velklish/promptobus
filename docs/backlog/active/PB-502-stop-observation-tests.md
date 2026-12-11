# PB-502 · Verify session observation and shutdown by behavior

- **Scope:** [Driver lifecycle](../../reference/05-drivers.md)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Previous order:** 10
- **Taken:** 2026-12-12

## Context

Shutdown tests batch unrelated observations into a single script. A failed launch can hide which generation was observed or which cleanup step completed.

## Outcome criteria

- C1: Separate cases report identity, observation, recovery and retirement failures by behavior, including stale and missing evidence.
- C2: Process tests still exercise the real boundaries and retain time limits. Cleanup waits for observable completion.
- C3: The assigned tests and their support shrink together without changing file selectors.

## Work to do

- Replace legacy verdicts with named native tests and compare their sensitivity with the original cases.

## Out of scope

- Production code, runner changes, paid sessions and the separately assigned lifecycle tests.

## Verification

- Run selected files through integration preflight with one worker. Probe committed cases and check restoration. The integration lead runs the full gates.
