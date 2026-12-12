# ADR-009: A reviewer does not resolve a snapshot-versus-tree discrepancy; the orchestrator does

**Status:** Accepted
**Date:** 2026-09-12
**Deciders:** the orchestrator under the owner's delegated authority. The owner has not reviewed this decision.

## Context

`review` hands the reviewer an immovable snapshot of the diff and, in the same breath,
explains why one snapshot is not enough: it is written once and never updated while the
author goes on committing, and a review of a stale file reports closed findings as open. The remedy in the prompt is a comparison against the live
working copy before every finding.

A reviewer cannot run Git to resolve a contradiction. See [reviewer restrictions](../reference/03-cli.md#review).

If the two disagree, file no finding, report the discrepancy as unresolved, and hand the
orchestrator the exact verification command `git show <sha> -- <path>`. The reviewer cannot use `git diff` to resolve a contradiction.

## Decision

The orchestrator resolves discrepancies. Only the orchestrator can initiate a fresh review. Keep shell access denied to preserve read-only review.

A second snapshot containing full files at `HEAD` would cost context on every review and still miss callers and tests outside the changed paths. The working copy check covers these paths. Withhold a disputed finding until the orchestrator verifies it.

## Consequences

- See [Review](../reference/03-cli.md#review) for snapshot metadata and re-review.
- Waiting for the worker to finish reduces the risk of a discrepancy. It does not change who resolves one.
- Revisit full-file snapshots if the reviewer only needs to read changed paths.
- Revisit full-file snapshots if review becomes limited to changed paths. Waiting for the worker to finish reduces snapshot discrepancies without changing who resolves them.
