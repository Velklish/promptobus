# ADR-026: A child task names its root orchestrator `root:<root slug>`

**Status:** Accepted
**Date:** 2026-10-03
**Deciders:** Repository owner.

## Context

A teamlead is one session with two addresses ([ADR-021](adr-021-task-tree-and-governance-routes.md)): `teamlead:<slug>` in the root task and `orchestrator` of its child task. Its bus entry runs as the child's `orchestrator`. A teamlead that reports to its root from its child task needs an address there that stands for the root orchestrator, and a child journal that holds mail from the root needs a sender that is a participant of that task.

## Decision

Use `root:<root slug>` because a bare `root` is outside the address grammar. Use `adapter.slug` or the slugified root task id. The record carries `rootTask` and no session, so no session sends as it; the routing policy lets it talk to the child's `orchestrator` only. A send from the child's `orchestrator` to it is written into the root as `teamlead:<slug> → orchestrator`, with all seven types, while the root record and the child owner are bound to one session. The root orchestrator's mail to its teamlead stays in the root ([ADR-028](adr-028-participant-mailbox.md)), so the root journal holds both directions of that pair.

## Consequences

- `root` is a governance role. A host step named `root` and a worker slug starting with `root-` are refused, as `teamlead` and `peer` already are.
- `spawn --teamlead` writes the child's `root:<root slug>` record after the child link.
- Child journals written while this record also routed root mail into the child keep that mail as `root:<root slug> → orchestrator` with the root id as `originTask`; it is read in place, and the digest pairs it across the two journals.
- [04-protocol § Addresses](../reference/04-protocol.md#addresses) holds the routing rows and the record's rules.
