# PB-515 · Reduce serial waits in the orchestration fixtures

- **Scope:** [Driver lifecycle](../../reference/05-drivers.md)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Previous order:** 10
- **Taken:** 2026-12-12

## Context

The serial group spends about 71 seconds on Claude, 73 on Cursor with Codex and 39 on signal handling. Only Claude waits for a silent turn report. The mixed loop already checks delivery and session identity from its own journal and traces.

## Outcome criteria

- C1: The serial group spends less time waiting without dropping either orchestration loop or either signal path.
- C2: Real heartbeat, delivery, session identity, teardown and elapsed stop checks still run with their existing limits.
- C3: Any file entering the pool passes under load in isolated homes.

## Work to do

- Measure the three files and check which waits measure elapsed time and which observe durable events.

## Out of scope

- Product changes, pool implementation, paid sessions and publication.

## Verification

- Compare selected preflight runs with one lane, repeat under load and probe the committed change against a broken guarantee.
