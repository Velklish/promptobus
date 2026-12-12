# ADR-044: Select a driver for a new launch and retain its identity for recovery

**Status:** Accepted
**Date:** 2026-12-12
**Deciders:** Promptobus maintainers

## Context

A Host can enable several harnesses. A driver that can start a worker may lack
the isolation a reporter needs at the install root. Even a driver that can start
a root may have no way to reopen its history. Choosing by registration order
would let a newly installed driver change which account runs a script.

## Options

A fixed list per command duplicates driver checks in help and execution. A
default driver keeps older scripts running but can silently change the account
or permissions. Checking operations at launch makes ambiguous scripts specify
their intent and lets a driver support one operation at a time.

## Decision

Intersect the Host selection with the registered drivers that can perform the
requested operation. Apply explicit constraints and [routing](adr-005-local-evidence-for-native-model-selection.md)
within that set. The [CLI](../reference/03-cli.md#spawn) follows this rule.

<!-- quote:../reference/03-cli.md -->
Without a routing decision or an explicit choice, a new launch requires exactly one eligible harness.
<!-- /quote -->

Use the recorded driver for an existing session. Bind admission, delivery and
Stop to the launch that owns it. A successor needs new authorization. Resume
also needs the original native history. A matching address alone proves neither.

## Consequences

Scripts can pin the intended harness or set a preference with `--prefer`. Hosts can read
[driver declarations](../reference/02-host.md) without a launch default.
Adding an operation requires tests for a missing implementation, a replaced
generation and any supported legacy evidence. Preserve unresolved records when
the driver cannot establish identity or confirm termination.
