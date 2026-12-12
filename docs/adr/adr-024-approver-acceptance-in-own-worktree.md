# ADR-024: The approver is a fourth addressed role and accepts in its own worktree

**Status:** Accepted
**Date:** 2026-09-12
**Deciders:** the repository owner.

## Context

Concurrent approvers at the clone root would share an index and a working tree.
Each needs an isolated checkout for acceptance, a matching review subject and
a short serialized publication step. Reusing `review` keeps path resolution and
subject selection consistent.

## Decision

The [declared gate](../reference/03-cli.md#gate-results) supplies the address prefix. In the default pipeline the address is `approver:<slug>`, its file stem is `approver-<slug>` and the worker keeps `<slug>`.

**`promptobus review <path> --task <id> --approver`** selects the first `writes-main-tree` gate for the review subject. Its declared owner and, when present, preceding gate must each have a matching current `type=result` for that subject, committed after the later of the participant's `metadata.assignmentAfterId` boundary and its latest canonical `task` or `review` assignment. The gate reads strict committed facts; incomplete evidence refuses, and a participant without a causal boundary needs an explicit fresh assignment. Wall-clock `reviewAssignedAt` and `started` are measurements, not freshness proofs. An older result from a prior round or another same-slug repository does not satisfy the gate. The mechanism does not read the result body and does not judge the review green. `spawn --worker approver` and the `reviewer-` / `approver-` sidecar prefixes stay reserved.

Claude Code, Cursor, Codex and OpenCode declare [approver lift](../reference/05-drivers.md#approver-launch-admission). Explicit selection requires the same result, worktree and MCP denial checks.

**A fresh lift creates a separate worktree and branch** at the clone's local default branch. The session cwd, project files, squash, gates, archive, fold and acceptance commit all belong to that worktree. The clone root is attached only for the final `git -C <clone> merge --ff-only <approver branch>`, run inside `promptobus lease --key <clone> -- <command…>`. The clone root must be on the default branch. No lift overwrites an existing launch file it did not write. Two approvers may work at once in separate worktrees. A lease keyed by the canonical clone root serialises their publication commands. The first successful fast-forward advances the clone's default branch. If the second fast-forward refuses because the branch moved, that approver redoes its squash on the new default branch, reruns its gates and retries. A refused fast-forward must leave the clone index, tracked tree and untracked content unchanged. The lease covers bus publishers that use it. The keyed lease records the publication command's pid before it can touch the clone. If its wrapper is killed, the lock remains held until that command exits. Automatic recovery requires proof that both pids are dead. A missing child pid after wrapper death requires an operator to verify both processes are dead before removing the lock. The machine measurement lease keeps its separate wrapper-pid recovery rule.

**The package deny list for the approver is empty.** `Edit`, `Write`, `NotebookEdit` and `Bash` remain available. A host may add exact environment-owned external MCP write tools through `participantDenyTools('approver')`; the bus itself is never returned by that classification. A translated MCP deny removes only the named external tool and does not select the repository sandbox. The standalone host answers `{ tools: [], complete: true }`. The reviewer deny lists remain byte-for-byte unchanged.

[Native selection](adr-005-local-evidence-for-native-model-selection.md) applies approver restrictions and compares outcomes for the requested step. Worker outcomes cannot qualify an approver.

**Routing opens symmetrically between a worker and an approver.** Direct messages do not appear as unread mail in the orchestrator's mailbox; they remain canonical messages in the task journal. The sender must already be registered in that task and its recorded session must match the calling session. No message registers its sender on any route: a sender is the record the calling session provably holds in the task the call names ([ADR-019](adr-019-session-address-per-task-lands.md)). The direct worker↔approver route keeps its own session check. Worker-to-worker, reviewer-to-participant and every other participant pair remain refused.

Cleaning one accepted piece stays `promptobus sweep`, not a flag on `done` ([ADR-017](adr-017-the-owner-gate-is-a-positive-proof.md)). The role answers who owns acceptance; the verb answers which operation runs. The task stays active.

## Consequences

- The orchestrator owns the task and decides when to lift the gate. The approver works in its own execution context.
- Every closed role list must account for `approver`. Role parity checks the exported runtime lists, both default maps and all six schema surfaces.
- A host that constrains external MCP writes must classify the approver independently of the reviewer.
- Direct worker–approver traffic makes the task journal, not the orchestrator mailbox, the complete audit source for that exchange.
- `done` and `sweep` treat an approver's recorded worktree and branch like a worker's; a live session or untaken branch keeps them in place.
- A fresh approver worktree runs its dependency install and then the repository's declared generator before launch files. A repository whose tracker adapters are generated outside `promptobus.json` still follows its own `AGENTS.md` before gates.
- Claude Code keeps background worktree isolation. Codex checks clone-root config and trusted hooks before launch. Cursor refuses to overwrite a foreign worktree hooks file. Verify [hook execution by role](../guides/hooks-and-trust.md#a-participants-hooks-are-not-the-workspaces) separately from worktree isolation.
