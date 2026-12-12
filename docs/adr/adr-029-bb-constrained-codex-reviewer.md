# ADR-029 · Enforce BB review through a constrained Codex provider

**Status:** Accepted
**Date:** 2026-10-08

## Context

The public thread creation contract has no per-role read-only sandbox or global
tool deny field. Plugin agent configuration selects only that plugin's own tools.
Selecting the built-in Codex provider therefore cannot establish the existing
read-only reviewer contract.

## Decision

Promptobus owns a small Codex reviewer provider in its BB plugin. It runs Codex
app-server in a private home and an empty project sandbox, forces read-only with
approval policy never, disables Apps and plugins before initialization, disables
execution and hooks, and verifies the effective
profile before any turn. Effective startup configuration must confirm disabled
features and no MCP servers, including managed configuration. Its dynamic inventory
admits four bounded review reads, four authenticated bus tools and the two exact
Host context/call bridge names. Unknown tool calls are denied before BB dispatch.
Native MCP remains disabled. The authenticated host entry checks canonical identity
and fresh complete write classification before invoking a canonical read adapter
([ADR-034](adr-034-bb-host-context-delivery.md)). Prompt text cannot authorize a write.

BB owns environment and bridge lifecycle. The provider owns its Codex child only.
An interrupt waits for the native terminal event before a successful Stop reply;
an unacknowledged interrupt or a missing terminal event times out after five seconds
and closes the child. Unexpected native exit fails the open turn and releases its
executor. Shutdown also cancels catalog queries and refuses new sessions or queries.
Stop reserves its executor before awaiting native acknowledgement, refuses new turns
during that wait, and validates a known active turn before cleanup. A stale Stop cannot
close a different active turn. Native exit is handled even before turn acceptance;
refused turn input never publishes buffered assistant items.
Read tools run on the local coordinator host and derive their roots from the
SDK's authenticated thread and environment, never mutable plugin metadata.

## Consequences

The built-in BB Codex provider is unsupported for the reviewer role. Other roles
can still use it under their own contracts. A native external reviewer is a mixed
runtime pilot and does not establish full BB support. Full integration requires
live role, lifecycle, Host delivery and permission evidence for the actual profile.
The constrained provider does not change native Promptobus reviewers.

## Permission proof

A private home and a filtered dynamic tool list cannot exclude account Apps.
Disable Apps, plugins and remote plugins at startup. Verify effective restrictions
on every build before allowing a turn. Native permission proof requires actual
outside-root and patch refusals, bounded source access, unchanged canary bytes
and child cleanup. [The proof procedure](../reference/02-host.md#bb-reviewer-compatibility-proof)
distinguishes native enforcement from SDK selection, lifecycle and workflow evidence.
