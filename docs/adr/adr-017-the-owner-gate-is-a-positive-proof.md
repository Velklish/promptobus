# ADR-017: Cleaning up after one accepted piece is its own verb, and the owner gate is a positive proof

**Status:** Accepted
**Date:** 2026-09-14
**Deciders:** the repository owner.

## Context

A piece sweep must preserve the inputs to participant telemetry. `telemetry.jsonl` lives outside the store. `health.json`, `supervisor.log`, `stalls.json`, `messages/` and the `waits/` sidecars leave with the task directory and must survive a piece sweep because `done` reads them to write telemetry.

Missing identity cannot authorize a neighbouring session to close another
session's task. This check does not defend against someone with direct store access.

## Decision

**`promptobus sweep <address>`** cleans up after one accepted piece and leaves the task active. The command makes no acceptance decision. [Task closure](adr-012-stopping-one-participant-is-a-verb-of-its-own.md) applies to the whole task, and `engine.prune` would discard correspondence and blobs still needed by other participants.

- **It removes** the participant's worktree and the `worktree-` branch the mechanism created; its mcp-config, settings file and temporary stands in `workers/`; and its contact point under `wake/`. The driver's `sweepParticipant` runs for the dead session, so a Codex home outside those directories goes too.
- **It keeps** the journal, `messages/`, the mailboxes, `waits/`, `health.json`, `supervisor.log` and `stalls.json`. `keptPaths` names them; `keptBy` answers which of them a removal would land inside; the remover throws on a non-null answer. The list is derived from what `recordTelemetry` reads at `done`. `brief-<slug>.md` and `review-<slug>.diff` stay: they are evidence of why the piece was accepted, and their stems live in `lib/review.js` and `lib/spawn.js`.
- **Merge proof.** `inspectWorktree` and `worktreeDisposition` decide for both `done` and `sweep`. A squash the base has since moved over is proven by `patch-id --stable` where `merge-tree` stops answering. A third proof covers an edited squash: the acceptance commit names the worker head it squashed in a git trailer, `Squash-of: <full sha>`, and both commands accept a commit of the base since the fork point whose trailer equals the branch head ([03-cli § namedBySquash](../reference/03-cli.md#namedbysquash--did-an-acceptance-commit-name-the-branch-head)). Equality is the whole test. An edited squash whose acceptance commit names no head keeps its tree and branch.
- **One proof gates the tree and the branch.** A piece whose merge is not provable keeps both. The secrets in `workers/` still go: they are gated on the session being dead, not on the merge. A worktree the journal names and disk does not have is not judged taken. A reviewer, which names no worktree, has nothing to prove and nothing to hold back.
- **A session that is not dead refuses before anything is touched.** "Unknown" refuses on the same line as "alive". The refusal names `promptobus stop <address>`.
- **A closed task is refused.** An explicit `--task` is not a way in. What is left of a closed task belongs to `done`.
- **Every removal target is proven before the first side effect.** Both derived paths must stay direct children of the task's own directories. A record this walk cannot read stops the whole sweep.
- **The destructive stretch runs under the task journal lock.** The record and the liveness are read again under the lock; a change refuses with nothing removed. The refusals are returned rather than thrown, so an exit does not leave the lock directory behind.
- **Artifact records, files and blobs stay with the journal**, including `files/` entries. They leave when `done` removes that journal, not when `sweep` takes the tree. The exit code is 0 for every lawful outcome, a kept tree included, and 1 only when git refused a removal the disposition had already approved.

**The owner gate of `done`, `stop` and `dismiss`** grants the right by evidence and refuses every absence of it. `allowed` and `gated` are not each other's negation. Advisory readers — the foreign-mailbox heading, the unread tail, the `status` warning, the attach gates of `spawn` and `review`, the guard's successor hint — keep `gated` and stay quiet when nothing can be compared.

- **`allowed` is granted only by a proof**: the call names a session, and that session is the recorded owner — or the task records no owner and the call still names itself. `done`, `stop` and `dismiss` all read this answer (`ownership` in `lib/store.ts`).
- **`right` is one of `owner`, `ownerless`, `no-identity`, `foreign`, `other-address`.** The refusal head and its route are built from it. A task with no recorded owner has no owning session to be sent to, so its route is "any session that names itself". A call whose environment names two harnesses is told to remove a variable and carries the resolver's own reason. An address other than `orchestrator` is not judged by this gate: `unprovenOwnerLine` and `ownerRoute` throw on it rather than printing that the task records no owner.
- Requiring a claim on an ownerless task would prevent a CLI session from closing it. Only `promptobus_mailbox {claim: true}` offers a claim.
- **`sweep` does not share that exception.** `requireSweeper` demands a recorded owner or a proven approver. An ownerless task is refused unless an approver proves the session, because the command deletes a worktree and a branch while the rest of the task is still live.
- A [proven approver](../reference/03-cli.md#requiresweeper--who-may-sweep-a-piece) can also call `stop`, `dismiss` and `sweep`. The caller must match the approver's own session on this task (`approverHere` in `lib/store.ts`). A refusal distinguishes a missing session from a mismatch. This proof grants no right to call `done`.

## Consequences

- The help of all four states the boundary: `done` is the task, `sweep` is one accepted piece, `stop` is one session, `dismiss` is the watch.
- Disk stops growing with accepted work inside a live run. The keep list has an owner: anything `recordTelemetry` reads must be in `keptPaths`, and the suite closes the swept task and reads the telemetry row back.
- The destructive stretch holds the journal lock for the length of a `git worktree remove`.
- A shell with no session identity cannot use any of the four commands. If an owned task loses its daemon, the successor must claim the mailbox to close the task.
