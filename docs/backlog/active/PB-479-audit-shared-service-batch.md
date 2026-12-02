# PB-479 · Resolve the standalone hook contention finding

- **Scope:** [Shared service](../../reference/03-cli.md#shared-service)
- **Created:** 2026-12-03
- **Dependencies:** none
- **Cost:** —
- **Previous order:** 40
- **Taken:** 2026-12-03

## Context

Two independent timing windows can hide the intended same-generation contention.

## Work to do

- Resolve [PB-474.6](../minor/PB-474.6-standalone-hook-contention-barrier.md).

## Out of scope

- Changing production ownership and cleanup rules.

## Verification

- Verify delayed contention using observed events, a bounded watchdog, and both owned child exits.
