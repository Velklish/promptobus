# ADR-012: Stopping one participant is a verb of its own, not a flag on `done` or `dismiss`

**Status:** Accepted
**Date:** 2026-09-12
**Deciders:** the orchestrator under the owner's delegated authority. The owner has not reviewed this decision.

## Context

Stopping one participant must leave other sessions and the task intact.
`done` closes the task and requires confirmed Stop for native Codex participants
even with `--keep-sessions`. `dismiss <address>` only ends the watch.
Killing a holder by hand can leave a stale registry record. The driver owns
that record and must verify termination before retiring it.

## Decision

`promptobus stop <address>` closes one participant's session and leaves the task open.

- **Authority follows the operation.** On an owned task only the mailbox owner can call `done`. See [the ownerless exception](adr-017-the-owner-gate-is-a-positive-proof.md). The owner or an approver bound to its own recorded session on that task can call `stop` and `dismiss`.
- **It refuses an unknown or attached participant.** The refusal names known addresses or explains
  that the person's own session was not started by the mechanism. A managed orchestrator is eligible
  under the same owner gate. Each refusal is checked by its exit and by the driver not being called.
- **An absent session is ordinarily a no-op.** Codex still requires terminal command accounting. Unknown accounting retains the launch record even if its process has exited.
- **Confirmed Stop retires the disposable session record through the driver.** Retained lifecycle receipts remain available for verification.
- **An unconfirmed stop is not a confirmed closure.** A synchronous Stop that cannot confirm the
  session is gone exits non-zero and retains the record. A managed Codex orchestrator requesting its
  own Stop receives a pending acknowledgement; confirmation follows actual command completion and
  app-server closure. Another authorized session can inspect the retained proof.
- **The watch is untouched.** `stop` does not do `dismiss`'s work behind its back, and the
  suite asserts the participant is still watched after its session is stopped.

## Consequences

For a finite managed Codex tree, the root stops its owned teamleads and retains their
results before requesting its own Stop. An authorized observer inspects the retained
completion proof, not just the pending acknowledgement. Native Stop, task metadata
closure and service shutdown are separate operations; `done --keep-sessions` is not
a way around the Stop prerequisite. See the [scoped service route](../reference/03-cli.md#shared-service).

- Stop can reclaim a stuck participant’s resources while other participants continue.
- **A session the mechanism did not start still cannot be stopped by it**, by design. A person
  who lifted their own window closes their own window.
- **What this does not give:** a way to stop a participant of somebody else's task. The owner
  gate is deliberate, and a run that needs it should ask the owner rather than gain a flag.
- Verify liveness from the process or an independently checkable signal.
  A registry record or contact file alone does not prove liveness.
