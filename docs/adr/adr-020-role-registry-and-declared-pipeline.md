# ADR-020: Roles and steps come from one registry, and the delivery pipeline is declared

**Status:** Accepted
**Date:** 2026-09-26
**Deciders:** Repository owner.

## Context

The installation defines the order of work after handover. A second review or a pipeline without a review should require one declaration. Per-repository and per-task overrides would make the rights of a step depend on the caller.

## Decision

The installation's `promptobus.json` declares one `pipeline`. A single registry defines governance roles and step kinds. A step takes its working directory, deny list and routes from its kind. The declaration supplies a name, order and optional instructions or floor. This keeps [read-only review](adr-009-reviewer-resolves-no-discrepancy.md) enforceable across custom steps.

Exactly one owner uses `edits-tree`. Gates follow in order with `reads-diff` or `writes-main-tree` rights. The orchestrator requests each lift. The bus checks the required result against the current assignment and subject. A result can contain findings, so the bus cannot infer permission to advance. Writing the main tree requires the owner's `result`. See [the pipeline](../guides/install.md#the-pipeline) for defaults and configuration.

## Consequences

- Adding a role or a step becomes one registry entry plus tests; the parity test enumerates the surfaces.
- Removing the review step is legal and removes the review gate; the mechanism keeps only the precondition on the owner's result and prints such a pipeline distinctly.
- Two writers in one worktree stay refused; a measured need for a second editing step is the return condition.
