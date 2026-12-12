# ADR-019: Session identity is a driver member, the address is per task, and a positive binding is the barrier

**Status:** Accepted
**Date:** 2026-09-12
**Deciders:** Repository owner.

## Context

A shell can inherit its parent's session variable. A command that trusts
that one variable across drivers can grant rights to the wrong participant.
An MCP child can also lack command-path identity. Neither a declared role
nor an unbound participant proves that the caller owns an address.

A teamlead acts as `orchestrator` in its child task and `teamlead:<slug>` in
its parent ([ADR-021](adr-021-task-tree-and-governance-routes.md)). Resolve
the address separately for each task and require a positive binding.

## Decision

**Command-path identity.** `DriverOptions.identityVar` is the variable a harness uses to name its own session, or `null` when it has none. It sits beside `knockChannel` and `envDrop`. The member answers for one path — a command the session runs — and does not answer for an MCP server child.

`resolveSessionIdentity` returns the id when exactly one declared variable is set; `null` with a reason when none is; and `null` with a reason naming both claimants and their variables when two are. Picking one would repeat the leaked-ancestor defect. The refusal is warned once per process. An environment that names no harness is a legal state and is not warned about.

The resolver is injected into the core, not imported by it. `lib/drivers.ts` binds it with `bindSessionIdentity` at import. `lib/cli.ts` binds it explicitly as well, because its command modules are imported dynamically and not all of them load the registry. Unbound, the core answers `null` and says once that no registry is bound. It never falls back to reading a variable itself.

The core does not import the driver registry. Drivers import the store. A reverse runtime import can access `CLAUDE` before initialization when the driver loads first.

**MCP-child identity.** `DriverOptions.mcpIdentity` is `{ recordVar: string, idField: string } | null`, beside `identityVar` but answering a different path. Codex declares `PROMPTOBUS_CODEX_SESSION` / `threadId`; Cursor declares `PROMPTOBUS_CURSOR_SESSION` / `chatId`; Claude declares `null` because its current MCP path uses the ordinary harness identity. A per-driver function was rejected: the security-critical binding check would be copied, and a driver could return an id without proving the same task or address. Injecting the raw harness id was rejected because Codex's id is not known when the MCP config is written. Weakening the direct-route gate was rejected because an unproven process would borrow a registered address.

The registry considers the record proof only when the environment supplies no command-path identity candidate. A record proves its pointer when its `home` and the MCP process's declared home resolve through the same physical-path normalizer, and its `task` and `address` match exactly. Its harness id may still be null. Path normalization applies only to `home`. Missing, unreadable or differently bound records produce no identity. Two valid record proofs are contested and refused, the same rule as two environment claimants.

The lift writes that exact pointer as the participant's `sessionRecord` before launch, and keeps it when the harness id is added to `sessionId`. `holdsSession` accepts either the validated pointer or the existing id binding. Claude Code instead receives a chosen UUID through `--session-id`, written on its participant record before launch. A record with none of these bindings still cannot send.

While the driver record's id does not match the participant's id binding, the MCP resolver presents the pointer. Once they match, it presents the id, so a session holding another task's record by that id keeps its per-task route. The participant accepts both during the transition. The MCP connection resolves its stable coordinates at handshake, then refreshes identity for every `tools/call`. Task selection remains per call; the proof is bound to the MCP process's declared task.

**Per-task address.** A session may hold one address per task. The sender must prove that address for the task named in the call. The [routing policy](../reference/04-protocol.md#addresses) then checks the recipient and message type. In particular, the active `edits-tree` and `writes-main-tree` steps (normally worker and approver) may communicate directly. Distinct bound sibling teamleads may exchange `question`, `answer`, `status` and `artifact`. Linked peers require a reciprocal link and the same type restrictions.

**Send authority.** `senderFor` resolves the sender for `promptobus send` and the MCP tool. `holdsSession` requires a positive binding from a lift or owner claim. The orchestrator needs a recorded owner. A participant can prove the record pointer or full id, with short-id prefix matching only when the full id is absent. An unbound record may be readable but cannot send. An inconclusive `foreignSessionOf` result cannot grant authority.

`PROMPTOBUS_ROLE` must match the record in its declared task. A mismatch names both addresses. There is no `--from`, implicit orchestrator fallback or registration by sending. Knowing an address does not prove control. See [Send](../reference/03-cli.md#send).

## Consequences

- `status` can show an owner, and `claim` can refuse a foreign session, for a session of any declared harness, on the path where the harness names itself. A leaked ancestor identity produces a named refusal. A process that reaches the store without loading the driver registry gets `null` and one warning. A driver supplies its identity resolver without changing core.
- Real-shape Codex and Cursor MCP children can use direct worker–approver traffic when their session holds the registered address, including through the pointer before a harness id appears. Cursor's generated bus MCP entry carries its session-record pointer explicitly. Canonical and symlink spellings of one existing home prove the same binding. A future harness must declare both identity paths independently.
- A teamlead, a peer and the person's `user` address are expressible. [ADR-021](adr-021-task-tree-and-governance-routes.md) and [ADR-022](adr-022-user-addressee-and-orchestrator-debt.md) rest on this.
- A participant whose harness gives its MCP child no identity cannot send. The session-record pointer used by Cursor and Codex MCP children lets the normal lift prove its binding before a harness id appears.
