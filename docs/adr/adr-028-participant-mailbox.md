# ADR-028: A participant owns one mailbox: each of its task addresses is an address alias of it, and the role rules list and enforce whom it may write

**Status:** Accepted
**Date:** 2026-10-04
**Deciders:** Repository owner.

## Context

A teamlead acts as `teamlead:<slug>` in the root and `orchestrator` in the
child. Reading only one task can hide mail. Re-delivery would change message
IDs and complicate attachment retention. A relift must preserve unread mail
while replacing a dead contact point. A claim must not expose the root slot
to a different session.

The participant needs to know whom it may contact. Derive the contact list
from the same routing policy that enforces sends.

## Decision

### Store layout and the key

**A participant mailbox is the set of mailbox slots of its addresses.** A slot is the pair of directories: `tasks/<task>/inbox/<participant id>/` and its `history/` twin. No directory is added and no reference moves. One read of the mailbox reads every slot, oldest message first across slots, and moves each reference into the history of its own slot. One count sums the slots, and one warden knocks for the sum.

**The key is the participant's primary address: the task and address its lift bound.** For a teamlead that is the child task's `orchestrator`, the record `spawn --teamlead` binds and its bus entry names in `PROMPTOBUS_TASK` and `PROMPTOBUS_ROLE`. For a root orchestrator it is its root task's `orchestrator`, and for every other participant its one address. A lift on the same address keeps the key. A worker, reviewer or approver is lifted again in the same task under the same address; a teamlead relift refuses without its child task (`lib/spawn.ts`); a `claim` changes the owner, not the address.

**An alias requires a reciprocal link and a shared session.** Under the task locks the root records `metadata.childTask` on `teamlead:<slug>` and the child records its `parent`. The root address is an alias only while both links match and its `sessionId` names the child's `orchestrator` owner (`rootTeamlead` in `lib/store.ts`). A child claim by another session separates the mailboxes. The root slot stays with its recorded session and the claimant cannot read it as owner. A relift refuses a split pair without a pending rebind. The alias resumes once both records identify the same session.

Two governance addresses keep no slot. `root:<root slug>` in a child and `peer:<slug>` in a root are addresses of another task's orchestrator, and a send to either is written into that orchestrator's own task (`lib/store.ts`), so mail to them reaches the one mailbox already. `user` and `reporter` stay one address per task: no record links a person's `user` in two tasks, and `ask` names the task.

`mailboxOf(home, task, address)` in `lib/store.ts` answers `{ primary, slots, alias }` by these rules, and every reader below asks it.

### Unread mail stays in its slot

Read each message in place with its original id and attachments. Worker
mail and any root mail recorded with `originTask` in the child belong to the
primary slot. Root and sibling messages addressed to `teamlead:<slug>` stay
in the root slot. Governance routes resolve before the engine writes. A
reference written directly to a governance address has no mailbox reader.

### The journal, the mailbox reads, status and digest

**Journal scope.** The canonical message records its own task and the addresses used there. Peer and `root:<root slug>` deliveries record `originTask` in the destination journal.

**`promptobus_mailbox` returns the caller's participant mailbox.** The tool resolves the caller's address by the record the session provably holds in the task the call names (`mailboxAddress`, `lib/store.ts`), with the `holdsSession` proof `senderFor` uses for a sender. Where the call names no session, or the session holds no record there, it falls back to the declared role. The `orchestrator` owner gate, the foreign copy and `claim` keep their meaning for the slots of the participant they judge: a call that resolves to an address alias is gated at its primary address, because it reads the primary's slot too, so a session that does not own the child's `orchestrator` gets a copy of both slots and marks neither, and `claim` names the child task whose `orchestrator` mailbox a claim takes. A `claim` on a teamlead's child moves the child slot to the claimant and ends the address alias, so the root slot stays with the root record, and the claimant's call naming the root task gets the root orchestrator's foreign copy. A teamlead's call that names its child task returns its root slot too, and the same call naming the root task returns the same mailbox rather than `FOREIGN MAILBOX`. The header of a message from a task other than the call's names that task beside the sender address as recorded there: `### status from teamlead:group-two · task <root id> · <time>`. A body asked by id is looked up in the history of every slot.

**`promptobus_task`, the unread tail of a `send` reply and the Stop guard count the participant mailbox.** `status` prints the sum on the line of the primary address, and on an address alias line `address alias of orchestrator of task <child id> · unread <N> here, counted there`. After a read, no unread remains in either task.

**`digest` pairs by participant.** A question from one participant is closed by a newer answer from the other, address aliases resolved, in any journal of the tree. Root orchestrator and teamlead exchanges use the root journal. `treeAnswered` in `lib/digest.ts` also matches pairs split across journals. `history` stays a view of one journal.

An explicit claim naming a root task can target `orchestrator` instead of the held peer. The peer link must record the caller's exact full session ID and the server must declare `orchestrator`. Prefix matches remain sufficient for their existing mailbox reads, not for this exception. The claim continues through the normal owner gate and join.

### Warden knocks

**One participant, one contact point, one knocking warden.** The contact point lives at the primary address, `wake/<primary address>.json` in the primary task. A handover through any address alias writes there: `registerWake` checks the binding of the record the handover names, then resolves the address alias and writes at the primary. That order is the safe one: the alias record is bound to the teamlead's session, while the gate passes any session on `orchestrator` (`foreignSession` answers `null` for that address, whose own gate is `ownership`). Each task retains its own logical warden loop; [ADR-040](adr-040-shared-workspace-service.md) puts those loops in one physical workspace service. The warden of the primary task counts every slot of the participant, watches the address alias slot directories beside its own, keeps `health` under the primary address and knocks once, with one coalescing window across the slots. A warden skips an address alias record: it does not knock it, does not escalate it to `SILENT`, and does not count it toward its own exit check. A root `teamlead:<slug>` record that is not an address alias, because its pair names two sessions, is knocked by the root warden as any participant of its own. When the primary task is closed nobody knocks the participant, because a teamlead whose child is done has finished; `status` still names unread mail at an address alias slot in an active root.

### What a relift inherits

**Unread mail: the slots belong to the address, not to the session.** A relift on the same address reads the same slots.

**Notification channel.** When binding a replacement session under the task lock, `bindBeforeLaunch` or `recoverTeamleadRebind` removes the prior session's primary contact point and any stale alias point. The warden waits for the new handover. Both Codex entries share the primary point. The root entry sends as `teamlead:<slug>`.

**Claude Code.** A prelaunch binding uses a fresh session-record pointer. The [first proven handshake](../reference/02-host.md#session-identity) binds the session. A competing handshake cannot replace it. Persist can detect a mismatch only when the harness supplies the [actual session ID](../reference/03-cli.md#the-session-id-after-a-lift).

A teamlead receives no pointer. Its first bus call after the child ownership rebind hands over the primary contact point and triggers a knock for waiting mail. Before rebind, `ownership` returns `foreign` and `mayRegister` prevents handover. A session without a pointer can also hand over at the Stop guard.

### The contact list and its enforcement

**The list is the routing policy enumerated.** `contactsOf(home, participant)` walks every task the participant has an address in, every other record of that task and every message type. It keeps each recipient address for which `routingPolicy` allows at least one type, with those types and the task to name. Two addresses of one participant, such as the root orchestrator's `orchestrator` in the root and `root:<root slug>` in the child, form one entry. Direct worker and approver messages require session proof at send time (`requireDirectSender`, `lib/store.ts`).

**The list is given twice.** The lift prompt of a worker, reviewer, approver, teamlead and reporter carries it in a section `Whom you may write`, computed at lift, with a line saying that membership grows during the run. `promptobus_task` prints the current list on a `you may write:` line.

**Enforcement stays in the engine, before the first side effect of a send, behind every door.** Every package path that writes a message reaches the engine's `send` or `sendSync`, and both ask the policy first. The send door adds the list to the two refusals it gives a participant, `policy-denied` and `task <id> has no participant`, so a refusal says where the message may go: `<reason> · you may write: orchestrator (all seven types) in task <id>; approver:<slug> (all seven types) in task <id>`. A process with write access to the store directory can still place a file there; the bus is not a sandbox, and that boundary does not move.

**Every role pair is tested.** The test carries a table written from the routing table of [04-protocol § Addresses](../reference/04-protocol.md#addresses), not computed from the policy. It gives the allowed types for every sender and recipient role of the registry: `orchestrator` of a root and of a child as two senders, `teamlead`, `root`, `peer`, `reporter`, `user`, and one step of each kind. Each pair is a test of its own. An allowed type is delivered, and a refused type is refused with the policy's reason and the sender's list. One more test holds `contactsOf` equal to the allowed cells, so the list and the enforcement cannot drift. The direct pair of a declared owner and the `writes-main-tree` step requires one task but does not require matching slugs (`acceptanceRoute`, `lib/store.ts`).

### Retention

**The participant mailbox has no directory of its own, so it leaves with its slots, each slot with its own journal.** The retention that removes a closed task's journal 14 days after its close removes the slots, histories and `wake/` files in it. A teamlead's child slot leaves with the child journal. Its root slot, and the root's record of it, leave with the root journal, the last of its tasks to close: a root does not close while a child is active. No reference crosses a journal, so pruning a child leaves nothing behind in the root. Nothing new is cleaned and no command is added.

### Sibling mail

`teamlead:a → teamlead:b` lands in the root slot `teamlead-b`. Both senders and recipients must be bound to their child owners and the type must satisfy the [sibling routing rule](../reference/04-protocol.md#addresses). While the alias is valid, the child's warden knocks, its Stop guard counts both slots and a participant read marks the message in the root.

## Consequences

- [The mailbox tests](../../test/teamlead-root-mail.test.mjs) cover delivery, read marks, knocks and claim isolation.
- Every reader of unread mail asks `mailboxOf`. A reader that counts or reads one slot by address reads part of a participant's mail; the tests above hold the guard, the warden, `status`, `promptobus_task` and `promptobus_mailbox` to the participant count.
- A new relation between tasks adds an address alias rule to `mailboxOf` rather than a forwarding rule.
- The warden of a primary task watches directories of another task.
