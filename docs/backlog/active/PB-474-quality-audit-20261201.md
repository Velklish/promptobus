# PB-474 · Track the findings from the 2026-12-01 project quality audit

- **Scope:** [Driver contracts](../../reference/05-drivers.md), [CLI contracts](../../reference/03-cli.md)
- **Created:** 2026-12-01
- **Dependencies:** none
- **Cost:** major
- **Taken:** 2026-12-03

## Context

The 1 December audit reported 18 findings on `cfce4d2375b69ee723cc6e158fc234f751568c62`. At registration, local main was `60ec786fcd820245e6774f8632fe517889da7fca`. Twelve findings are new, one is a remaining documentation defect and five have already been accepted on this main. Source locations in the open cards refer to the registration base.

## Work to do

Triage the two P1 findings first: the missing OpenCode recovery receipt and the final Cursor observation that can pass on command failure. The Claude rollback card is an investigation. Each child records the controls needed to accept its own work.

- PQA-7102, PQA-7204 — [PB-474.1 · Keep OpenCode refusal recoverable until its Stop receipt is durable](PB-474.1-opencode-refusal-recovery.md).
- PQA-7401, PQA-7402 — [PB-474.2 · Require a successful final Cursor persist-list observation](PB-474.2-cursor-final-persist-observation.md).
- PQA-7101 — [PB-474.3 · Determine which registry managed Claude rollback observes](../minor/PB-474.3-claude-rollback-registry-source.md).
- PQA-7201 — [PB-474.4 · Read complete frames in the Codex holder admission fixture](../minor/PB-474.4-codex-admission-stream-framing.md).
- PQA-7202 — [PB-474.5 · Verify the shared Stop deadline with a controlled clock](PB-474.5-mixed-stop-shared-deadline.md).
- PQA-7203 — [PB-474.6 · Synchronize the standalone hook contention fixture on observed events](../minor/PB-474.6-standalone-hook-contention-barrier.md).
- PQA-7403 — [PB-474.7 · Confirm descendant pipe ownership before testing adapter timeouts](PB-474.7-routing-timeout-pipe-readiness.md).
- PQA-4006 — [PB-474.8 · Describe confirmed and unresolved Stop in the installed orchestrator skill](../minor/PB-474.8-orchestrate-confirmed-stop-record.md).
- PQA-7301, PQA-7302, PQA-7103 — [PB-474.9 · Document managed Cursor admission and its measured proof](../minor/PB-474.9-cursor-managed-admission-reference.md).

## Previously accepted

- PQA-6101 — [PB-467.2 · Personal Codex registry observation](../../archive/LOG.md#pb-467.2).
- PQA-6102 — [PB-467.3 · Claude marketplace name observation](../../archive/LOG.md#pb-467.3).
- PQA-6103 — [PB-467.5 · Mixed-run cleanup in shared temporary directories](../../archive/LOG.md#pb-467.5).
- PQA-6104 — [PB-467.4 · Automatic release pin updates](../../archive/LOG.md#pb-467.4).
- PQA-6105 — [PB-467.1 · Sweep of owned service test fixtures](../../archive/LOG.md#pb-467.1).

## Verification

Check that all 18 audit IDs have one destination, the nine child files cover 13 IDs, and the five accepted IDs resolve to the archive. Run the tracker lint, pin check and public-surface audit after staging the cards. Implementation and qualification are tracked in the children.
