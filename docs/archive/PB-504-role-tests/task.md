# PB-504 · Verify host and role boundaries with isolated node tests

- **Scope:** [Reference](../../reference/README.md)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Taken:** 2026-12-12

## Context

The host, role and standalone suites mix shared scenarios with opaque boolean checks. A failure should identify the rejected operation and the affected role.

## Outcome criteria

- C1: The 22 assigned suites retain their file selectors and use native tests with no imports of the legacy checker.
- C2: Host, registry, context, reviewer and standalone cases retain both admission and refusal evidence, including real process boundaries.
- C3: Tests and support shrink in aggregate. Targeted mutations demonstrate sensitivity.

## Work to do

- Group duplicate setup by contract and isolate mutable state.
- Compare the original observations with the replacement cases and record exceptions.

## Out of scope

- Production code, runner, other suites, publication and acceptance.

## Verification

- Run selected files with a single test pool slot, probe the committed tests and verify restoration.
