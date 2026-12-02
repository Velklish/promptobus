# PB-477 · Resolve the managed Claude rollback registry finding

- **Scope:** [Driver contracts](../../reference/05-drivers.md)
- **Created:** 2026-12-03
- **Dependencies:** none
- **Cost:** —
- **Previous order:** 20
- **Taken:** 2026-12-03

## Context

The audit identified a possible divergence between the startup and rollback registry sources.

## Work to do

- Resolve [PB-474.3](../minor/PB-474.3-claude-rollback-registry-source.md) with evidence from two isolated registries.

## Out of scope

- Personal accounts and real Claude sessions.

## Verification

- Run the finding's controlled registry checks and record confirmation or refutation before folding the batch.
