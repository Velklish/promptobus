# PB-493 · Guard Cursor roles in the shared install root

- **Scope:** [Cursor](../../reference/05-drivers.md)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Taken:** 2026-12-12

## Context

ADR-024 keeps Cursor out of the shared install root. A private profile alone may still load project configuration from that directory. The driver also exposes a launch planner independently of role selection.

## Outcome criteria

- C1: Two isolated profiles show which MCP servers the installed client discovers in one working directory, with a recorded version and a shared-tree integrity check.
- C2: Until private project delivery is demonstrated, a Cursor teamlead or reporter cannot obtain a launch plan that writes shared settings or changes its working root. The CLI leaves the parent and child state intact.
- C3: Supported roles retain their existing placement and permission boundaries.

## Work to do

- Measure discovery, check admission and direct planning, and document the conditions for a live retest.

## Out of scope

- Paid sessions, integration, and acceptance.

## Verification

- Run targeted driver and teamlead tests, mutate the refusal after commit, and check restoration.
