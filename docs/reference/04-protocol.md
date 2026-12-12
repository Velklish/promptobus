# Protocol

Protocol version: `1` (`src/index.ts` `PROTOCOL_VERSION`). Schemas: `schemas/v1/`.

## Addresses

```
orchestrator
worker:<slug>
reviewer:<slug>
approver:<slug>
```

`slug` is `[a-z0-9][a-z0-9-]*`. See `src/protocol.ts` `isAddress`. The list above is
the orchestrator and the shipped pipeline of the role registry ([§ The role
registry](#the-role-registry)). The grammar admits the slugless `orchestrator`, `reporter`
and `user` and `<name>:<slug>` under any other step-shaped name; which of those names exist
is the registry's answer, asked where a participant is written or addressed. The governance
addresses `teamlead:<slug>`, `root:<slug>`, `peer:<slug>`, `reporter` and `user` are known to it. Teamlead
lifts and `link` register their addresses; `ask` registers `user` in the addressed task on
first use, and `report` registers `reporter` in a root task. Once registered, their routes are the closed table
below. `addrDir` is injective only over admitted addresses —
`reviewer-two:x` and `reviewer:two-x` both give `reviewer-two-x` — so injectivity lives in the registry: `withSteps`
refuses an overlapping declaration and the registry doors refuse an unknown role. The
default routing rule keeps step traffic with the orchestrator. The declared `edits-tree`
owner and the one `writes-main-tree` step of its task may write directly after a reviewer
result is on record; `reads-diff` and other step pairs stay on the orchestrator route.

| Sender | Recipient | Types | Decision |
|---|---|---|---|
| `orchestrator` | any participant of its task | all seven | unchanged |
| any participant | `orchestrator` of its task | all seven | unchanged |
| declared owner | declared `writes-main-tree` step of its task | all seven | the one direct step pair |
| `teamlead:a` | `teamlead:b` of the same root task | `question`, `answer`, `status`, `artifact` | small matters stay between siblings; a change of logic or requirements goes to the root orchestrator |
| `orchestrator` of a root task | `teamlead:<slug>` | all seven | lands in the root slot `teamlead-<slug>`, part of the teamlead's one mailbox |
| `orchestrator` of a child task | `root:<root slug>` of that task | all seven | delivery enters the root's `orchestrator` mailbox as the bound `teamlead:<slug>` |
| `orchestrator` | `peer:<slug>` | `question`, `answer`, `status`, `artifact` | peers ask, never assign; delivery enters the other root's orchestrator mailbox as its peer sender |
| `user` | `orchestrator` of a root or child task | `question` | the person asks that task's orchestrator; `teamlead:<slug>` selects its child task |
| `orchestrator` of a root or child task | `user` | `answer`, `status` | the answer and progress lines in the same task |
| `reporter` | nobody | none | the reporter reads |

**A participant has one mailbox, and its addresses in tasks are address aliases of it**
([ADR-028](../adr/adr-028-participant-mailbox.md)). The mailbox is the set of mailbox slots of its
addresses — each slot is `inbox/<participant id>/` of one task with its `history/` twin — read,
counted and knocked as one (`mailboxOf`, `lib/store.js`). It is keyed by the primary address, the
task and address its lift bound. A teamlead's primary address is its child task's `orchestrator`,
and the root's `teamlead:<slug>` record is an address alias of it while its `childTask` names a
child whose `parent` is the root and the record's session and the child owner are one session, the
proof every write route of the pair asks (`rootTeamlead`). Root mail and sibling mail to
`teamlead:<slug>` land in the root slot and stay in the root journal with their senders; the
teamlead's read of its child task takes them, the child's warden knocks for them, and a mailbox
header from another slot's task names that task. A call that resolves to the address alias is
judged by the owner gate of its primary address: a session that does not own the child's
`orchestrator`, or names none, gets a copy of both slots, marks neither and hands over no contact
point. Every other address is
its own one-slot mailbox.
After a `claim` on the child the two records name different sessions, and the root record is a
participant of its own again: its slot is not part of the claimant's mailbox. A teamlead whose
child is closed keeps root mail in the root slot. The child's `root:<root slug>` record stands for the
root orchestrator: `spawn --teamlead` writes it after the child link. It carries `rootTask` and no
session, so no session sends as it; the routing policy lets it talk to the child's `orchestrator`
only. A send from the child's `orchestrator` to it is written into the root as
`teamlead:<slug> → orchestrator` while the root record and the child owner are bound to one
session, the same proof the sibling route asks. The address carries the root task's
`adapter.slug`, or the slugified root id when there is none. It is slugged, not a bare
`root`, because a reader that predates the address still runs during an upgrade — a
participant's MCP server, a warden — and that grammar admits only `orchestrator`, `reporter`
and `user` bare. Measured with the 0.22.0 CLI on a child journal carrying each form: a bare
`root` record printed `MAILBOX UNREAD: the record address is invalid` in `status`, a
`root:root` record printed an ordinary `root:root · unread 0` line, and the MCP `task` and
`mailbox` calls and a warden round completed on both. Earlier versions wrote root mail into the
child as `root:<root slug> → orchestrator` with the root id as `originTask`; that mail is read in
place in the primary slot, and the digest pairs it across the two journals
([03-cli § Digest](03-cli.md#digest)).

The specific `peer:<slug>` rule takes priority over the generic participant-to-orchestrator row:
peer-to-orchestrator sends also need a reciprocal link and use only the four types in the peer row.
The `user` and `reporter` rows take the same priority over generic vertical traffic.
A teamlead cannot grant the reporter a send route. The reporter-only MCP `promptobus_ask`
uses a proven reporter session binding, then writes a `question` as `user`
to its root orchestrator; `promptobus_digest` and `promptobus_status` use the same proof for
reads of that root tree. The terminal `ask` command still refuses every
participant identity, including the reporter, and `promptobus_send` still
refuses a reporter sender at the routing policy.
A teamlead pair is a sibling pair only when both records in the root point to child tasks whose `parent`
names that root and whose owner sessions match the teamlead bindings. A peer route needs a
`peerTask` link in both roots, with each peer record bound to the other root's owner session.
`link` writes those records under the two task locks in task-id order; the route stays
closed if a crash leaves only one record. `unlink` removes both records without changing
the messages already in either journal. An orchestrator send to its `peer:<slug>` address
is delivered to the other root's `orchestrator` mailbox with the sender recorded as
`peer:<source-slug>`. Its artifact belongs to the destination task, and that task's
warden can wake its owner for actionable mail. A direct send into the other root as its bound peer address uses
the same reciprocal-link rule. Each routed peer message records `originTask`, the source
root's id, beside `task`, the destination root's id. The field is optional in the v1
message schema so journals written before it remain readable; new peer sends always write it.
It persists through unlink and later links to roots with the same slug. See
[03-cli § Link](03-cli.md#link).

Other pairs are refused with the root orchestrator as the route. A direct sender must
already be registered in that task and its recorded binding must positively hold the
calling session, including an exact session-record pointer before or after the harness id
is written. Direct messages bypass the orchestrator's unread mailbox but remain canonical in the task's
`messages/` journal and the addressed histories. The CLI and MCP surface pass one
recipient. The engine can fan out to many; that path is not exposed on
`promptobus_send`.

**A participant is told whom it may write, and the list is the routing policy read, not a
second rule** ([ADR-028](../adr/adr-028-participant-mailbox.md)). `contactsOf` (`lib/store.js`)
asks the policy for every message type, from each address of the participant's mailbox to every
other record of that address's task, and keeps each recipient with at least one allowed type,
those types and the task to name. Two addresses that reach one participant form one entry: for a
teamlead, the child's `root:<root slug>` and the root's `orchestrator`. The lift prompt of a
worker, reviewer, approver, teamlead and reporter carries the list in a `Whom you may write`
section, computed at lift from the records the participant will hold, its own binding taken as
held; a participant lifted later is not in it. `promptobus_task` prints the current list on a
`you may write:` line for the record the calling session holds in the named task. A send the
policy refuses, or one naming an address the task does not list, ends with
` · you may write: <list>`, for example
`orchestrator (all seven types) in task <id>; approver:<slug> (all seven types) in task <id>`.
The engine still refuses before the first side effect of a send, behind every door. The direct
pair of the declared owner and the `writes-main-tree` step is a pair of roles in one task: the
policy does not compare their slugs.

**A session holds one address per task, and the sender is resolved per task.** Both doors —
`promptobus send` and `promptobus_send` — ask `senderFor` (`lib/store.js`): among the
participants of the task the call names, the sender is the one whose record the calling
session PROVABLY holds (`holdsSession`, `src/protocol.ts`). The `orchestrator` record is held
by its recorded owner; any other record by the `sessionId` its lift wrote, by its short
`session` as a prefix when no full id is on record, or by its exact `sessionRecord` pointer.
The pointer is accepted only after the driver record proves the same physical home and exact
task and address. Claude Code receives its chosen `--session-id` UUID before launch; Codex and
Cursor bind their record pointers before launch and keep them when the harness id arrives.
The MCP resolver uses the pointer until the driver record id matches the participant's
full or short id binding, then uses that id for a session's other task records.
A record with none of those bindings may be read and is never sent as. `foreignSessionOf`
stays the reading rule — it answers `null` for an
unbound record, which is right for "is this proved foreign" and wrong for "is this mine".
`PROMPTOBUS_ROLE` is a hint. When it names a record the session holds, it picks that record
on any task — it grants nothing, it chooses among what is already proven. On a call to
`PROMPTOBUS_TASK`, or when no task is declared, it also binds: the sender must be the declared
address, and a disagreement is refused naming both; on any other task a hint the session does
not hold is ignored and the record alone decides. Nothing falls back to `orchestrator`,
a task with no recorded owner has no provable orchestrator, and a session with no record in a
task cannot send there — `sendMessage` refuses a sender the task does not list, and no message
registers one ([ADR-019](../adr/adr-019-session-address-per-task-lands.md)).

## Message types

`task`, `status`, `question`, `answer`, `artifact`, `result`, `review` (`MESSAGE_TYPES`). The exported `MESSAGE_TYPES` and `MESSAGE_TYPES_V1` names are the same frozen readonly list: consumers can enumerate or copy it, but cannot add, remove, or replace a type and thereby change validation for the process.

**Whether a type asks its recipient for an answer is part of the protocol, not a habit.** The ordinary type rows come from `ANSWER_EXPECTED` in `lib/answers.ts`; its two readers are the loop guard and `promptobus status`. The `user` row is the orchestrator's narrow exception, read by `unansweredUserQuestions` in the same module.

| type | answer expected | what the answer is |
|---|---|---|
| `task` | yes | the hand-over of work: a `status` on taking it, a `result` when it is done |
| `question` | yes | an `answer` |
| `question` from `user` to `orchestrator` | yes, for the root or child orchestrator | an `answer` to `user`; a `status` or another send does not settle it |
| `review` | yes | a `result` with the notes closed |
| `result` | yes | the hand-over that asks for acceptance: a `review` with notes, or silence once accepted |
| `status` | no | nothing. A status is one-way — the sender must not end its turn waiting for an acknowledgement |
| `answer` | no | nothing; it is itself the answer to a `question` |
| `artifact` | no | nothing; the file is named in the message that carries it |

Two limits on reading that table. It says what a type asks for, not what a participant owes: the orchestrator owes only the `user` question named above, while other addresses follow the ordinary rule ([Guard and warden](03-cli.md#guard-and-warden)). Not owing an answer does not remove the need to read. Unread mail can escalate to `SILENT`; for an owner inbox with only readable progress `status`, the warden neither knocks nor escalates to `SILENT`. The progress stays unread and visible. Other actionable mail still wakes and escalates normally; an unreadable inbox remains conservatively actionable.

When one session orchestrates several tasks, a user question in any of them holds that session's bound turn after its mailbox is read. Only an `answer` to `user` in the task where the question landed clears that debt.

Stored v1 messages carry `sender` and `recipients` as normalized participant IDs, the same values used for mailbox directories; they do not carry the caller's bus address spelling. For example, `worker:demo` is stored as `worker-demo`. Match a stored message by converting the address with the same normalization before comparing it.

`glanceInbox` only lists unread records; it does not consume them. A wait for a participant's verdict must match both the normalized `sender` and `type`, rather than treating any `result` as that participant's message. Current-assignment gates use `engine.facts(task)`: after recovery outside the commit lock, it reads task metadata and canonical messages under task then message-commit serialization. Unresolved intents and broken committed records refuse the snapshot, including a live writer or a partial intent without a lease. A newer committed assignment must not disappear behind an older visible assignment/result. `inspectInbox` and strict history remain available for their own views; their union is not a complete committed-facts snapshot because refs move and a committed intent may not yet be materialized.

A `result` body opens with a fixed four-line header — what was done, the gate command with its exit code, what is left open, what needs a decision — inside a bound of 2400 characters, and everything past it is attached as an artifact the header names; the shape, the numbers and the gate record that goes with it are in § Artifacts, and the rule itself is stated in the participant preambles rather than in a consumer's rules.

`artifactPath` on send is an absolute file path for ordinary file attachments. The file is copied into the task store. The message links its artifact metadata ID; the reply names the landed file. Native reviewers instead use the inline checkpoint below and cannot export a file path.

During a consuming mailbox read, a filesystem refusal while reading or moving one record is reported with the errno in `BrokenNote.code` and leaves its ref in place for a later consuming read. The same pass still returns every message it already moved to history. The unread ref keeps the mailbox unread, so the warden repeats its knock until the filesystem condition is lifted. `recover()` applies the same per-record rule to an unreadable intent: it reports the errno, leaves the intent in place, and continues through the other intents and tasks. Only a record that was read and found malformed is moved to `broken/`.

`glanceInbox` reports a filesystem refusal as a `BrokenNote` without moving the ref; the bus adds a postcard line naming the errno and ref, and the participant status repeats the health mark until a later glance reads it. A record that does not parse is named the same way, with `schema-invalid`, and the glance still does not move the ref. A diagnostic note does not mark that unread ref successfully previewed. If it later becomes readable, its original identity remains eligible for a message stub; notification coverage never marks mail read.

## Store layout

A task may carry `parent`, the id of a root task. The root's `links/<child-id>.json`
is a creation intent: it stores the child journal and the `teamlead:<slug>`
participant that belongs in the root. The child's `orchestrator` stores the
session in `metadata.owner`; the root's teamlead stores the same full session
in `metadata.sessionId`, so either address can pass the sender gate in its own
task. A child cannot name another child as parent. A task without `parent` is
a root and needs no teamlead.

The engine receives either a workspace `root`, which resolves to `<root>/.promptobus`, or the store `home` itself. It never searches for a root or reads an environment variable. Under `tasks/<task-id>/`, `task.json` is the journal; `messages/` holds canonical messages; `intents/` holds open fan-outs; `inbox/<participant>/` is unread mail; `history/<participant>/` is mail that was read; `blobs/` holds immutable SHA-256 payloads; and `artifacts/` holds their metadata. A task journal lock is `.lock/`. An open intent has a neighbouring `<id>.owner` lease. `broken/inbox/<participant>/`, `broken/artifacts/`, and `broken/messages/` isolate malformed records without taking the rest of the task down. The adapter's `files/` directory is a human-facing sidecar, not an engine v1 path. One `inbox/<participant>/` is one mailbox slot; a participant whose addresses span tasks reads, counts and is knocked for all its slots as one mailbox ([§ Addresses](#addresses)), and the engine itself stays per task.

Participant settings and launch sidecars use `participantFileStem`: a worker keeps
`<slug>`, while every other slugged address of the registry uses `<name>-<slug>` —
`reviewer-<slug>`, `approver-<slug>`, `teamlead-<slug>`, `root-<slug>`, `peer-<slug>` and a declared
step's. `reporter` is the sole bare address with a participant file stem:
`participantFileStem('reporter')` returns `reporter`. A worker name that begins with one of those prefixes, or that equals a slugless
address — `orchestrator`, `reporter`, `user` — is refused and the refusal names the role,
so two addresses cannot name the same sidecar.
`orchestrator` and `user` have no participant file stem. `done` removes contact
points for all three bare addresses by address. Its secret-file sweep skips
addresses without a participant file stem; for a dead reporter session it
removes the mcp-config, settings and participant directories as for any other
stemmed participant. Their participant records and mail remain in the task
journal.

Canonical messages, intent records and inbox or history references are hard links to one inode. Artifact blobs are immutable content-addressed payloads: multiple metadata records may name one blob. Immutability does not set their retention; `done` removes a whole closed task and its blobs past the age threshold, and a live-task `sweep` leaves artifact records, `files/` entries and blobs on the journal.

**Task, message-commit and artifact publication locks guard different things.** `.lock/` is the task journal lock: journal writers take it, and so does a piece sweep for its destructive stretch, worktree removal included. An ordinary message send takes the task lock, then the store-local `.message-order-lock` for order reservation and intent publication; recipient ref placement stays outside that short commit section. `.lock-blobs/` separately guards artifact payload publication and metadata. Artifact streaming stays outside the message-commit section. The earlier roughly half-millisecond artifact-lock measurement predates message-order serialization and does not measure the current send path.

The publication lock exists because the window between a payload and its record has nothing in it that names the payload: `stashBlob` finds an identical payload already there (`EEXIST` is dedup), and until the record lands a reader of the store sees a blob no record and no second link claims. Under the lock that window is not observable: publication either has not started or the record is already there. **`blobNamed` in `src/v1/artifacts.ts` is the one answer to "does anything still name this payload"** — a metadata record of the task, or a hard link beyond the blob file itself. `orphanBlobs` asks it and hands it one snapshot of the records rather than re-reading them per blob — that was measured at 400 artifacts, 3.8 s against 16 ms. The snapshot is read after the lock is in hand, so a record that landed while publication waited is in it. A piece sweep removes the worktree and the branch. Artifact records, `files/` entries and blobs stay on the journal.

**Publication holds the lock across an `await`, and that changes what a nesting licence may mean.** `withDirLock` lets a call nested inside this process's own critical section straight through, because a synchronous stretch cannot be interleaved and the nested call IS the same section. An `await` breaks that, so `withDirLockAsync` neither asks that licence nor hands it out: asynchronous holders of one lock path queue inside the process and each takes the directory in turn. A synchronous take arriving over a live asynchronous holder of the same process is refused outright rather than waited out, with its own code `lock-self-async` and not `lock-busy`: that one means "wait and retry", and here the wait is `sleepSync` and would block the very loop that has to release the lock. Waiting for a FOREIGN process differs by caller too: a synchronous take sits the hold out with `sleepSync`, because it has nothing else to do, while an asynchronous one awaits a timer — freezing the loop there would stop every other timer of the sender's own session for the length of a foreign hold, and a published asynchronous API has to behave as one. Two answers to that one question is the defect it replaced — the sweep read the link count, the engine read the records, and a payload could be nobody's to one of them while the other still held it. The full task tree and the safe deletion boundary for these paths are listed in [01-overview](01-overview.md) § Store home.

`promptobus sweep <address>` is the one cleanup that works inside a LIVE task, and it stays outside the engine for that reason: `engine.prune` refuses on an active task, and the moment one piece is accepted the task is active by definition. It removes the participant's worktree and branch. Artifact records, `files/` entries and blobs stay on the journal. It never removes a canonical message, an inbox or history reference, a `waits/` sidecar, `health.json`, `supervisor.log` or `stalls.json`. A re-send of the same payload writes it again. A `files/` entry is addressed by the `filename` the record carries, which `sendSync` fills from the adapter's placement callback AFTER the digest, so a second send of one payload is recorded under the numbered name that actually landed. Which record an entry belongs to is then proven by the inode the two share, because a name without that proof could name a foreign file and an inode without the name cannot separate two entries of one deduplicated blob. The command is in [03-cli](03-cli.md) § Status, done, sweep, dismiss, history.

## Fan-out

`send` validates the active task, sender, recipients, message type, body and routing policy before its first side effect. If an artifact is present, its name is checked first; the payload is then streamed or read once into a content-addressed blob and its metadata is validated and written before the message. The same checks apply to `sendSync`.

Close and new message commit serialize under the same task lock. After staging,
the sender rereads task activity under task then message-commit lock. If close
commits first, both send variants refuse with typed `task-closed` before reserving
an ID or creating an intent. The refused send creates no canonical message,
mailbox/history ref or activation event, and does not advance assignment boundaries.
Close does not wait for an already admitted artifact stream to finish.

Published artifact metadata, blobs and adapter file links remain on that refusal
because another committed message or intent may already reference them. A refused
message therefore does not imply that its already-public artifact was removed.
Shared deduplicated bytes and pre-existing links remain valid; normal retention
owns their removal. Private temporary files from a failed stream are cleaned by
the existing blob writer, and its original source error remains the send error.

A committed intent may finish fan-out and recover on a done task. Once the intent
exists, an error during assignment metadata publication or recipient placement
leaves that message and its attachments recoverable. Recovery does not apply the
new-publication activity check. The barrier orders message commit against close;
it does not prove that external calls or provider processes have ended. See
[ADR-039](../adr/adr-039-terminal-send-barrier.md).

The message commit point is the exclusive creation of `intents/<id>.json` with `wx`. The intent is the complete canonical message, including recipients, and the sender writes `<id>.owner` beside it as a best-effort lease. The engine then links the intent to `messages/<id>.json`, links one reference to each recipient's inbox, and removes the intent and lease only after every reference exists. Each link is idempotent: `EEXIST` means the neighbouring pass already put that link. Hard links must stay on one filesystem; a lawful refusal is the typed `link-refused` result and leaves the intent open for recovery.

The engine returns `ActivationEvent` values after the fan-out is on disk. It does not wake participants itself: the supervisor and driver activate each recipient independently. A message can therefore be fully durable while activation is still pending.

## Recovery

Task-link recovery runs before message fan-out recovery. Under the root journal
lock it reads each `links/` intent, creates a missing child journal, registers
a missing teamlead participant, and removes the intent after both exist. The
`links` result names each repaired parent and child and which half was missing;
`linkFailures` names an intent that remains for another pass. A child link
fault hook fires after the child journal write and before the parent journal
write, so the suite can prove this recovery path.

`recoverTask` walks unclosed `.json` intents and repairs the missing canonical link or recipient references. It checks both `inbox/` and `history/` before adding a reference, so a message already read during a crash is not delivered a second time. A lease from the same host can identify a dead owner; an intent older than `INTENT_STALE_MS = 30_000` milliseconds is abandoned regardless of its lease.

The recovery result separates repaired fan-outs, activation events, unreadable records and failed materializations. A filesystem refusal such as `link-refused`, `dir-blocked` or `dir-occupied` leaves the intent for a later pass; if both the intent and canonical message have disappeared at materialization, the failure is `intent-lost` and is not retried. A canonical-directory mkdir `ENOENT` is not that disappearance: the intent file is still there, the refusal is `dir-occupied`, and the next pass delivers once the dangling symlink is gone. A malformed intent is isolated in `broken/messages/`, while a newer schema stays in place as `schema-version-unsupported`. Recovery continues through neighbouring intents and tasks; unrelated exceptions escape. Orphaned `.owner` files are swept after the same directory listing. The stable contract marker for `consumer-cli` lint is `intent-stale-ms: 30` (seconds).

## Validation

The optional `parent` is a task id string, not an embedded task. The schema
and runtime validator reject a child journal carrying a `teamlead` role or a
`teamlead:` address. The runtime also rejects self-parenting; JSON Schema
cannot compare the values of `id` and `parent` in one record. Creation checks
the named journal under its lock: a child cannot become a parent, a closed
root cannot take a child, and the full teamlead session must equal the child
owner session. A task's parent is immutable after creation. An unfinished
link blocks another child creation until recovery, reserving its teamlead
address. Closing a root refuses while a child is active or a link intent is
unfinished, naming the child. Closing a child leaves the root's teamlead
participant and correspondence intact.

Runtime validation is implemented in `src/v1/validate.ts`, not by reading the JSON Schema files. The four models are `task`, `participant`, `message` and `artifact`. The validator checks the version first, rejects unfamiliar fields, then checks required fields and their grammars; a newer record returns `schema-version-unsupported`, while malformed data returns `schema-invalid`. `requireValid` turns the verdict into a typed `PromptobusError` before a write, so invalid task, participant, message or artifact data never enters the store.

The task and artifact records use schema version `1`, messages use protocol version `1`, participant ids and task ids are bounded ASCII names, message recipients are non-empty and unique, message types come from the frozen v1 list, and artifact metadata points only to a `blobs/<sha256>` path. A reader isolates malformed records when the operation allows it; it does not treat a newer record as corruption or silently migrate it.

**A rule about what may be WRITTEN does not belong here.** Record validation runs on every read — `readInbox`, `peekInbox` and `history` alike — and a schema-invalid record is moved to `broken/inbox`, so a constraint added to this list reaches backwards over every journal already on disk and stops delivering records an earlier release wrote lawfully. The `type=artifact` invariant is the worked example: it is enforced at the write, in the engine's `prepare` and at the tool boundary, and record validation stays silent about it, so a `type=artifact` record written before that refusal existed still reads as written. Tightening this list is a protocol-version change, not a patch.

## Fault injection

Child creation writes a complete temporary journal, then publishes it with an
exclusive hard link. A crash before publication leaves the root's link intent
but no partial child journal. Recovery creates the child from that intent and
then registers the teamlead; a malformed intent is named in `linkFailures`
without stopping recovery of other links.

`task-link-publish` fires after the temporary child journal is complete and
before exclusive publication; `task-link` fires after publication and before
the root journal write. Their contexts name the child, and a throw leaves the
creation intent for `recover()`.

`EngineOptions.faults` accepts the test-only `FaultHook`; production does not supply it. Fan-out hooks run after durable `validate`, `blob`, `artifact`, `intent`, `canonical`, `ref` and `close` steps. The `read` hook marks the completed mailbox read. Read hooks run immediately before their named filesystem operation: `task-read`, `artifact-read`, `intent-read`, `inbox-read` (with `mode: "read"` for consuming reads, `mode: "peek"` for a foreign session's copy `mode: "glance"` for warden glances and `mode: "inspect"` for validated non-consuming inspection) and `history-ref` — `artifact-read` fires before both the metadata read and the blob read of an artifact, and its `file` context says which; `intent-materialize` runs after intent validation and immediately before recovery materializes the message. The `mkdir` hook runs immediately before the directory create inside a fan-out link, for the canonical message and for each recipient reference; `target` is that directory and `to` is the link, and a throw there is classified as the directory refusal. A hook throw models a crash or filesystem refusal at that boundary so the suite can prove recovery without changing production behaviour. The warden's `supervisorRound` supplies its own `faults` option for the glance because `engine.glance` does not pass the engine hook. The artifact seam covers the direct reads only. The bulk listing — every caller of the exported `listArtifacts` — takes no fault hook.

[Engine tests](../../test/v1-engine.test.mjs) distinguish a missing child
journal from a published child whose parent still lacks the teamlead link.
They also retry the one message left unread after an inbox read or history
rename fails. [Writer races](../../test/v1-races.test.mjs) exercise real
process death and competing recovery. Each child reports readiness before
the parent releases the writers. The tests check exit codes before counting
messages and delivery events.

## Engine

`openEngine({ root, policy })` or `openEngine({ home, policy })`. Exactly one of `root` / `home`. `policy` is required at open: a callback `{ allow: true } | { deny: true, reason }` per sender/recipient pair. Before opening or reading journals, `openEngine` runs `inspectStoreMigrationState(home)` and refuses unfinished conversion markers with `schema-invalid` (including symlinked parents, aliased homes and dangling marker symlinks). Callers that need to inspect migration markers without opening a journal call `inspectStoreMigrationState(home)` directly from `promptobus` or `promptobus/integration`.

The optional `EngineOptions` fields are:

- `now?: Clock`: a `() => Date` clock for record timestamps; the default reads the current time.
- `faults?: FaultHook`: the test-only fault-injection callback described above; production omits it.
- `recover?: boolean`: defaults to `true` and runs recovery at open. With `false`, the caller invokes `recover()` explicitly to inspect its result.
- `cli?: string | null`: the reader/Host version for journal compatibility diagnostics; the default is `null`. The package version is independent of this reader/Host version.

The engine does not wake anyone. It returns activation events. The warden and the driver wake the session.

Recovery is local to one intent. `RecoverResult` carries `repairs`, activation `events`, unreadable `broken` records, and `failed` fan-outs. A classified hard-link refusal adds `{ task, message, code: "link-refused", note }` to `failed`, leaves the intent for the next pass, and continues through the other intents and tasks. If materialization finds that both the intent and canon are gone, the same entry instead carries `code: "intent-lost"`: the message is permanently lost and will not be retried, but recovery still continues. Neither result aborts `openEngine({ recover: true })`. Other exceptions escape; recovery does not hide programmer errors or broaden the filesystem refusal taxonomy. A classified refusal while creating a recipient inbox directory uses the same `link-refused` classification, leaves the intent for retry, and does not abort open-time recovery. Mkdir errnos outside that hard-link list are classified only for this set: `EROFS` and `ENOSPC` are `dir-blocked` (delivered once the volume is writable again, or has space); `EEXIST` and `ENOTDIR` are `dir-occupied` (remove or move the stray file the error names); `ENOENT` and `ELOOP` are `dir-occupied` on the canonical directory and on a recipient directory (a dangling symlink, or a symlink loop). A `dir-blocked` refusal tells the sender the message is already committed and is delivered once the volume is writable again or has space, and a `dir-occupied` refusal says it is delivered once the path is clear; either way the sender must not resend. Any other mkdir errno escapes raw. A link `ENOENT` — the intent file itself gone, and no canon — is still `intent-lost`. The classified codes carry the errno and the path, leave the intent open, and do not abort open-time recovery. The no-argument `recover()` and `history()` operations cover readable tasks only; callers that need unreadable task journals pair them with `listTasks().broken`, while `RecoverResult.broken` remains for unreadable records inside a readable task.

The bus adapter opens with implicit recovery disabled, calls `recover()` once on the first access to a store in the process, and prints warnings for repaired fan-outs, unreadable records, retryable refusals, and permanent message loss before caching the engine. Both failure classes are therefore visible while `status`, `history`, `done`, the warden, and MCP calls can still open the store. A later process retries a retained `link-refused`, `dir-blocked` or `dir-occupied` intent.

Every entry point selects `host.version` for the store home it will actually use. CLI dispatch selects it for the host-home commands (`spawn`, `review`, `status`, `done`, `dismiss`, and `history`); the warden, guard, MCP server and `send` select it after resolving their own home. An explicit `bus()` open without a reader version is a programming error, and engines are cached by store home and reader version, so an earlier access cannot leave a later reader using the wrong diagnosis vocabulary. A low-level adapter helper that reaches an unselected home warns once that it has an unversioned reader.

New orchestrator records carry the selected version when a task is created and when its mailbox is claimed. If no version was selected, those writers warn with the home and record and leave `mechanismVersion` absent instead of inventing a release. If a participant record has unfamiliar fields and was written by a newer mechanism, the refusal is `schema-version-unsupported` and names both the writer and reader versions; prerelease and build suffixes are ignored for this newer-than comparison, while the original version strings remain in the diagnosis.

Mail is kept until read. Read is a rename from `inbox/` to `history/`. There is no exactly-once processing after that.

## Participant metadata

The v1 record's own fields are `id`, `role`, `harness`, `mode`, `sessionRef`, `capabilities`. Everything else the adapter writes about a participant lives in `metadata`, which the core does not look into, and the door into it is the accessors of `src/protocol.ts` — not a scatter of `p.metadata.<field>` reads.

`capabilities` is the driver's snapshot at lift time: `spawn`, `attach`, `activation`, `inspect` and `stop` are required; `denyTools`, `mcpDenyTools`, `systemPrompt`, `sessionList`, `enter`, `workerLift`, `reviewerLift`, `teamleadLift`, `reporterLift`, `approverLift`, `launchReservation` and `managedHttp` are optional. Those optional flags are additive contract extensions: a record from before any of them appeared remains readable without the field.

`metadata.routing` is one such field: the decision a lift made under `--strategy` ([03-cli](03-cli.md) § Model routing). It is written by `spawn` and `review` at the lift and read by `promptobus status` through `routingOf`, and it carries the strategy, the role, the tuple (`tupleId`, `harness`, `model`, `effort`), the chosen candidate's `score`, `strategySource` when the strategy came from a merged `defaults.strategy` rather than from a flag — absent when a person typed one, because there is nowhere else that value could have come from — the `snapshot` the pick was made on (`takenAt`, `ageSec`, `source`), the `windows` applicable to the chosen tuple with the `usedPercent` they had at that moment — the starting value the spend of a run is later read as a delta from, empty when the harness reported none — the `warnings` as codes, `nearLimit` — one `{ harness, usedPercent }` per `near-limit` warning, present only when one was raised, which is what lets the routing line print `near-limit codex 96 %` — `nearlySpent` — one `{ harness, pool?, usedPercent }` per harness, or per pool where the excluded window's scope names one, whose tuples left selection as `window-nearly-spent`, at the highest used percentage among them, present only when one did, printed as `window-nearly-spent codex 96 %` or `window-nearly-spent cursor api 72 %` — and the `constraints` with `applied`. An unrouted participant has no such field.

**The protocol version is not raised for it.** `metadata` is declared open in `schemas/v1/participant.schema.json`, so a record carrying a routing decision is readable by a mechanism of any version — which is exactly what that field exists for. A routed run is not migrated to and not migrated from: the decision describes the lift that happened, and a reader that does not know the field ignores it.

## Artifacts

An artifact is attached to a send. There is no separate upload command. **A message of type `artifact` always carries a file**: `send` refuses `type: "artifact"` with neither `artifactPath` nor the native reviewer inline checkpoint below, and the refusal names the missing source. The refusal stands in `sendMessage` (`lib/store.js`), where both callers meet — the `promptobus_send` tool and the `send` command ([03-cli](03-cli.md) § Send) — so both are refused in the same words. The engine holds the same rule one layer down, so a message built past the adapter — through the public `send`/`sendSync` — cannot claim an attachment it does not carry: `prepare` refuses `type: "artifact"` that names no file at all, before the first side effect, and the refusal names both fields that can name one — `artifact` for a new attachment and `linkArtifact` for one already in the task. Linking satisfies the invariant, and the id is checked rather than trusted: `prepare` asks whether that artifact record is in this task and refuses `artifact-not-found` naming the id when it is not, so an id of the right shape pointing at nothing cannot write the very message this refusal exists against. Presence is asked without reading the record — `readArtifact` sets a corrupt one aside, and prevalidation leaves the task exactly as it found it; a broken record is classified by whoever reads it next, not by a send that may yet be refused by the routing policy. `finish` then writes that id into the record, and no second blob is stashed for bytes the task already holds. **The invariant is held at the WRITE and only there.** Record validation is deliberately unchanged: a reader isolates a schema-invalid record into `broken/inbox`, so binding the two fields in `validate` would reach backwards and stop delivering `type=artifact` records that earlier releases wrote without a file — records that exist in live journals. A record of that shape reads exactly as it was written, and no send can produce another. What the file holds is not judged here; the gate record and the handover record are checked against their own schemas, below. Blobs are content-addressed (`blobs/<sha256>`) and immutable inside one task. Missing metadata or a missing blob is `artifact-not-found`; metadata or a blob that exists but cannot be read with an errno other than `ENOENT` is `artifact-broken`, with the errno in `context`. The same `artifact-read` hook runs immediately before each metadata or blob read, and its `file` context distinguishes the two. Unparseable metadata and parsed metadata that violates the current schema are `schema-invalid` and are set aside in `broken/artifacts` when the move succeeds; metadata from a newer schema is `schema-version-unsupported` and stays in place. A blob whose digest or size differs from its metadata is `artifact-integrity`.

The name a sender passes is not always the name the artifact gets. Leading dots are dropped (`.gates-t2.json` lands as `gates-t2.json`): a hidden file is missed by an ordinary listing and by a `*.json` glob, and a reviewer handed that folder as its source of evidence reported a record that was there as absent — measured live, one name. A name of nothing but dots has no visible form left and is refused to the sender rather than landed hidden. Then `placeFile` takes the next free number on a taken stem (`report.md`, then `report-2.md`), and the numbering runs on the name that LANDS, so two sources differing only by a leading dot take two names instead of one silently shadowing the other; a name a mechanism file of the folder already holds is a collision like any other and is numbered the same way. The send reply prints the name that landed. A worker or approver that will name an artifact in its result sends that artifact first as its own message, reads the landed name from the immediate bus reply to its own `promptobus_send` call for that artifact — not from the path passed and not from the orchestrator — and, without ending the turn, puts that name in the result header. A reviewer cannot attach a file: file writes are disabled for it, so it cannot produce an artifact of its own — but it may cite a landed filename another participant sent, for example the author's gate record in its **Gate** line.

**A repeat of the same bytes is said out loud.** Blobs are content-addressed, so sending the same payload twice is lawful and costs nothing — two names, one inode. The send reply names the file that already holds those bytes (`the same content as report.md`) and, where the hard-link count is readable, how many names the payload now has. The line is assertive rather than a warning: the repeat is legitimate and often deliberate. What it answers is the one thing the sender cannot see — a participant who believed they had sent a corrected file got a reply indistinguishable from the reply to a new version, and the mechanism held the fact that would have said otherwise. The reading is of CONTENT: the same bytes under a different source name are still a repeat, and different bytes under the same source name are not.

**Hand-off order is machine-visible.** A claim is a landed filename that appears in the **Gate** or **Decide** line — dotted prose that matches no task artifact is not a claim. `send` refuses a landed name with no `artifact` message from any sender; citing another participant's landed file is lawful. The canonical result carries one metadata id in its `artifact` field — the first claimed landed name in header order that this sender also sent as an `artifact` message — using the frozen v1 field, not a new schema key. A citation with no own `artifact` message leaves the field unset. A result with no landed-name claim is lawful and is not judged. The loop guard adds a second case answer expectation cannot see: a gate-record artifact (`gates-<slug>.json`, with `numberedName` when the stem collides) sent since the last turn end with no `result` from the same sender in between holds the turn until the result goes out.

**An address's attachments are visible to its reviewer.** Every artifact an address sends into a task before `review` runs is listed in that address's review subject by landed name, type and send moment, taken from the journal rather than from a name pattern; one sent after that moment arrives with the next re-review ([03-cli](03-cli.md#review) § Review).


### The result hand-off

A result body is at most `RESULT_BODY_MAX` = 2400 characters and opens with four lines — **Done**, **Gate**, **Open**, **Decide**. The four lines are the whole form; what grew beside them is the evidence, and it travels as records rather than sentences — [the gate record](#the-gate-record) for what was run, which a worker and an approver both carry, and [the handover record](#the-handover-record) for why that run means anything, which is the worker's alone: an approver merges rather than writes code, and its own gate run is the integration gate. Everything past that bound travels as an artifact; a worker or approver sends it before the result so the header can name its landed filename. The number is measured rather than chosen: five real result bodies already written in this shape ran 1035, 1389, 1674, 2045 and 2100 characters, against a median of 5254 over 1151 free-text results, and a bound below what already worked would make the rule the defect. The worker, reviewer and approver preambles state it from one constant in `lib/handoff.js` — a number written twice drifts, and one role would then hold a different rule from another.

Before the gate record and the handover record are sent, the worker runs `npm run schema-skew`. A refusal there means the running bus would reject the record, so the record stays in the shape the installed schema already accepts. What the check compares, and why a new field waits for the next release, is under [the gate record](#the-gate-record) and [the handover record](#the-handover-record). The command is not a project gate.

The rule lives in the preambles (`lib/spawn.js`, `lib/review.js` and `lib/approver.js`) and not only here, because a convention kept in a consumer's own rules is not delivered to a participant this package lifts.

Evidence of a check is the command, its exit code and the gate count in the participant report and in `result.md`. The repository gates — the commands `backslop gates` runs — and the package's own live scripts do the checking. A bespoke verification harness is not that evidence. The orchestration skill forbids wrapper scripts, receipt files, hash manifests and frozen review packets beyond the package's own tools and repository fixtures. The BB participant skills state the same ban and keep the BB evidence recipe. A task's closing criteria must be checkable on the current machine. A live measurement that needs an unavailable resource (another OS, an exhausted limit, an owner action) moves to a child card, and the parent closes on the checkable part.

<!-- quote:../../skills/orchestrate/SKILL.md -->
Evidence of a check is the command, its exit code and the gate count in the participant report and in `result.md`. The repository gates and the package's own live scripts do the checking. Native participants prove a check by the command, its exit code and the gate count in the report and in `result.md`. Do not build a bespoke verification harness. The orchestrator does not add wrapper scripts, receipt files, hash manifests or frozen review packets. Nobody adds their own wrapper scripts, receipt files, hash manifests or frozen review packets beyond what the package's own tools and repository fixtures already define.

A task's closing criteria must be checkable on the current machine. A live measurement that needs an unavailable resource (another OS, an exhausted limit, an owner action) moves to a child card, and the parent closes on the checkable part.
<!-- /quote -->

**The Gate line is never omitted.** A gate that was not run says `not run, because …` with the reason; an omitted line reads as a green one. The line "gates N, green M" counts by command, and only the entries whose `tree` and `dirty` match the tree the line is about — a worker's clean HEAD, an approver's merged tree. Entries on other trees are history and are not counted. N is the number of distinct `command` values among those gate entries — an entry with no `kind`, or `kind` `gate`. Different spellings of one command are different commands; keep one spelling. M is how many of those have a latest entry that exits 0. An entry whose `counts` carry `gates` and `green` is the aggregate itself, not a gate, and is not counted in N. When the record has no per-command gate entries, the runner entry's own `gates` and `green` are the line. When per-command entries exist, they are counted by command and must agree with the runner entry when the record has one. An entry with `kind` `verification` is a card's own run and is left out of both. After the aggregate, the Gate line names each verification run with its exit code, or says "verification K, green L". A reviewer writes that line on every report it sends — it runs nothing by [ADR-009](../adr/adr-009-reviewer-resolves-no-discrepancy.md) — which is why the line cannot be read as an escape hatch: it is the normal state of the role that runs no gates. An approver may cite another participant's landed artifact in the **Gate** line — the worker's gate record is the usual case — while its own overflow and gate record still bind only to its own send.

**The native overflow rule is the worker's and the approver's, not the reviewer's.** A worker's and an approver's body is bounded and what does not fit is attached; a native reviewer cannot attach anything — file writes are denied to it, and its own isolation text forbids publishing an artifact — so its bound covers the header alone and findings follow it unbounded in the same body. BB caps every send body and uses [bounded reviewer reports](#bb-bounded-reviewer-reports) instead.

### The gate record

A worker's or approver's gate claim travels as a record. `schemas/v1/gate-record.schema.json` is its shape: one entry per gate command carrying the `command` as executed, its `exit` code, the `counts` the runner printed under the runner's own names, the `tree` it ran on, whether that tree was `dirty`, the timestamp `at`, the address `by` (`orchestrator` or `<step>:<slug>`), an optional `kind`, and a `tail` of the output. It is the payload of an artifact sent before the result as its own `artifact` message, and the ENGINE does not validate it: `validate` knows four models, and an artifact's bytes are opaque to it. `test/gate-record.test.mjs` asserts that `validate` goes on not knowing the name — a fifth file in `schemas/v1/` would otherwise read as a fifth engine model.

**An entry's `kind` is `gate` or `verification`, and absent means `gate`.** A record written before the field keeps passing: nothing is migrated, and a missing `kind` is a project gate. `verification` is one run a card asked for beside the project gates. It uses the same `command` field — the command as executed — and nothing else is required of it. It is not a project gate, and it is not a sixth check of [the handover record](#the-handover-record), which keeps its five. The line "gates N, green M" counts by command, and only the entries whose `tree` and `dirty` match the tree the line is about — a worker's clean HEAD, an approver's merged tree. Entries on other trees are history and are not counted. N is the number of distinct `command` values among those gate entries — an entry with no `kind`, or `kind` `gate`. Different spellings of one command are different commands; keep one spelling. M is how many of those have a latest entry that exits 0. An entry whose `counts` carry `gates` and `green` is the aggregate itself, not a gate, and is not counted in N. When the record has no per-command gate entries, the runner entry's own `gates` and `green` are the line. When per-command entries exist, they are counted by command and must agree with the runner entry when the record has one. An entry with `kind` `verification` is a card's own run and is left out of both. After the aggregate, the Gate line names each verification run with its exit code, or says "verification K, green L". **`kind` can first be sent in the release after the one that adds it.** `send` reads the installed copy of this schema, which does not define the field until that release, so the run that adds it writes its own gate record without `kind`. `npm run schema-skew` names that path; the refusal is the expected difference and is not repaired by taking the field out.

**`send` does check it, and refuses.** A document its own schema rejects looks like evidence and is not, and nobody opens the schema by hand in time: measured on one run, two of three attached records diverged from it and both authors learnt so from a reviewer reading the schema by eye. So a file whose name claims the stem — `gates-*.json`, and `handover-*.json` for [the handover record](#the-handover-record) — is read and checked against the published schema BEFORE its payload is written, and an invalid one is refused to the sender with the faults listed by field. A valid one passes through byte for byte; a file that claims neither stem is opaque bytes as before. The check is `lib/handoff.js`, over the same two name recognisers `review` resolves the attached records with — one door, not two.

Both schemas give `by` the generic address grammar `^(orchestrator|[a-z][a-z0-9-]*:[a-z0-9][a-z0-9-]*)$`. After the schema check, `recordRefusal` asks the registry passed by `sendMessage` whether it admits every gate entry's `by`, or the handover record's `by`. The CLI and MCP send doors pass their host's registry; a low-level call without one uses the shipped registry. A name the registry does not admit is refused by name before the artifact is written. This admits a renamed owner step such as `builder:<slug>` when the declaration names it, and refuses the same address when it does not.

The reader is `lib/schema.js` and it reads the schema FILE rather than a second copy of its rules, so the two cannot drift. The reference validator stays `ajv`, a devDependency: the package ships with no runtime dependencies, and that is a gate of its own suite. The pairing is the one `test/v1-validate.test.mjs` already makes for the four engine models — one fixture set, two verdicts, and they must agree on every document. A schema keyword the reader does not implement makes it throw rather than answer: a partial verdict handed over as a pass is the failure the check exists against.

**A field added to this schema can first be sent in the release after the one that adds it.** `send` reads the schema from the package it is running, which is the installed copy, and `additionalProperties: false` refuses a property that copy does not define. From the commit that adds the field until the release that ships it, the checkout and the installed copy are different files, and the run that adds the field writes its own record in the previous shape. `npm run schema-skew` ([scripts/check-schema-skew.mjs](../../scripts/check-schema-skew.mjs)) compares every `schemas/v1/*-record.schema.json` in the checkout with the same file in the installed package, and only for the keywords [the reader](../../lib/schema.ts) implements. A refusal is a fault that reader raises on the installed schema at a path and does not raise on the checkout schema — a property it does not define, or a required field that is missing — so a new field is named even when the rest of the witness fails a `pattern`. A `const` or a type is that same difference on the keyword itself. An unmatched `oneOf` branch is judged alone against each installed branch, and it is a refusal only when every one of them has a fault — path and text — that the checkout branch does not; the count of branches is not the comparison, so a pattern fault they share is not a refusal. When the installed node has no `oneOf`, that node is the one branch, and a checkout `oneOf` it accepts is not a refusal. A `pattern` or a bound, changed on its own, is outside what it reports: the reader is not asked to invent a string. Each line names the schema, the path, and that the record can carry that field from the next release on. The default is the copy Node finds by walking module paths from the checkout upward, and that line is part of the output; it is the running bus's copy only when the package is hoisted there. `--resolve-from` takes the directory of the running bus when it is not. It exits 1 when it names a path, and 0 when it names none. With no package on the path it prints `not run: no installed promptobus package found` and exits 0. It is not a project gate: the difference is accepted, so `main` and the installed package disagree for that whole interval, and a gate on every acceptance would stay red the entire time. The worker runs it before sending the records; the hand-off above says the same.

**The mutation probe has no place in this schema, on purpose.** All three authors of that run needed one and expressed it three ways. A probe is not a gate command, and the record is one entry per command that ran: its home is `checks.mutationProbe` of [the handover record](#the-handover-record), which states the sha, the `file:line` broken, the mutated run's exit code, the counts, the names that reddened and, on a performed probe, what those verdicts establish and what they do not. A probe reported here as a `command` with an `exit` is schema-valid and says nothing the reviewer can check.

**The file is named, not described.** A worker requests the stem `gates-<worker slug>.json` (`GATE_RECORD_STEM` in `lib/handoff.js`); an approver requests `gates-<approver slug>.json`. Each sends the record before the result as its own `artifact` message, and reads the landed filename from the immediate bus reply to its own `promptobus_send` call — without ending the turn — for the Gate line. The bus may append a number to avoid a collision, and that returned name is the one the header quotes. `review` resolves every `gates-*.json` in the task files folder into absolute paths that go into both the first prompt and the re-review. Describing it as "a JSON file beside the diff" was not an address: that folder holds every worker's attachments and every review round's, and the result naming the right one reaches the orchestrator alone. Several records at once is a normal state — the `tree` field is what tells them apart, and none matching the reviewed sha means no record covers that tree. `numberedName` gives a repeat attachment the next number (`gates-x-2.json`), so a round does not overwrite the round before it.

`tree` is the HEAD commit sha, what `git rev-parse HEAD` prints. Not a git tree-object sha: the reviewer is handed `worktree HEAD <sha>` from the same call in its own prompt, so a tree-object sha would never compare equal and the comparison would be dead on the day it shipped. The pair is also what a runner already prints — `backslop gates` closes with `tree: <sha>, dirty`.

`tree` carries the full sha and nothing shorter. The comparison is an exact string match, so an abbreviation is a schema-valid record that could never match — measured before the bound was narrowed: `1966ace` passed the schema and is not equal to the `1966aceb…6de` the reviewer is handed.

**The comparison is the whole point, and so is its limit.** Same sha with `dirty: false` and `exit: 0` — the claim is evidence about the commit at that sha, and about nothing else. The review subject can hold more than that commit does: uncommitted tracked changes and untracked files both leave HEAD where it was, and `snapshot.clean` does not look at untracked paths at all, so a truthful record on a matching sha can still say nothing about part of what is under review. The reviewer is handed both facts in its subject line and is told to name the gap rather than let a matching sha stand for the whole subject. Another sha, a dirty tree, a non-zero exit, or no record at all — it is not evidence about that tree, the reviewer names which of the four it was, and the acceptance goes on with the gap named rather than being refused. Refusing outright was considered and rejected: a participant whose sandbox cannot run part of the set would then be unacceptable for ever, which is a wall and not a gate. What the record cannot do is prove the run happened — an author can write `exit: 0` beside the right sha having run nothing. Only a re-run on that sha by someone allowed to run catches that, and neither the record nor the reviewer is that someone.

**Size.** The schema limits `tail` to 2000 characters and `records` to 16 entries — at most 32 000 characters of output per document, against 350 480 that one green run of this repository's own chain prints. The bound is read off that run: a command's own summary sits in its last five lines (260 characters), and the longest red diagnosis measured — 22 lint findings with their summary — runs 2450 characters over its last twenty lines, of which 2000 carries the summary and the last sixteen findings. Repeated output belongs in the raw log, not the record.

### The handover record

The gate record says WHAT was run. It does not say why that run means anything, and the difference is not rhetoric: a suite that goes 244 to 242 to 246 reads as growth while a guarantee is gone, a mutation probe that stopped early prints `0/1` against a base of 26 and reads as catastrophe when it means interruption, and a red called environmental is a word until someone runs it on the base commit. None of those is a judgement — each is a command and an exit code, and the reviewer cannot run any of them ([ADR-009](../adr/adr-009-reviewer-resolves-no-discrepancy.md)). So they travel as a second record, sent the same way and read the same way.

`schemas/v1/handover-record.schema.json` is its shape: the branch `tree`, the `base` sha it was compared against, `at`, `by`, and `checks` — five of them, all required. **A check left out is not a check passed.** The only way past one is its own `notRun` branch carrying a reason, and a check honestly declared impossible passes: a form with no such branch is a form that rewards invented numbers, which is the defect [the gate record](#the-gate-record) was written against. The five are `verdictNames` (every name on base and not on the branch, each with why it went, or the explicit empty list — the check is defined by what went, and names that appeared need no defence), `mutationProbe` (the sha, the `file:line` broken, the mutated run's exit code, the counts, the names that reddened, optionally the names it was made to redden, optionally why that sha is not the record's `tree`, and on a performed probe what those verdicts establish and what they do not), `treeState` (`git status --porcelain` before the probe and after the restore), `environmentalRed` (per claim: the assertion in full, the same verdict run on base, and the symmetric difference of the failure sets) and `gatesNotRun` (per command, its reason). `HANDOVER_CHECKS` in `lib/handoff.js` is the one list the preambles and the schema are both read against.

**One handover record can describe multiple performed probes.** `checks.mutationProbe` accepts a single performed object, a nonempty array of performed objects, or an object with a `notRun` reason for the whole check. An empty array is not a declaration, and `notRun` is not a list entry. `send` applies the same shape, target, verdict-count, tree and coverage checks to each entry independently. An array refusal identifies the zero-based entry and, when available, its `mutated` file:line. The initial review and re-review show every array entry by index and file:line. The reviewer reads the attached record and assesses each entry separately.

**A shape added to this schema can first be sent once the installed reader supports it.** `send` checks the installed package's copy of this file, the same way it checks [the gate record](#the-gate-record). `npm run schema-skew`, run before that send, names the schema and the path; the record it would refuse stays in the previous shape until the compatible release is installed. Existing writers still use the single-object or `notRun` form by default. Do not send a list to a reader that only knows those forms.

**Each check refuses its own defeat, in the schema and not in prose.** A removed verdict name with no `reason` is refused; a probe with `applied: false` is refused, because a mutation that never reached the code measured the unmutated tree; a probe with an empty `reddened` is refused, because a probe that turns nothing red found a hole in the tests rather than a fact to hand over; a performed probe with no `coverage`, or with only one of its two reasons, is refused, because the redness alone does not say what it leaves unestablished; `treeState` takes the empty string at both ends and nothing else; a claim of "environmental" whose base run is green is refused, because red here and green on base is the author's own change; and a gate with no `because` is refused.

**The probe wrapper and the mutated command have separate exit codes.** The wrapper (`npm run probe` in this repository) reports:

- `0`: the check fails with the mutation and passes after restoration.
- `1`: the check passes with the mutation or fails after restoration. An unhandled error in the wrapper itself also exits `1`, for example an I/O error reading or restoring the file.
- `2`: the wrapper refuses the probe, for example if the tree is dirty, `--mutate` names a file that is not valid UTF-8, the mutation changes nothing, or the mutated run is cut off. A cutoff does not count as a failing check.

The handover record stores `mutatedRunExit`, the exit code of the command run with the mutation in place, not the wrapper's exit code. A performed probe records a nonzero `mutatedRunExit`. For example, a mutated command that exits `1` and then passes after restoration gives wrapper exit `0` and `mutatedRunExit: 1`.

The wrapper requires a clean, committed baseline. It restores the file from a pre-mutation byte snapshot, not from Git, so every byte comes back exactly, invalid UTF-8 sequences included. `--mutate` edits the file as UTF-8 text, so it refuses a file that is not valid UTF-8 before writing anything; `--stdin-patch` probes such a file.

**The probe names its target, and the door compares the two fields.** `reddened` says what went red; `expected` says what the mutation was made to redden, written down before the run. Without the second, a probe that reddened the wrong thing is indistinguishable from one that worked, and both live cases behind this were found by a person reading the content of the redness rather than its presence: a fixture on a relative path whose refusal came from `path.resolve` and never reached the gate under test — green with the gate removed — and a file that exited through `fail()` partway, producing no verdicts at all below that line. So `send` refuses a record whose `reddened` does not carry every name in `expected`, and the refusal prints both lists whole and then the names that never reddened. Both lists whole, because printing the missing part alone made a target that WAS hit read as a stray: with `expected` of two and one of them red, nothing left in the refusal said the red one had been declared. The diagnosis after the data differs by branch, because the two cases are different defects: nothing declared reddening is a probe that measured something other than the change, while SOME of it reddening means the mutation bit and either the rest of the targets do not cover the line it broke or they were the wrong ones to declare. The refusal is read by whoever comes to fix the probe, and one generalisation over both sends half of them looking the wrong way. **Subset, not equality:** more names in `reddened` is a wider net, not a wrong probe — a neighbouring verdict that also caught the mutation is evidence the mutation bit. The comparison sits in `recordRefusal` (`lib/handoff.js`) beside the schema pass and not inside the schema, because JSON Schema cannot compare two of its own fields and the reader in `lib/schema.js` implements a subset that deliberately cannot either; it is the same door both records already go through, so there is no second validator to drift from the first.

**The field is optional, and that is a compatibility guarantee rather than a claim.** Consumers hold records written by the previous version and read them mid-run, so a record that carries no `expected` passes exactly as it did — `test/promptobus-adapter.test.mjs` sends one through the door and `test/promptobus-spawn.test.mjs` sends another as part of an unrelated ordering check, which is what makes the compatibility something that turns red when broken. Nothing but the worker preamble then makes a new record carry the field; a schema-optional field with no prompt behind it is a field no record has.

**What it proves, and the two things it does not.** It catches the careless probe — the one that reddened something other than the target while the author did not look. It does not catch a dishonest one: the record is written after the run, so an author who copies `reddened` into `expected` produces a document this check accepts, the same limit the record already carries in "it cannot prove the run happened". And it does not catch the aborted run, which is the more expensive of the two failure modes: a file that dies partway can legitimately hold every declared name in `reddened` — they ran before the abort — while every verdict below that line silently produced nothing, and the record reads clean. Closing that one means counting executed verdicts against a base total in the runner, which belongs to the consumer's own suite and not to this schema; `verdicts.unaccounted` below is the nearest this record comes to it. `send` compares the stated remainder with `baseTotal − passed − reddened.length`. What that comparison still does not catch is a consistent set of wrong numbers: every figure can come from one capture of a different invocation, and a document whose subtraction equals the stated remainder passes.

**The truncated run is caught by arithmetic `send` checks.** `verdicts.unaccounted` is `baseTotal − passed − reddened.length` and the schema still accepts only `0`. JSON Schema cannot compare two of its own fields, and the reader in `lib/schema.js` cannot either, so the subtraction is not a schema keyword. `recordRefusal` (`lib/handoff.js`) compares the two sides after the shape check — the same door as `expected` against `reddened` — and refuses when they differ, naming both: what `baseTotal − passed − reddened.length` comes to, and the `unaccounted` the record states. The diagnosis after that data splits on the sign, for the same reason the intent refusal does: one sentence for both sends the author the wrong way. A positive remainder is verdicts the mutated run never reached, or names missing from `reddened` — run again or declare `notRun`. The count agrees in number: a remainder of one says verdict. A negative remainder is more verdicts than the base run has — numbers from another invocation. The restored run is this second shape: `passed` equal to `baseTotal`, a non-empty `reddened`, and `unaccounted: 0` stated, which used to pass every check the schema has. A stated non-zero remainder never reaches the comparison: the schema refuses it first. `reddened.length` counts listings, not distinct names. A repeated name is two verdicts, because two checks may share a name, and the schema has no uniqueness keyword the reader could apply. A consistent set of wrong numbers still passes. The check sees one document and cannot tell that every figure was copied from a capture of a different invocation.

**The probe's tree and the tree being handed over are compared in that same door.** `tree` is the sha the hand-off describes; `checks.mutationProbe.tree` is the sha the probe ran on. HEAD moves during a review round, and each move leaves the probe behind unless it is re-run, so a record whose two shas differ is claiming a probe of code that is no longer the code being accepted — while every field can still be present and well-formed. `send` compares them in `recordRefusal` after the schema pass: equal, and there is nothing to say, whether or not a reason is attached; they differ and `mutationProbe.treeLag` is absent, and the record is refused with both shas named; they differ and `treeLag` is present, and the record is accepted unchanged. A probe kept on an earlier sha is legitimate when the commits since then did not touch the mutated file or the tests whose verdicts are in `reddened`, and `treeLag` is where the record says so. It is a `reason` — prose of at least eight characters — not a list of those commits. The door does not read the prose against git and does not require it to name the moves: it compares two claims in one document, the same limit as `expected` against `reddened`. What supports the reason is `git log --oneline <probe.tree>..<tree> -- <mutated file> <files of the tests in reddened>`; empty output is the claim, and a non-empty log is a probe of code the hand-off has left. The worker preamble requires `treeLag` for an earlier sha from the release that ships the field. The reviewer preamble names a present `treeLag` together with both shas and does not take that probe as covering HEAD. **No migration.** The field is optional, so a record written before it exists, whose two shas agree, passes exactly as it did; a difference with no reason is the refusal this check exists for, not a document to rewrite. `treeLag` inherits the release seam stated above: the running bus validates the installed package's copy of this schema, so the run that adds the field cannot put it in its own handover record. The tests of the comparison go through this checkout's own validator. `npm run schema-skew`, run before that send, names the field the running bus would refuse.

A performed mutation probe carries `coverage`: `establishes` names what the reddened verdicts establish, and `doesNotEstablish` names what they do not.

**The probe states that boundary beside the verdicts.** `coverage` is required on a performed probe and absent from `notRun`. Each of `establishes` and `doesNotEstablish` is a reason: prose of at least eight characters and at most 512. An unknown sibling such as `scope` is refused, and so is a performed probe that omits `coverage` or either reason. The positive shape is a link-consistency probe whose `expected` and `reddened` name that verdict and whose boundary is:

```json
"coverage": {
  "establishes": "Link consistency of the mutated check.",
  "doesNotEstablish": "Recipe semantics of the accompanying edit."
}
```

That record is still a probe. `expected` must still sit inside `reddened`, `applied` is still `true`, and `reddened` is still non-empty. The boundary does not make the probe proof of recipe semantics. The negative shapes are refused, and each refusal is a different fact: a performed probe with no `coverage`; a probe whose only extra text is `scope` set to `Covers link consistency, not recipe semantics`; `coverage` placed on a `notRun` probe; `establishes` without `doesNotEstablish`; a reason shorter than eight characters; `reddened` empty while `coverage` is present; `applied` other than `true`. Writing `notRun` in place of a narrow boundary is the honest declaration that no probe ran, which is a different check from a probe whose redness is real and limited. `send` still compares `expected` with `reddened`. It also refuses a boundary whose two reasons are the same claim after trimming, because that document names no exclusion. It does not grade whether the prose is true.

The installed schema requires both coverage reasons on a performed probe. A `notRun` probe carries its reason alone. Workers send records against the schema the running bus validates. Use `npm run schema-skew` to check a proposed schema change against that installed reader. Reviewers read the coverage boundary on each performed probe. Previously landed artifacts keep their original shape.

The schema states the requirement in one line:

<!-- quote:../../schemas/v1/handover-record.schema.json -->
"description": "A performed probe requires both establishes and doesNotEstablish. A notRun probe carries only its notRun reason.",
<!-- /quote -->

**The file is named, not described,** exactly as the gate record is: the stem is `handover-<worker slug>.json` (`HANDOVER_RECORD_STEM`), it goes as its own `artifact` message before the result, the landed name comes from the immediate bus reply to the worker's own `promptobus_send` call, and it is quoted in the **Gate** line after the gate record's — after, so the canonical result's `artifact` field still resolves to the gate record, which is the first claimed name in header order. `review` resolves every `handover-*.json` in the task files folder into absolute paths that reach both the first prompt and the re-review, and `tree` is what tells several of them apart.

**Two preambles of the three carry it, with different duties.** The worker attaches the record (`lib/spawn.js`); the reviewer reads it and names which checks are absent or `notRun` (`lib/review.js`), produces none of its own and does not repeat the checks by hand — it runs nothing. A `mutationProbe` carrying no `expected` is named there too, and it is the one PRESENT check that would otherwise pass in silence: the field is optional, so the cheapest way out of a refusal over it is to delete two lines and send again, and nothing else in the mechanism would hold a trace of that. An optional field is closed on the writing side by the preamble and on the reading side by this, or it is closed on neither. `treeLag` is closed the same way: the worker preamble requires it for an earlier sha from the release that ships the field, and the reviewer preamble names a present one together with both shas and does not take that probe as covering HEAD. `coverage` is closed the same way: the worker preamble requires `establishes` and `doesNotEstablish` from the release that ships the field, and the reviewer preamble names a performed probe that lacks them and does not read `reddened` as proof of what `doesNotEstablish` names. The approver carries no handover record at all (`lib/approver.js` is unchanged by it): it accepts and merges rather than writing the code, and its own gate run is the integration gate, so a missing handover record under an approver's hand-off is the expected state rather than a gap — the reviewer's prompt says so where the records are resolved. Two copies of one form is the standing risk in this package, and here the copies are deliberately not identical: one role makes the claim and the other reads it.

**The engine does not validate it,** for the same reason it does not validate the gate record: `validate` knows four models and an artifact's bytes are opaque to it. `test/handover-record.test.mjs` asserts the schema by ajv and asserts that `validate` goes on not knowing the name. **`send` checks its SHAPE** by the same door and the same reader the gate record goes through — one mechanism covers both stems, and a record the published schema rejects is refused rather than landed. It also refuses a record that contradicts itself, which is the reading past shape it is allowed, each two fields of one document and each needing nothing outside it: `expected` against `reddened`, `baseTotal − passed − reddened.length` against the stated `unaccounted`, and `checks.mutationProbe.tree` against `tree`. A difference of those two shas passes only when `treeLag` says why. The same door refuses `coverage.establishes` and `coverage.doesNotEstablish` when trimming leaves one claim. What `send` does not do, and must not, is run or grade the checks themselves: **running them is the participant's, and judging them is the reviewer's.** A mechanism that ran a worker's tests to grade its handover would be a second runner with a second opinion about a tree it does not own.

## Claim

The orchestrator mailbox is owned by the session that opened the task. Another session gets a copy and a foreign-mailbox header. A call that names no session gets a copy, the owner gate's no-identity line, the sentence that the originals stayed, and that gate's route ([03-cli § ownership](03-cli.md#ownership--the-owner-gate-of-done-stop-and-dismiss)); it does not take the originals and it does not get the foreign-mailbox header. `src/protocol.ts` names the header constants.

`promptobus_mailbox` with `claim: true` rebinds a task's orchestrator mailbox to the calling session. The tool requires the orchestrator address, a session identity and a recorded owner; `claimOwnership` in `lib/store.js` then replaces that owner under the task lock. It does not check whether the previous owner is live. The caller must establish that the previous session has ended before takeover; this is a precondition on the caller, not an enforced liveness gate. No live-owner displacement was measured for this documentation clarification.

When the caller holds a peer mailbox, `promptobus_mailbox {claim: true, task: <root id>}` can select the named root's orchestrator mailbox. The server must explicitly declare `orchestrator`; the default role does not qualify. The registered peer's full session ID must match the caller exactly. Ordinary reads and claims without an explicit root ID still select the held peer. The takeover precondition still applies. A successful claim reads root unread mail into history, binds the active task and performs the normal join. On the next call without a task argument, a declared task still takes precedence over that binding. The claim neither grants nor proves Stop.

### Managed root Stop receipts

For a managed OpenCode root, a registered peer cannot close the root by registration alone. After Stop,
confirm that the original session has ended. From the identified peer with
the explicit orchestrator role, call `promptobus_mailbox {claim: true, task: <root id>}`
before running `promptobus done --task <root id>` under that same identity. The retained `sessionId` and `nativeStop` still identify the stopped
launch. A plain terminal cannot substitute a task ID for the caller’s session.

For OpenCode, the driver checks the deletion response (HTTP 204), the empty
session list, the dead holder and the retained database identity. The deletion
evidence must match the task, address, launch and native session. Both live
records must be gone. A successful deletion alone cannot authorize close.

For Claude Code, Stop matches the live registration and process before stopping
the exact session. Close checks the receipt against the launch, process and
retained transcript and confirms that the process and registration are gone.
This path has fixture coverage only.

### Messages: names, order and what a read marks

Source: `src/v1/messages.ts`, `src/v1/message-order.ts`.

Recoverable fan-out, mailbox, and history protocol v1.

`engine.history({ task?, participant?, limit?, before?, all?, strict? })` returns
a `HistoryPage` with `entries: HistoryEntry[]`, `cursor: string | null`, and
`broken: BrokenNote[]`. Each entry carries `task`, `participant` and `message`.
The `task` and `participant` fields filter the query; omitting `task` covers readable tasks.
Each page runs from old to new. `limit` defaults to 50 records; `all: true` removes
the limit. `strict: true` refuses unreadable history directories.
Pass the opaque `cursor` unchanged as `before` for the next older page;
`null` means there is nothing older. The cursor's encoding belongs to the package
and must not be assembled by hand.

**Message IDs order commits within one store, not wall-clock time.** The existing
timestamp/counter/random-tail grammar is retained. At intent commit the engine
reserves a logical prefix above the durable store head: advancing wall time may
advance the prefix, otherwise the counter advances and carries into the logical
millisecond. Equal clocks, clock rollback, separate writers and process restarts
therefore do not reverse new committed messages. The random tail protects names;
it does not establish order. `ts` remains the supplied wall clock for display and
telemetry. Artifact naming keeps its own existing semantics.

The store's logical head (`.promptobus/message-order.json` in the native layout)
is versioned and bounded to 4 KiB before JSON
materialization. Allocation rereads it under the store-local `.message-order-lock`,
nested after the task lock. The head reservation is atomically replaced before
the intent or initial-assignment boundary is published. An interrupted reservation
may leave a gap; no message is synthesized for it. Artifact streaming and recipient
ref placement stay outside this short commit section. Intent retirement briefly
takes the same commit lock so reconstruction cannot miss a record between its
canonical and intent listings. Recovery's corrupt-intent quarantine and lease
removal use that lock too, preventing a move into `broken/messages` between the
snapshot's listings. These are process-crash guarantees from
the existing atomic-write helpers, not fsync or power-loss guarantees.

A valid head is trusted on normal reopen without scanning retained history.
Missing state initializes automatically only when a strict scan proves no
retained messages, intents or assignment boundaries. Populated or malformed
state requires explicit [message-order rebuild](03-cli.md#message-order-rebuild).
Reconstruction includes raw canonical records, open intents and participant
`metadata.assignmentAfterId` boundaries, and preserves a higher valid head.
Unreadable, partial or unsupported evidence refuses reconstruction; tolerant
history/task listings cannot prove emptiness. Unsupported head formats refuse.

Retained IDs, message bytes, hard links and opaque history cursors are unchanged.
Their old deterministic ID order cannot reconstruct historical commit order lost
under an earlier clock rollback. New IDs follow the reconstructed retained bound.
All writers sharing a store must use this protocol; an older live writer does not
honor its lock/head. A coherent external restore of an older valid head is not
detectable in constant time; explicit reconstruction is the recovery boundary.

**The fan-out design rests on a single inode.** The canonical message, the
fan-out intent, and every inbox reference are hard links to the same file,
and this is not a space saving — it is how atomicity is obtained where the
file system does not give it: two files cannot be created with one `rename`,
and "create the intent" is exactly one atomic `open(O_EXCL)`.

The order is:

1. Validate recipients and the routing policy — before the first side effect.
2. Under task then message-commit lock, reread the task and require it active,
   then reserve the logical ID and create
   `intents/<id>.json` with the `wx` flag. **This is the commit
   point**: from here the message exists, and everything else is recoverable,
   because the intent IS the canonical message whole — the recipients sit
   in it too.
3. Link the canon: `link(intent → messages/<id>.json)`. Idempotent.
4. Link a reference into each recipient's inbox. Idempotent: `EEXIST` means
   "already there".
5. Drop the intent once every recipient has a reference.

After a crash, `recoverTask` writes what is missing — at engine open and on
demand. TWO places are checked THEN, inbox and history: a reference that is
not in inbox may already have been read, and recovery that looked only at
inbox would return the already-read message a second time. Activation runs
independently and AFTER the fan-out is on disk.

The FS requirement is inherited whole: hard links inside one volume. Their
absence is a lawful environment condition, and the answer is the typed
code `link-refused`, not a half-written record.

**Stock BB participant tools.** The thread binds one task and participant; caller-supplied task, sender and role fields are rejected. `promptobus_mailbox` takes `{"mode":"peek"}` or `{"mode":"read"}` and returns unread messages with bodies. Only `read` acknowledges them. `promptobus_task` takes `{}`; `promptobus_artifact` takes an artifact id. These three tools are the reporter’s bus inventory: answer from the available records in the BB conversation. Teamleads have no root/child alias. Teamleads and approvers send to the task orchestrator using an array of recipient ids. The native protocol below uses different arguments.

**A native mailbox read lists headers; a body is asked by its id.** `promptobus_mailbox` without `message` takes the unread mail — the move of each reference into history is what marks a message read — and lists one header per message: the heading `### <type> from <name> · address <address> · <time>`, then `message <id> · <N> characters: <first line>`, then the artifact path when the message carries one, and last a line naming the route to a body. The first line is the body's first non-empty line, cut at 120 characters on a word boundary and marked `…` when cut: a `status` is often one long paragraph, and a first line with no bound would carry the whole body back in. `promptobus_mailbox` with `message: <id>` returns that one body from the address's history and marks nothing, so it can be asked again. An id still unread is refused with the route: only the header read marks mail read, and a body read that took mail would be a second door. A session that only peeks — proven foreign, or with no session identity on the orchestrator address — never takes, so an unread body by id comes to it as a copy under the same heading its header read carries. `claim` and `message` in one call are refused by both names. `promptobus_task` and `promptobus status` count unread references and never render a body. The postcard carries a stub per message, never the body ([03-cli](03-cli.md) § Guard and warden).

### The v1 store: what is written and in what order

Source: `src/v1/store.ts`.

Task journal v1: the task, participants, the owner, and an explicit claim.

Differences from the legacy store are not cosmetic, and both were named by a decision:

1. **The owner is a participant like any other.** It has `harness`, `mode`,
   `sessionRef`, and `capabilities`, and it is written when the task is
   created. When the writer cannot establish the harness, it writes `unknown`.
   A reader needs a declared ID or matching session evidence to select a driver.
   Sessionless root routes identify the parent task by address and carry no driver authority.
   An attached owner, teamlead or peer may register a contact point when the
   authorized session matches the driver's resolved identity. This does not
   replace the identity of a managed launch.
2. **Updating a participant is a field patch, not a whole-record replace.**
   In legacy `upsertParticipant` a second call that adds one field must put
   back THE SAME record — otherwise the first call's fields vanish in
   silence. There is no such invariant here: the patch touches the named
   fields and checks the schema after the merge.

An initial worker, reviewer or approver prompt is an assignment even when no
`task` message is sent. `engine.assignParticipant(task, participant)` reserves a
logical boundary and persists it as `metadata.assignmentAfterId` under task then
commit lock before launch. This boundary names no fictitious mailbox message.
Actual reassignments clear the prior boundary before send. A new `task` or `review`
assignment updates the recipient's committed assignment ID under the same
task/commit serialization after intent publication. If that metadata write is
interrupted, the recovered canonical assignment still raises the boundary in
committed facts. Current-result checks require a matching sender/subject
and a result strictly after the later of this boundary and the latest canonical
`task` or `review` assignment. Wall-clock `started` and `reviewAssignedAt` remain measurements.
Legacy metadata without a causal boundary stays readable but requires an explicit
fresh assignment before it can prove a result current.

Assignment refuses a closed task under the same task/commit locks. Native CLI
launches reserve the participant before worktree or launch writes. They store the
actual launch ID as `metadata.nativeLaunchId` and pass that same ID to the driver;
callbacks require the current launch binding. Mail may advance `assignmentAfterId`
without changing that binding. Native Stop retains `metadata.nativeStop`: task,
address, session and launch binding,
selected receipt path and SHA-256, and the recorded holder/app identities. Native
CLI close validates this reference under the task lock; missing or invalid evidence
refuses close. Reserving another launch invalidates the old proof. Core close itself
is logical and idempotent: a repeated call preserves the first journal bytes and
close stamps, without claiming native resource termination.

A native teamlead's parent proof keeps the original child task/address identity
and adds `alias: {task, address}` for the verified parent seat. Retirement holds
parent, child and session locks and publishes both references before removing the
registry record. A partial publication remains recoverable through repeat Stop.
Parent terminal validation requires the current reciprocal task and owner binding
and the identical child proof; an alias grants no separate private-home ownership.

A native teamlead relift retains the validated previous proof while both seats carry
`nativePendingLaunchId`. Until the new thread is bound, close and another relift
refuse. Its rebind intent records the old seats and actual new launch ID; publication
replaces their generation-specific metadata. Recovery refuses changed generations
and preserves an already completed Stop of the new generation.

All launch replacements inspect the fresh canonical seat under the task lock,
including stale plans and callbacks from a non-native harness. The native receipt
reference survives a rejected legacy writer. The registry close scan is independent
of the canonical harness list. A caught synchronous failure before driver invocation
may retain the exact ID in `metadata.nativeUnlaunched`; only that known never-issued
reservation can be released without a Stop receipt. It is not a crash-recovery marker.

### Validation of a v1 record

Source: `src/v1/validate.ts`.

Own protocol v1 validators: production does not read JSON Schemas at all.

The schemas live in `schemas/v1` and ship in the tarball for consumers; here
the same grammar is written by hand — so the package has no runtime
dependency. Drift between two descriptions of one contract is caught by a
parity test on a shared fixture set
([v1-validate.test.mjs](../../test/v1-validate.test.mjs)); edit one — edit
the other, or the red will come from there.

Check order inside a model is not accidental: the schema version comes
FIRST. A newer-version record is blocked by its own code without touching
the store, and there is no point parsing the rest of its fields — we do not
know the fields of that version.

### Artifacts: how a file becomes a message attachment

Source: `src/v1/artifacts.ts`.

Content-addressed v1 artifacts.

The payload is addressed by SHA-256 and deduplicated inside the task; the
file name lives separately, in metadata. The same payload under two names
yields two metadata records and one immutable blob. Retention is separate:
`done` removes a whole closed task and its blobs once that task is older than
the age threshold, while `sweep` leaves an accepted sender's artifact records,
`files/` entries and blobs on the task journal. `blobNamed` still answers
whether any metadata record or other hard link names a payload. See
[the CLI cleanup contract](03-cli.md#sweep--clean-up-after-one-accepted-piece).

The digest is computed as a STREAM, on the write pass: reading the file
twice would hash something other than what landed on disk — the source may
change between the two reads.

### The engine: the door every protocol write goes through

Source: `src/v1/engine.ts`.

Engine protocol v1: the only door into store v1.

The caller supplies the root, and the routing policy too, and both are
required at OPEN. The policy is here, not on the first send: an engine
without a "who may write to whom" rule is a bus whose rule will appear
someday, and until then everything goes through.

The engine is wired to the CLI through the mechanism door (the consumer
adapter): that opens it with the workspace root and the consumer routing
policy, and hands the models to consumers as they are.

### The v1 entry point

Source: `src/v1/index.ts`.

Protocol and store v1 — the production store since cutover
and its only surface: there is no longer a layer of former names over the
engine, and consumers call these models directly.

Names go out FLAT, from `../index.ts` (`export * from './v1/index.js'`): the
v1 surface is still from the main entry point; `./driver`, `./host`, and
`./hooks` go out separately. Raw store paths do not go out — the outside
sees protocol, not disk; the exception is declared by the engine itself
(`taskFile`, `inboxPath`, `historyPath`, `brokenPath`) and named there.

### Typed protocol errors

Source: `src/v1/errors.ts`.

Protocol v1 refusals: a typed code plus context.

Human wording is the adapter's job, and that is not style: the package must
compile and be tested without the CLI, and user output stays in the CLI
entirely. So what goes out is a `code` from the published list and `context`
with the facts of the refusal; `message` inside the exception is left for
debugging — a consumer has no need to read it, and must branch on the code.

### The v1 record shapes

Source: `src/v1/model.ts`.

Protocol v1 models and the grammar of their fields.

Forms and regular expressions only — no disk, no policy. `TASK_ID_RE` lives in
[protocol.ts](../../src/protocol.ts), so the CLI gate and store read one object;
`schemas/v1/{task,message}.schema.json` carry the same `{0,127}`, pinned by the
exact-bound fixtures in [v1-validate.test.mjs](../../test/v1-validate.test.mjs).

### Where a v1 store puts things on disk

Source: `src/v1/layout.ts`.

On-disk layout of store v1.

The caller supplies the root: the package does not search the workspace and
does not read the environment — that is the adapter's business. Path joining
only, no disk access.

### Addresses: the spelling, the transliteration and the refusals

Source: `src/protocol.ts`.

Bus vocabulary: message types, addresses, task identity, and the foreign-mailbox
gate wording. No disk, no store — only the grammar and the strings everyone prints.

The vocabulary is shared by the v1 engine and its adapters. Neither side owns a
second copy of address grammar, task identity or refusal strings.

### The role registry

Source: `src/registry.ts`.

One table declares every addressed role and what each carries. It has two layers: the
governance roles the package fixes ([ADR-021](../adr/adr-021-task-tree-and-governance-routes.md),
[ADR-022](../adr/adr-022-user-addressee-and-orchestrator-debt.md),
[ADR-026](../adr/adr-026-teamlead-one-mailbox.md)) and the pipeline steps, each an
instance of one of three step kinds ([ADR-020](../adr/adr-020-role-registry-and-declared-pipeline.md)).

| Entry | Layer, kind | Address | File stem | Package deny list | Floor | Catalog role | Routed | Lift text |
|---|---|---|---|---|---|---|---|---|
| `orchestrator` | governance | `orchestrator` | none; the name is reserved | none | — | — | no | — |
| `teamlead` | governance | `teamlead:<slug>` | `teamlead-<slug>` | none | — | — | no | — |
| `root` | governance | `root:<slug>` | `root-<slug>` | none | — | — | no | — |
| `peer` | governance | `peer:<slug>` | `peer-<slug>` | none | — | — | no | — |
| `reporter` | governance | `reporter` | `reporter` | reviewer writes plus bus send at lift | — | — | no | reporter |
| `user` | governance | `user` | none; the name is reserved | none | — | — | no | — |
| `worker` | step, `edits-tree` | `worker:<slug>` | `<slug>` | none | 5 | `worker` | yes | `worker` |
| `reviewer` | step, `reads-diff` | `reviewer:<slug>` | `reviewer-<slug>` | the harness's write tools; the host classifies MCP writes by kind | 9 | `reviewer` | yes | `reviewer` |
| `approver` | step, `writes-main-tree` | `approver:<slug>` | `approver-<slug>` | none; the host classifies MCP writes by kind | 7 | `approver` | yes | `approver` |

The deny list, floor, catalog role, routing and lift text of a step are its kind's. The
catalog stays rated per kind, so `ROUTED_ROLES` is the catalog roles of the three kinds and
a step adds none.

**The registry is a value, and the host hands it over.** `SHIPPED_REGISTRY` is the table above,
frozen. `withSteps(registry, declared)` returns a new registry with each declared step admitted:
a name in `[a-z][a-z0-9-]{0,31}` and one of the three kinds, refused when it is a governance
name, when it is already admitted as another kind, or when it overlaps the name of any slugged
entry, `worker` included, in the `<name>-` shape — `reviewer-two:x` and `reviewer:two-x`, or
`worker-foo:x` and `worker:foo-x`, would share one participant id (`addrDir`), one mailbox and one
file stem. An admitted step's stem is
`<name>-<slug>` and its fields are its kind's. `registryOf(host)` is `withSteps` over the host's
optional `pipeline()` member ([02-host](02-host.md#what-the-host-must-answer)). Its value also keeps the active step names in declaration order. Address admission and refusal lists use those names, so a shipped step omitted by a declaration is not offered as a recipient. The standalone host
answers it from the `pipeline` key of `promptobus.json` and omits it when the key is absent, so a
host without a declaration hands over the shipped registry
([02-host § The pipeline declaration](02-host.md#the-pipeline-declaration)). It is computed per call,
and the package keeps no table of its own that anything writes into. A declared step is listed after
the shipped ones. A shipped gate left out of a declaration stays in the registry as an inactive
entry, while address admission and refusal lists follow the declaration. Pipeline order is
`pipelineOf(host)`, not the registry's.

**The grammar needs no registry.** `isAddress`, `roleOf` and `addrDir`
admit the slugless names (`orchestrator`, `reporter`, `user`) and `<name>:<slug>` under any other
step-shaped name; `participantFileStem` gives `reporter` a bare sidecar and requires a slug for
other participant files. No regular expression is edited for a step. Which names are known is the
registry's answer (`admitsAddress`), asked by the doors that hold one: the participant record write
(`participantRecord`, the shipped registry unless the caller hands another), the session identity
behind the MCP join and every command (`resolveIdentity`), `promptobus send`, the MCP
`promptobus_send`, and `history --participant`. An undeclared `boss:x` parses and is refused there.

**Who reads which registry.** The host's, through `registryOf(host)`: the package deny list and
the selector for `participantDenyToolsByKind` or legacy `participantDenyTools`
(`lib/review.js`, `lib/approver.js`), the reserved step names (`refuseParticipantPrefix`), the participant records the lifts write, the lift
words — a step is announced with its kind's words, `the reviewer` for a `reads-diff` step —
(`lib/liftoff.ts` and the Cursor and Codex drivers), the `models --role` help, and the doors
above with their address lists. The MCP `promptobus_send` description and its `to` schema are built from that same host registry when the server is constructed. The shipped one, for what no declaration changes: `ROUTED_ROLES`,
the default floors and `DEFAULT_ROLE`, the grammar, and the address list of a refusal that has no host. `HostDenyRole` in `src/host.ts` is its type.

**Rights by kind.** A `reads-diff` gate receives the reviewer's snapshot, cwd and package
deny list, including the harness's write tools byte-for-byte. A `writes-main-tree` gate
works in its own worktree of local main, with the owner's worktree attached for reading,
the approver's deny handling, and the direct route with the owner step. The owner step
of kind `edits-tree` edits its worktree. The route uses the active registry for each send;
the single owner and single `writes-main-tree` gate form its only direct step pair.

**What a kind does not carry yet.** Some remaining behaviour compares shipped step names:
the approver lookups over the task record (`approverHere`, `unprovenApproverLine`, and the
approver seat in `lib/review.js`), `readableName` (it drops a shipped step's prefix and
prints any other address whole), the guard's participant prefixes (`lib/guard.js`), the Codex
holder's approval split (`lib/codex-session.ts`), the resolver's live workers and reviewer bonus,
the drivers' re-lift routes and parts of `status`'s recovery hints.
`titleFromLines` takes the active `edits-tree` owner from the registry value when assembling
the task title from track titles.

**The parity test.** The schemas are static JSON, so `test/registry.test.mjs` fails when a
model-routing role enum or the overlay example's floors disagree with the shipped registry, and when a role word is spelled as a literal anywhere in `lib/`, `src/` or `scripts/` outside it. It pins the records' generic `by` grammar separately and walks declared steps through send admission, status order and cleanup.

### The bus contract constants

Source: `lib/contract.ts`.

Bus-contract values cited in prose: CLI help, the reference, the guide, and the
orchestration skill. The server-name literal lives in the compiled package contract
and is re-exported here; the remaining adapter constants have their only home here.

**Only harness-neutral lives here**. Effort levels, permission modes, binary versions,
and the list of tools to deny moved to the driver ([driver-claude.ts](../../lib/driver-claude.ts)):
that is ONE harness's dictionary, and the second driver has its own — a shared home
would mean the bus knows Claude Code values by heart. Contract citations in the docs
still stand on them: `lint` takes the value from the new home, and the
`<!-- contract:… -->` keys did not change. The contract supplies `harnessName` for display.
CLI help calls `launchHarnesses` separately for lead, reporter and teamlead.
Each list reflects the registered drivers’ role and managed HTTP operations.
The Host can narrow that set at launch.

Its one dependency is the compiled, dependency-free contract source — the same
lib→dist boundary used by the host adapters. Command help reads this module before
any work, so it still pulls no repository resolver. Message types were removed from
here at the same price: their home is the package, and importing them here would drag
the store along.

`lint` takes them from here too, checking prose against code: a documentation block
marked with a contract key must list exactly these values.

### `abandonedIntent` — whether an unclosed intent is abandoned — that is, whether recovery may

Source: `src/v1/messages.ts`, `abandonedIntent`.

Whether an unclosed intent is abandoned — that is, whether recovery may
touch it.

A neighbour's live fan-out must not be picked up: recovery materializes the
canon and drops the intent, and the owner at that moment is walking to its
own `link` — and gets `ENOENT` on a delivered message, a refusal on success.

Branches, in this order:
1. age is at least `INTENT_STALE_MS` — abandoned regardless of the lease
   (the upper bound). Age is computed from local clocks by `mtime`, and on
   a shared mount `mtime` is set by the owner's machine: the branch admits
   that the home has one clock. Drifted clocks move the threshold itself,
   but not the decision about a live owner — that is guarded by branch 2
   by comparing the host;
2. there is no lease, or it is from a foreign machine — owner liveness is
   unknown, wait for the threshold;
3. the pid is ours — abandoned. The life of an intent inside a process is
   ONE synchronous block: `commitIntent` and `completeFanout` are
   synchronous whole, and every `await` of `send` stands before the commit
   point, so our own pid on an intent means "a previous process with the
   same number", not "it is being written right now". If an await appears
   between creating the intent and dropping it, the branch becomes wrong,
   and the crash checks in `v1-engine.test.mjs` go red on that: they crash
   the send at the seam and recover in THE SAME process;
4. otherwise owner pid liveness decides.

### `leaseIntent` — lease: who is writing this fan-out right now

Source: `src/v1/messages.ts`, `leaseIntent`.

Lease: who is writing this fan-out right now. Laid down NEXT TO the intent,
as a separate file, not as a field on the record: the intent and the canon
are one inode, and the field would travel into every recipient's inbox and
into history, and a reader of the former version would reject such a
message by schema (`additionalProperties: false`) and take it to `broken`.
A separate file is invisible to former readers by construction — they walk
the intents directory by the `.json` mask.

A write refusal does not cancel the send: the commit point is the intent,
and the lease only speeds up recovery; without it the intent is treated as
abandoned by age.

The `w` flag, not `wx`: exclusivity is already won by the `wx` creation of
the intent itself, and `wx` here would mean "an orphaned `<id>.owner` under
the same name stays foreign" — a fresh intent would carry foreign pid and
host and would either be declared abandoned at once or wait the threshold
in vain. That names may repeat is something the code already counts on:
`commitIntent` reassembles the id on `EEXIST` up to 16 times.

### `stashBlobSync` — the same, synchronously, from a file

Source: `src/v1/artifacts.ts`, `stashBlobSync`.

The synchronous store reads a file once or copies caller-owned bytes. Made for an adapter whose send path
is synchronous whole (`sendSync` below): the bus MCP server answers
`tools/call` in one synchronous pass, and a promise in the middle of it
would rewrite the tool dispatcher for one artifact.

The streaming-branch invariant is held, not loosened: the file is read
ONCE, and the digest is computed over the very bytes that will land in the
blob. The cost is the file size in memory; bus artifacts are a diff and a
contract, not a disk image.

**The "one pass" property is structural, and no gate covers it.** It holds
because there is no window between read and write in the code at all:
one `readFileSync`, the digest is computed over that same buffer, and that
same buffer is written. There is nowhere to swap the payload "between two
reads", and a two-pass-edit probe paints nothing — so there is no check
for this property, not a green one. What is actually checked: the record
digest matches the blob payload, and a read refuses `artifact-integrity`
on a mismatch.

### `sameSession` — whether these are the same session identifier — a FALLBACK rule, for records

Source: `src/protocol.ts`, `sameSession`.

Whether these are the same session identifier — a FALLBACK rule, for records
without a full id. The check there is prefix-based: the harness names one
session two ways — the full identifier is a uuid, and the short `id` that
lift parsed from `--bg` output is the first eight hex of the same uuid
(measured: `id: "e8c5be23"` against
`sessionId: "e8c5be23-dfef-4d20-bd96-e2a40a366b97"`).

**That premise is not our contract, and a gate must not be built on it**
(review remark). If the spellings drifted on the next build, the check would
call every session foreign, in silence. So the primary rule became equality
of full ids (`foreignSessionOf` below), and the prefix stayed where there is
no full id to take: previous-release records and lifts where `agents --json`
did not parse and the id came from free-text output.

Case is folded: harness hex is lower, but that rule is not ours. Empty on
both sides is not a match, it is unknown: the caller decides.

### `INTENT_STALE_MS` — threshold after which an unclosed intent is treated as abandoned regardless

Source: `src/v1/messages.ts`, `INTENT_STALE_MS`.

Threshold after which an unclosed intent is treated as abandoned regardless
of the lease.

It is also the upper bound of the lease: a pid the OS reused for a foreign
process would otherwise lock a foreign intent forever, and the undelivered
would sit forever. The slack is taken from the cost of one send: measured
2026-09-02, 500 sends in a row — 1.4 ms CPU per send at a median of 1.3 ms;
under load (load average 38–44) the median is the same, and the tail is
stretched by the scheduler: p99 35–67 ms, the longest of one and a half
thousand — 141 ms. The threshold is two hundred times that, and a live
intent never lives longer than a send at all: from `wx` creation to drop
it is a synchronous block.

Exported for a contract quote: the reference names the threshold in
seconds, and `lint` checks that number against this constant through
`dist`; there are no other consumers outside.

## BB participant tools

BB uses the exported v1 engine and its independent participant ids. The public
`PARTICIPANT_ID_RE` is the same grammar the engine validates. A BB thread id is an
opaque `sessionRef`; native process-oriented Driver launch is not involved.

`promptobus_send` derives task and sender from the authenticated plugin binding.
It accepts typed recipients/body and optional UTF-8 attachment content, which the
host streams into the engine blob store after routing validation.
`promptobus_mailbox` peeks or ACKs only the caller's mailbox. The bound owner can also
reread one acknowledged numbered reviewer status with `{"mode":"review-part","id":"MESSAGE_ID"}`;
there is no task selector or history listing. `promptobus_task`
returns current contacts without adapter credentials; `promptobus_artifact` reads
verified content from the bound task. Reporter bindings cannot send. Initial
routing goes through the orchestrator and refuses lateral worker sends. The
server stores identity and admission state, never a second canonical mailbox.
The entry point returns canonical activation events and schedules wake hints. A
durable server outbox references unread message IDs and revisions; replayed BB
events and fresh state reconcile sent, queued and ambiguous responses. These
observations never ACK canonical mail. Continuation is bounded to three hints per
unread revision and two missing-result continuations per latest canonical task.
SDK send and source effects are not an exactly-once transaction. Plugin Stop
persists pause before SDK Stop; interruption and denied interaction pause replay.
No native warden or Stop-hook veto is added to this path.
[Local contract](../../integrations/bb/README.md#wake-and-recovery),
[decision](../adr/adr-032-bb-wake-recovery.md).

### BB command grant release

An all-calls release identifies the authenticated actor, authorization token and
exact completed command scope. It confirms zero pending and running calls and no
further calls from that grant. The orchestrator compares the release with current
control and publishes removal of that exact grant against the observed revision.
Only confirmed retirement permits slot reuse. A stale revision requires a new
control read; a delayed release never retires the successor. A runner-only release
does not authorize closure lint; remaining work requires a fresh complete grant
prebound before delivery, with scope, preconditions and owner confirmation in the
same canonical task.

A released grant is terminal. Delayed confirmation or resume cannot revive its
token. A mailbox ACK, a sent Hold and SDK `sent` or `queued` responses do not
establish that a command grant ended. Revocation uses the official task-owned
stop/pause route and fresh actual state verification before reassignment, preserving
the participant's worktree and receipts. See [delivery](02-host.md#bb-command-grant-delivery).

Evidence retains exact commands, exits, call start/end and release or stop
acknowledgment. Commit timestamps do not prove call overlap, cached quota does not
prove fresh routing, and a late precondition cannot retroactively certify a running
batch. Unchanged mandatory suites are not repeated solely for delayed Hold when
there is no demonstrated interference or incomplete required receipt.

### BB evidence attachments

Gate and handover evidence in BB uses UTF-8 opaque `.txt` attachments, sent through
the authenticated `promptobus_send` binding as `artifact: { filename, content }`.
The worker and approver record the exact authenticated participant id in `by`;
an independent id is not rewritten to a colon-address alias or attributed to the
orchestrator. Cite the landed filename from the sender's immediate tool reply.

Attachment acceptance is not schema validation. BB does not apply the native
gate/handover schemas to these payloads or certify their truth. The native record
schemas, colon-address grammar and native send validation remain unchanged.

The gate evidence names each executed command, its exit, printed counts, full
HEAD sha, dirty state, timestamp and actual actor. The handover evidence carries
the full branch/base shas and all five checks: verdict-name differences, committed
mutation probe, with what it establishes and what it does not, tree state before and after restoration, environmental-red
comparisons against base, and gates not run. An impossible check has a concrete
`notRun` reason; a missing or unperformed check is not a pass. Reviewers read this
evidence against their supplied snapshot without executing mechanical checks.
Approvers judge it under the assigned acceptance procedure and record their own
authorized gate executions under their own authenticated id.

The same ban sits in each rendered BB role skill. The package's own evidence recipe is not a bespoke verification harness:

<!-- quote:../../integrations/bb/skills/promptobus-worker/SKILL.md -->
Evidence of a check is the command, its exit code and the gate count in the participant report and in `result.md`. The repository gates and the package's own live scripts do the checking. Native participants prove a check by the command, its exit code and the gate count in the report and in `result.md`. Do not build a bespoke verification harness. Nobody adds their own wrapper scripts, receipt files, hash manifests or frozen review packets beyond what the package's own tools and repository fixtures already define. The package's own BB evidence recipe stays. Those tools are not a bespoke verification harness. Do not add another wrapper script, receipt file, hash manifest or frozen review packet beside them.

A task's closing criteria must be checkable on the current machine. A live measurement that needs an unavailable resource (another OS, an exhausted limit, an owner action) moves to a child card, and the parent closes on the checkable part.
<!-- /quote -->

Test-name inventories preserve exact names, order and repeated occurrences from
complete raw output. Parentheses, punctuation, Unicode and internal spacing belong
to the name; remove only the terminal numeric duration field of a supported
verdict line. Keep lint and other gate status separate from test names. Match
the names, counts and multiplicities against the complete raw test scope. Raw
output remains authoritative; an approximate inventory, missing raw or an
unsupported format is explicitly incomplete, with a concrete reason.

The checkout-only [reference helper](../../scripts/bb-evidence-verdict-names.mjs)
exports `extractNodeTestVerdictNames(raw)` and returns `{ complete, names, reason }`.
It supports one flat passing Node spec scope: `✔ <exact name> (<number>ms)` lines
followed by one complete `ℹ` footer whose test and pass counts match the verdict
occurrences, with zero suites, failures, cancellations, skips and todos. Only the
last duration is removed: `✔ name (12.5ms) (0.8ms)` yields `name (12.5ms)`.
Unrelated plain gate status is excluded. Missing or inconsistent footers, nested
or concatenated scopes, custom verdict printers, other reporters, ANSI-decorated
output and failed or skipped formats are unsupported and must remain incomplete.
The helper delegates to the same extractor exported by `promptobus/bb-host`.
It does not certify gates or arbitrary runner output. Retaining raw output and recording a manual lossless opaque UTF-8
inventory remains valid; no native-schema validation follows from extraction.

### Native reviewer finding checkpoints

A native reviewer may send `type:artifact` to the orchestrator with
`artifact:{content,subject}` instead of `artifactPath`. The complete report is
limited to 1000000 UTF-8 bytes; overflow is refused rather than truncated.
No filename, producer identity or extra nested key is accepted. The server
uses `review-findings.txt` with existing collision numbering. Only the current
authenticated reviewer session may publish it; workers, reporters and other
recipients cannot use this inline route. Reviewer filesystem, command and
external-write restrictions remain unchanged.

When opening the assignment, pass its exact diff file path as `checkpointDiff` to
`promptobus_task`. Keep the returned `reviewer checkpoint subject` with those findings.
An ordinary task read returns no subject. A lookup for a superseded path is refused,
even when the new diff has identical bytes. Lookup uses the same authenticated sender selection as `promptobus_send`,
including the declared role hint when a session holds several reviewer seats;
an ambiguous or unheld sender exposes no checkpoint subject.
It contains `assignmentAfterId`, `head`, resolved `base` and
`diffSha256`. The server compares every field with the current participant
under the task lock before any payload write. It stamps task, participant and
actual session into the artifact envelope beside the complete report, its byte
count and digest. No native launch or turn identity is inferred from those fields.
An inline source and `artifactPath` together are refused.
A re-review holds the task lock through assignment publication and snapshot
stamping. A stale send is refused before writing any report or reference. If the
original launch finishes later, it updates only session fields on the current
record under the task lock. A callback from a replaced launch is refused. If
failed launch cleanup removes the binding on the initial or a later assignment, its retired
identity can verify already committed evidence but cannot authorize a send.
Cursor and OpenCode bind a record path before they publish the native ID or
session name. Rollback compares the launch, assignment, path and published
identity with the driver's owned record under the task lock. A match clears
the path, native ID and session name together and refuses late publication
from that launch. A changed assignment or holder keeps its binding.
If `realize` fails after session publication, or the credential never confirms
the expected native ID, both drivers revoke their own journal binding independently
of HTTP credential revocation. An unconfirmed admission or Stop leaves the native
record for inspection. Losing sender authority does not prove that the pane or
holder exited.
A live holder whose launch lost its sender binding cannot receive a re-review.
`review` checks that binding during planning and again under the task lock before
publishing the assignment. Confirm Stop, then repeat `review` to start a replacement.

The send reply distinguishes the canonical message ID from the actual artifact
ID and reports the landed filename, SHA-256 and artifact bytes. Read the artifact
by its artifact ID, or read its linked task file through the reviewer's existing
bounded file reader. A checkpoint is not a terminal `result` or an acceptance.

Replacement planning verifies all current-generation checkpoints and inherited
replacement references against canonical message linkage, producer, original
subject and stored report bytes. It retains every full original report before
the replacement's first turn and adds the exact new diff separately. The first
prompt names a directory beside the new diff and a count. Each numbered JSONL
file contains the verified reference followed by consecutive JSON strings of
the report. Bounded line reads preserve whitespace and Unicode, even for a
single-line report at the byte limit. Neither the reports nor a growing list of
paths enters the process arguments. The existing diff read root covers these
files. A missing,
corrupt, stale, foreign or unregistered checkpoint refuses replacement; it does
not silently start a reviewer without the retained findings. A failed send after
canonical commit but before reference publication requires explicit repair.
The last terminal result is separate, including when no checkpoint exists.
Its first page is `<diffPath>.result-1.jsonl`; the header gives `nextPage`, or
`null` at the end. Concatenating the JSON strings after the header across pages
recovers the original body. The initial prompt carries the first path, never the body.

To pause before terminal handover, the reviewer may send a normal question with
the checkpoint reference and end its turn awaiting the orchestrator's answer.
This is an idle conversation barrier, not proof of interrupting an active call.
The orchestrator must establish Stop/drain before starting a replacement.

### BB bounded reviewer reports

Every BB send body is at most 2400 characters, including markers and release.
Reviewers publish no artifacts and need no filesystem writes. If the four-line
hand-off header, findings and release fit, one `result` carries them and the line
`Review <grant-token> complete 0/0`. Otherwise the reviewer plans N parts and sends
consecutive `status` bodies through its authenticated `promptobus_send` binding:

```text
Review <grant-token> part i/N
<exact payload>
```

The token is the active grant's token; N is fixed and i runs from 1 through N in
send order. All findings and overflow detail are retained, splitting even one
long finding at a Unicode character boundary when necessary. Removing only each
marker and its following newline, then joining payloads without inserted
separators, recovers the original report detail. Parts are not results and carry
no release. A successful part send needs no orchestrator acknowledgement.

After every part returns a successful send reply, the reviewer sends one terminal
`result`, beginning with the normal **Done**, **Gate**, **Open**, **Decide** lines.
**Done** states findings by severity. The header stays concise; details that do
not fit belong in the parts. The result includes `Review <grant-token> complete N/N`
and ends with the sole all-calls release: authenticated actor, active token, exact
completed review scope, pending=0 and running=0. No tool calls follow that release.
A failed or uncertain send leaves the report incomplete; the reviewer reports the
gap without claiming completion, silently resending an uncertain part or releasing
the grant as completed.

On the first mailbox read the orchestrator retains each full body with its canonical
message id, including parts received before the terminal result, across turns.
It checks the authenticated sender, current grant token,
fixed total, consecutive order, severity totals and single terminal result/release
before relying on the review. Before reusing the slot it confirms revision-checked
retirement of that exact grant. Missing, duplicated, reordered
or mixed-token parts, inconsistent totals, and an absent or early release are
rejected. This is a procedural check in the selected role instructions; the bus
does not assemble or validate report parts. A gap needs repair under the current
grant, or a fresh grant when the old one ended. Partial findings remain partial.

#### Logical acceptance decision

The default BB task uses its existing owner as executor and one fresh independent
reviewer. The optional approver pipeline remains available for an explicit
responsibility. Preparation, required checks and evidence assembly use existing
authorized code rather than another model solely for bookkeeping.

For `bb promptobus task accept --task TASK --reviewer REVIEWER --result RESULT_ID`,
the terminal reviewer result includes exactly one standalone
`Acceptance decision: {JSON}` line before the completion marker and final release.
It retains the four-line header, full findings and numbered status parts. Its
whole serialized body, including the decision, remains within 2400 characters.

The strict object carries `format: "bb-review-decision-v1"`, `task`, `reviewer`,
`assignmentAfterId`, full `source` and `base`, authenticated `producer`,
`evidenceManifestSha256`, `decision: "pass" | "changes-required"`, and
`findings: { critical, major }`. The reviewer copies identities from its
authenticated task projection; it does not execute a hashing command. Pass
requires zero critical and major findings. Missing, duplicated or malformed
decision lines refuse logical acceptance. Ordinary prose results remain valid
journal facts but do not imply PASS.

Acceptance requires the current owner's authority, canonical independent reviewer
binding, exact latest result after the current causal assignment, exact current
source/base/producer/manifest identity and actual required passing receipts. It
revalidates the canonical owner binding under the existing task lock after
asynchronous evidence validation. A valid finished review can be accepted after
its reviewer grant ended; that grant is not revived. Source/SDK checks are
point-in-time and do not continuously lock external source writes.

The journal status is `bb-task-acceptance-v1` with `physicalClose: false`.
Logical acceptance does not certify report completeness, physical Stop, drained
calls, canonical task done, integration, release or installation. The complete
report check above remains the owner's duty. Findings and source changes require
fresh exact-source review; an earlier acceptance is never evidence for a later
source. Physical task close retains its separate proof and BB dependencies.

#### Manifest before reviewer launch

The optional BB facade requires `--evidence-manifest` for a new reviewer. The
owner's bounded launch context declares `review.producer`, `sourceEnvironmentId`,
`base`, exact `requiredGates` argv and `requirePassingGates`. The SDK resolves the
current source HEAD and tracked-file clean state. Every selected reviewer read
environment must be bounded, clean and at the same HEAD; a provisioned snapshot
is checked again after preparation. No reviewer starts
while any required original part is missing. The manifest is rechecked before
spawn and substantive delivery, then included whole in the initial assignment;
late steer and unread mail are supplementary paths.

`review.producerBinding: participant` requires a ready canonical actor.
`owner-declaration` requires `review.ownerDeclaration`, an actual `.txt` artifact
sent by the canonical task owner, for a producer outside the participant binding.
Its JSON has exactly `version: 1`, `task`, `reviewer`, `grantToken`, `producer`,
`sourceEnvironmentId` and `manifestSha256`. The hash covers UTF-8
`JSON.stringify(evidenceManifestSchema.parse(manifest))` in the declared schema
field order. The declaration authorizes that exact manifest for that actor and
grant; a worker relay or an old declaration cannot authorize another scope.
The public SDK does not authenticate the external execution identity. Original
producer, canonical declaration sender and artifact relayer stay distinct.

Version 1 carries exact `source`/`base`, original `producer`, `relayer`, clean
state, commands, all five checks and original artifact references. Each reference
has `id`, `kind`, actual canonical `sender`, `producer`, UTF-8 byte count and
SHA-256. Required kinds are `gate`, `handover`, original `receipt` for every
command, `inventory-base`, `inventory-source`, and every ordered `raw` part for
stdout/stderr. Normal message IDs are not artifact IDs. The canonical history
establishes attachment sender for every attachment-bearing message type, including
`task` and `result`, before and after mailbox acknowledgement or reload. Relay
does not rewrite the producer in receipts.
Each part and each reconstructed stream must agree in bytes/hash. A missing part,
wrong source/base/producer, unsupported receipt, cropped tail or pipe-masked exit
refuses before another reviewer is requested.

The checkout recorder runs one executable directly:

```sh
node scripts/bb-record-command.mjs --output /absolute/owned/evidence/run --by ACTOR -- npm test
```

It writes complete `<output>.stdout.txt`, `<output>.stderr.txt` and
`<output>.receipt.txt` with format `bb-direct-command-v1`, exact argv, direct exit/signal/error, HEAD, dirty state,
actor, start/end and stream bytes/hashes. It does not grant command permission or
authenticate a supplied actor. All three outputs are reserved exclusively before
the runner starts. A reservation failure reports `notRun: true` on stderr and
leaves any already reserved files empty; existing files are not overwritten. A
stream error stops and reaps the runner, retains available raw bytes and marks
the receipt incomplete with the error and actual exit/signal. Shell
pipeline executables are unsupported, including behind `env`. A single `env`
with an optional leading `--` and literal `NAME=VALUE` assignments is supported;
other `env` options and nested launchers are refused. The recorder and manifest
share this guard. Record the runner itself. The manifest's
command references this original receipt and the actual landed raw part IDs.
Incomplete or signalled receipts cannot claim a completed runner.

Owned BB build/test/mutating command phases use the generated checked local
launcher described in the [BB integration](../../integrations/bb/README.md#resource-scoped-local-commands).
Its exact immutable command entry is revalidated against current task/phase/token
after resource waits and immediately before spawn. The checkout recorder above
remains an evidence collector. A post-spawn finalization failure retains the
original executed outcome and unresolved resource blocker; it cannot report that
the command was not run. If raw stream hashing fails, the collector closes the
reserved receipt descriptor without replacing the primary error or discarding
the raw files. The checked launcher remains an ordinary permissioned
native execution, with cooperative resource coverage rather than host-wide command
interception or caller authentication from a supplied actor.

Supply the canonical capture/assembly recipe, exact input contract and owned paths
before the first relevant mechanical check. Use immutable generation entries:

```sh
node <generation>/commands/record-command.js --output /absolute/owned/terminal --by ACTOR -- node <generation>/commands/command-runner.js --admission /absolute/owned/command.json --output /absolute/owned/run --by ACTOR -- EXECUTABLE ARGS
node <generation>/commands/evidence-prepare.js --input /absolute/owned/evidence.json --stage /absolute/owned/staged
```

Public BB launch and fresh-phase context supplies a token-free `commandAdmission`
descriptor beside the complete `launchContext`. The checked launcher input is
`{ ...commandAdmission, launchContext, commandId }`; its format is
`promptobus-bb-command-admission-v1`. It selects the immutable command through
the current owner/grant reference without disclosing bridge credentials.
The complete supplied `{ binding, commandId }` input remains supported with its
original identity checks. Neither input authenticates an OS caller or widens the
provider sandbox. See the [bounded command contract](../../integrations/bb/README.md#resource-scoped-local-commands).

Run the outer recorder from the exact granted command cwd, using the native
execution tool's workdir; both original receipts must retain that cwd and source.
Await the outer recorder's return before preparing evidence. Retain the original
inner command receipt and stdout/stderr, the original outer terminal receipt and
stdout/stderr, and exact admission JSON. An inner receipt with `complete: true`
alone does not prove launcher finalization. The outer invocation must bind the
same immutable checked entry, admission path, output stem, actor and direct argv;
its successful terminal stdout must match the finalized original inner receipt.
The outer command is `verification`, not a second gate. A denied command, failed
finalization, nonzero or incomplete terminal outcome remains an error with its
original raw history; it cannot certify a passing admitted command.

Upload every not-yet-landed path in `<staged>/upload-plan.json` through the
existing `bb promptobus evidence upload` command, retaining each actual returned
result. Reuse original upload results for already landed immutable history;
new IDs would not match the retained historical index.
Then run `node <generation>/commands/evidence-prepare.js --input
/absolute/owned/evidence.json --uploads /absolute/owned/uploads.json` to print
the validated manifest. Upload results are keyed by absolute original path;
ordered `parts` retain actual IDs, canonical sender, UTF-8 sizes and hashes.
Do not sort IDs or derive them from filenames. The constructor does not run
commands or suites. It derives current command records, gate counts and
gate/handover records from finalized originals and supplied five-check details;
missing or incomplete originals refuse. Repair formatting from those originals,
without repeating an unchanged suite, inventing direct receipts or executions
for `notRun`, or treating a valid package as PASS. The [BB recipe](../../integrations/bb/README.md#compact-current-review-evidence)
defines the constructor input and staged/upload sequence.

Current `artifacts/commands` keep their exact current source/base, producer,
relayer, receipt/raw and required-gate validation. Optional `support` carries an
immutable multipart index and an explicit selection of required prior findings
and failures. Index metadata retains each original source/base/producer, ordered
parts, byte counts and hashes; a historical receipt also retains its original
stdout/stderr. The validator checks the index and fetches selected entries,
including their raw streams. Unselected indexed payloads remain available on
demand; unrelated historical read/status output is not mandatory replay for each
closure. Historical source and failed exits stay historical and contribute zero
current gates. The owner/reviewer chooses relevance explicitly, rather than
inferring it from a filename or the latest success. A same-reviewer closure keeps
its exact changed source/paths, current evidence and relevant earlier findings.
The initial assignment names exact source/base, changed paths and bounded read
roots alongside the complete current manifest. Assembly does not replace the
reviewer's source/diff reads or introduce another source artifact format.

The support selection is covered by the exact owner declaration hash. A changed
selection requires a matching new declaration where that binding applies, and
every fresh phase still checks current token/epoch/source. Existing manifests
remain valid; older strict readers may reject the optional support field, so
consumer compatibility needs its normal check. Compactness does not waive
repository gates, independent review or current acceptance. Artifact sender
lookup can still read historical metadata for each part. This does not establish
O(current) total I/O or a cache or savings claim.

Fresh phase transfer retains its starting delivery epoch across context reset
and evidence reads. An intervening Stop refuses resume. The complete initial
assignment and queued identity stay durable until its matching turn request;
queue cancellation preserves the mailbox fence for explicit retry of the same
context. Unknown sends do not create automatic mailbox-only review turns.
Plain resume also retains its epoch from before binding and control reads. An
anonymous cancellation before a send reply is matched to the returned queue ID;
another queue ID cannot cancel that initial assignment. Bound reviewer file
tools apply the same current grant admission as bus tools, before file access.
The shared recorder/manifest guard also refuses `dash`, `ash`, `ksh`, `ksh93`,
`csh` and `tcsh`.

`bb promptobus evidence upload --task ID --file /absolute/owned/file --to RECIPIENT`
uses the existing authenticated coordinator and bounded owned roots. It lands
lossless UTF-8 `.txt` parts of at most 900000 bytes, including an empty stream,
and returns their actual artifact IDs, landed filenames, bytes/hashes and the
whole-file hash. It starts no participant and keeps raw out of model prompts.
The file limit is 64 MiB; no native artifact schema or global filesystem grant is
changed. No data is inferred from a message ID or a local filename.

The manifest preserves `verdictNames`, `mutationProbe`, `treeState`,
`environmentalRed` and `gatesNotRun` as complete details or a concrete `notRun`.
Empty or whitespace-only `notRun` reasons refuse; nonblank reason text is kept
unchanged.
A complete mutation probe detail includes `coverage.establishes` and
`coverage.doesNotEstablish`. A missing boundary, an unknown `scope` string, and
the same claim in both fields are refused. `notRun` does not carry `coverage`.
The BB worker instruction requires both reasons on a performed probe and does
not tell the author to omit them. That omit window belongs to the native worker
preamble, whose send reads the installed schema. BB evidence is not checked by
that schema.
The boundary does not replace `expected`, and an empty `reddened` list stays refused.
Complete supported inventories name `format: node-spec-flat`, ordered raw scope
parts and exact names; count and multiplicities are derived from that full scope.
Unsupported nested/custom/concatenated output remains `notMeasured` with original
raw retained in the inventory's optional `raw` scope, independently of source
command streams. Its ordered parts and bytes/hashes are validated without
certifying a complete verdict-name difference. Omitted
gates need explicit command/reason entries and contribute neither executions nor
passing gates. When the owner requires passing mandatory gates, any red or
not-run required gate blocks review. A terminal grant remains ended; repaired
evidence needs a fresh phase. These are mechanical consistency checks, not
certification that an author's commands ran or that opaque handover claims are
true. A permitted rerun and the reviewer establish those separate facts.

The existing `participant resume` route accepts a fresh complete launch context,
assignment and reviewer manifest for the same actor. Its token and phase must
differ, and current control must declare the previous token ended. Stop and
context reset precede the complete initial phase assignment; pending initial
delivery fences mailbox wakes. A newer Stop or unknown SDK send preserves that
fence for explicit recovery. The native BB identity and lifecycle owner do not
change, and an old grant token cannot be reactivated by this route.

## BB workflow result currency

The local BB facade routes all six standing roles through authenticated bindings.
An approver chooses explicit worker/reviewer participants. Their canonical actual
subjects must match. Host `BbHostIntegration.checkStep` uses strict committed facts
and projects their causal assignment boundary and recorded identity into the same
`requireStepResults` check as the native pipeline. Initial and fresh-phase SDK
prompts receive a boundary without a synthetic bus message. A result must follow
that boundary and the latest canonical `task` or `review` assignment; a pending obligation may
name the boundary without implying a fetchable message. `review` can settle the
ordinary pending obligation but does not substitute for `result` at a pipeline
gate. Missing legacy causal evidence refuses current-result proof.

This is a fact check at launch, after preparation, dispatch and approver tool
calls. It does not grade verdicts, artifact truth, commits or supplied gate records,
close the task or merge source. Wall-clock timestamps remain measurements. See
[workflow setup](../../integrations/bb/README.md#approver-admission-and-workflow-support)
and [ADR-035](../adr/adr-035-bb-role-workflow-support.md).

## Consumed Codex schema contract

The checkout schema gate validates the finite protocol consumed by the holder and model adapter,
independent of harness version labels. The gate checks the [offline examples](../../test/codex-protocol.mjs)
and applies the same checks to temporary schemas from the installed CLI. A missing binary
reports `notRun` only after offline validation. New methods on the client and additions
outside the consumed fields are compatible. Missing fields or incompatible types fail with
the method or path. Any change to the server approval inventory requires security review.
Unknown requests still return `-32601`. The gate checks actual holder approval replies.

Numeric usage accepts both integer and number schemas because the consumer normalizes finite numbers; nonnumeric usage types still refuse.
These are finite witnesses, not proof of all possible responses or caller-forwarded RPC.
`currentTime/read` remains a documented extension. Schema generation cannot establish native model, hook or authentication behavior.
See the [driver contract](05-drivers.md#codex-protocol-versions)
and [verification procedure](../guides/contributing.md).

The open `ThreadStartParams` schema does not declare the holder's `runtimeWorkspaceRoots`
field directly. The gate retains that outgoing witness and checks its type against the
captured `TurnEnvironmentParams.runtimeWorkspaceRoots` declaration. This documents a schema
limitation; it does not establish that a native session applied the requested workspace roots.

Incoming response witnesses project required fields onto the finite consumed shape, so a producer
can add unrelated required metadata without blocking compatibility. Negative witnesses keep
consumed identifiers and required fields mandatory; consumed field types cannot widen beyond the
reader's supported types. Outgoing requests and approval replies retain full schema validation.
