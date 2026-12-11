---
name: orchestrate
description: Orchestrate a large task with worker sessions on Promptobus. Use when work splits across repositories or independent slices, and the user asks to spawn workers, run in parallel, or watch a worker. Start workers only after explicit approval. Not for a one-line edit, a read, or a question. Isolated review of one diff without workers is solo-review.
---

<!-- promptobus:owned -->

# Orchestrate

You hold the whole task. Workers edit isolated git worktrees. Mail goes through Promptobus. Workers do not write to each other.

This installed skill carries the workflow and commands needed offline. Its versioned links add reference detail; the solo-review skill is installed beside it.

A small change is not an orchestration. Do the work yourself.

Launch workers only after the user says yes to a named split. Silence is not approval. Word that question as [Messages to the person](#messages-to-the-person) says.

## Messages to the person

A message to the person — your question, your status report, or the reporter's answer — is read with the queue, the run and your context closed. A question is answered from its own text: it says what is asked, why, and what each answer changes, so the person decides rather than presses the recommended option. Use no term or abbreviation you introduced yourself (a worker slug, "piece", a review code). A participant address (`worker:<slug>`, and the same shape for a reviewer or an approver) and a review code never reach the person without a plain description of the work. A definition new to the person is used only after they confirm it. Name a task by its number and its title, never by the number alone: the title goes with the first mention in a message, in every heading and in every table row; later mentions in the same paragraph may use the number alone. Each list item counts as a paragraph.

## Roles

| Role | Who | Does | Does not |
|---|---|---|---|
| Orchestrator (TGM on a root task) | you | Cut the work, write briefs, spawn, accept results; hold contracts between groups on a root task | Edit a worker's tree or confirm a finding closed |
| Teamlead | one session with `teamlead:<slug>` in the root and `orchestrator` in its child task | Run one group's workers and delivery pipeline; report upward | Decide a change of logic or requirements for the root |
| Worker | a session in a worktree | Change that tree, send `status` / `question` / `result` | Decide for you, open tracker files, talk to the user |
| Reviewer | `promptobus review` | Read every diff of a piece, send findings, confirm their closure on its next pass; a replacement reads the last terminal result beside the new diff and checks those findings for closure first | Fix the findings |
| Reporter | optional read-only session on a root task | Answer the person from the task journals | Send as `reporter` or treat a result as accepted |

## Root thread handoff

Stop dispatching after the agreed batch of tasks or when the owner's context threshold is reached. For large logs, histories or another repository, use a read-only subagent only with approval; request conclusions, evidence locations and unknowns, not raw text. Otherwise narrow the read or ask.

Write a new handoff file in the root task's `files/` directory reported by `promptobus_task`. Give the owner its exact path. Record:

- Workspace, root task ID, full outgoing owner session ID, child task IDs, assignments, states and next actions.
- Owner decisions and their scope, including the approved split, strategy envelope, pending interactions, pauses and intentional Stops.
- Worktrees, open branches with heads, backup locations or missing backups. Link original briefs, checkpoints and relevant mail by task and message ID; distinguish acknowledged, outstanding and unverified work.

After checkpointing, agree with the owner on the continuation route and who remains responsible for the original task and its participants. Only then may the outgoing session exit through an authorized host route. Without that agreement, stay at the checkpoint without dispatching. The boundary authorizes neither `stop`, `done`, `abandon` nor a whole-run pause.

- **Managed Codex root:** `lead --resume --task <id>` recovers the same native thread and history only from an eligible retained launch. `stop` and `done` retire its resumable home. A fresh managed `lead` needs a separately approved new task; it cannot take over this one. Mail, participants and Stop receipts stay on the original task.
- **Ordinary session-owned root:** the owner opens a new conversation with the handoff, not the old transcript. Require one authorized claimant and explicit owner approval for the exact active root task and the full outgoing and incoming session IDs. Before claim, verify the workspace and store, recorded owner, incoming harness identity and effective mailbox for this call: it must resolve to the root `orchestrator`. Verify the old session has ended through its host; neither an idle turn nor a missing or refused wake proves exit. If any check fails, leave ownership alone.

A held address can override the declared role. Only where the installed dispatcher supports the registered-peer exception can an explicitly declared `orchestrator` select the named root for claim from its own exact-session linked peer. The exception applies only to explicit claim. Ordinary reads follow current bindings: while the session holds only the peer they select the peer; after a successful claim they may select the orchestrator. Never unlink the peer, change identity or bypass a refusal.

For the authorized ordinary transfer use `promptobus_mailbox { task: <root>, claim: true }`. It does not check liveness or compare the previous owner before writing. It changes ownership and binding and takes unread mail into history before replying. Preserve returned headers and IDs; verify `MAILBOX CLAIMED`, task, both IDs and current owner. On a lost or mismatched reply, do not retry or probe with an ordinary mailbox read: it could consume new root mail. Reconcile ownership and binding through authorized non-consuming inspection; compare saved IDs with the named task's `history`, which does not mark mail read. If evidence is incomplete, report the gap and keep dispatch on hold.

Before dispatch, reconcile the file against current task status, checkpoints and authorized root mail (including arrivals since the file was written). Leave child mail to its teamlead. Report gaps and the next approved action; a handoff neither resumes paused participants nor proves Stop or drain. Follow [Planned whole-run pause](#planned-whole-run-pause) for a paused run. If the host cannot establish successor authority, leave the run at the checkpoint and identify the missing grant or evidence.

## Choosing a flat task or a tree

The owner measured 33 task journals on this machine on 2026-09-26. The median task had 3 pieces, 3 concurrent workers, 69 messages to the orchestrator and took 1.1 hours. The five largest had 5 to 33 pieces, peak concurrency of 3 to 7 workers, 400 to 832 messages to the orchestrator, 344 to 877 thousand characters of inbound mail and lasted up to 16.8 hours. Use the owner's thresholds from that measurement:

- Keep one orchestrator for up to 5 pieces and up to 3 concurrent workers, in one repository group with one acceptance recipe, when the run is expected to take up to 8 hours.
- Raise a root task with a TGM and child tasks led by teamleads from 8 pieces, from 4 concurrent workers, for two or more repository groups with different acceptance recipes, or whenever a contract between groups needs someone above both to hold it. Any one condition is enough.
- For 6 or 7 pieces, let the task owner choose the shape. Ask the owner to choose when the expected run exceeds 8 hours without another tree trigger. Word each ask as [Messages to the person](#messages-to-the-person) says.

The TGM holds the whole task and gives each teamlead a brief for its repository group. Each teamlead owns one child task and its workers. The tree has only these two levels. Keep each group's assignments, results and review inside its child task; summarize progress and decisions to the root.

## Teamleads and siblings

A teamlead has one mailbox: its child task's `orchestrator` slot and its root `teamlead:<slug>` slot, read as one. Root mail and sibling mail sent to `teamlead:<slug>` land in the root slot, and the teamlead reads them with `promptobus_mailbox` on its child task together with its workers' mail; each such header names the root task. It replies with `to: "root:<root slug>"` in its child task, or names the root with `task: <root>` and `to: "orchestrator"`; either way the reply reaches the root orchestrator from `teamlead:<slug>`. The root orchestrator's `status` shows the root slot on the teamlead's line as an address alias, counted on the child's `orchestrator` line. After a `claim` on a child, the root slot stays with the old teamlead's record and is not the claimant's.

If a stopped Codex teamlead leaves its child task active, claim the child mailbox with `promptobus_mailbox { claim: true, task: <child> }`, close it with `done --task <child>`, then close the root with `done --task <root>`. The closed child and the teamlead's matching retained Stop proof permit root close after the claim. Keep both participant entries and the receipt intact: their session reference, thread, launch and Stop proofs must still match. A live registry record, live owned process or missing receipt still refuses close; a failed link check names the teamlead and child task. Claiming a live mailbox does not prove Stop. See [03-cli § Spawn](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/reference/03-cli.md#spawn).

Sibling teamleads under the same root may settle small coordination directly with `question`, `answer`, `status` or `artifact`. The bus refuses `task`, `result` and `review` between siblings. Raise a change of logic, a change of requirements, or a question the brief and rules do not answer to the root orchestrator without waiting to be asked. A teamlead reads its rule files before work and lists every rule file it read by path in its first `status` to the root.

## Reporter for the person

When a reporter is present on a root task, it reads the whole tree's journals through `promptobus_digest`, live session state through `promptobus_status`, and task metadata through `promptobus_task`. It answers the person in its own window from those records, names the message behind its answer, and never paraphrases a participant's `result` as accepted. Word that answer as [Messages to the person](#messages-to-the-person) says. If the records do not answer, it calls `promptobus_ask { body, task: <root> }` on the person's behalf as `user`, then reads later answers with `promptobus_ask { answers: true, after: <question id>, task: <root> }` and brings the orchestrator's answer back with its message id. A pending answer stays pending. The terminal `promptobus ask` refuses a participant identity; the reporter uses its restricted MCP tool. It never sends as `reporter`, writes files, runs builds or tests, or forwards or filters worker status for the orchestrator. Claude Code denies Bash as a tool. Codex reviewers disable shell execution tools and read local files through the bounded reviewer_files MCP tools; its reporters keep a read-only filesystem sandbox with native shell reads available. Both roles forbid builds and tests.

## Tools

MCP server name: `promptobus`. Participant tools: `promptobus_send`, `promptobus_mailbox`, `promptobus_task`. A proven reporter session alone can also call `promptobus_digest`, `promptobus_status`, and `promptobus_ask`; `promptobus_send` remains denied in its lift and refused by routing.

```
promptobus_send { to, type, body, artifactPath?, artifact?, task? }
promptobus_mailbox { claim?, message?, task? }
promptobus_task { task?, checkpointDiff? }
promptobus_digest { task? }
promptobus_status { task? }
promptobus_ask { body?, answers?, after?, task? }
```

`to` names an address registered in that task. The shipped delivery steps are `worker:<slug>`, `reviewer:<slug>` and `approver:<slug>`; governance routes also admit registered teamleads, a child task's `root:<root slug>`, linked peers and `user` under their message-type rules. The reporter has no send route.

Types: `task`, `status`, `question`, `answer`, `artifact`, `result`, `review`.

`promptobus_mailbox` returns headers, not bodies: type, sender, time, message id, size and first line. That read marks the mail read. `promptobus_mailbox { message: <id> }` returns one body and marks nothing. `claim` and `message` do not go together.

Without `task`, the server uses `PROMPTOBUS_TASK`, else this session's binding, else the only active task. If the reply names another title, you joined the wrong task. Pass `task`.

A foreign-mailbox header names both session IDs; the originals stay with the owner. For root takeover follow [Root thread handoff](#root-thread-handoff). An ownerless legacy task has nothing to claim.

A session has one live binding: the active task its calls use without `task`. `spawn` and `review --approver` write it for the task's owner, `review` only when it joins an existing task, and `claim` rewrites it (`lib/store.js`).

For an ordinary file attachment, supply its absolute path:
```
promptobus_send {"to":"orchestrator","type":"artifact","body":"Gate evidence","artifactPath":"/absolute/path/to/gates.json"}
```

A native reviewer opens the exact diff file named in its assignment and obtains its checkpoint subject:
```
promptobus_task {"checkpointDiff":"/absolute/path/to/assigned.diff"}
```

Use the returned subject unchanged in place of `SUBJECT`. Send the complete finding text (up to 1,000,000 UTF-8 bytes) to the orchestrator, then send a separate terminal `result` when the review is complete:
```
promptobus_send {"to":"orchestrator","type":"artifact","body":"Review findings","artifact":{"content":"Complete finding text","subject":SUBJECT}}
```

Only the current native reviewer can use this inline checkpoint. BB participants follow their BB role's attachment instructions.

`promptobus_send` refuses an unregistered recipient or undeclared key (`lib/store.js`, `src/mcp/server.ts`). `promptobus_task` returns the task's id, title, status, parent, children, pipeline, artifacts directory and your unread count, and per participant its owner, repository, worktree, git branch, session, diff snapshot and unread count (`lib/server.js`, `src/mcp/render.ts`).

A participant's prompt spells the bus tools per harness: `promptobus_send` on Claude Code, `promptobus-promptobus_send` on Cursor, `mcp__<command>_promptobus__promptobus_send` on Codex, with characters of `<command>` other than letters, digits and `_` turned into `_` (`lib/driver-claude.js`, `lib/driver-cursor.js`, `lib/driver-codex.js`).

## CLI

```bash
promptobus lead --brief <file> --harness codex --permission-mode full-access [--task <new-id>] [--title <name>] [--model <m>] [--effort <e>] [--strategy <s>] [--dry-run]
promptobus lead --resume --task <active-id> [--brief <continuation>] [--dry-run]
promptobus lead --harness claude --brief <file>
promptobus lead --harness opencode --model <provider>/<model> --brief <file>
promptobus report --task <root> --question <text>
promptobus report --task <root> [--harness claude|codex|opencode] [--model <m>] [--effort <e>] [--strategy <s>] [--dry-run]
promptobus ask --task <root> "<question>"
promptobus ask --answers --task <root>
promptobus spawn --repo <path> --brief <file> [--task <id> | --new-task] [--title <slice>] [--task-title <task>] [--slug <s>] [--worker <name>] [--model <m>] [--effort <e>] [--permission-mode <p>] [--harness <h>] [--strategy <s>] [--allow-payg] [--refresh] [--dry-run]
promptobus spawn --teamlead --brief <file> --task <root> [--slug <s>] [--strategy <s>] [--model <m>] [--effort <e>] [--harness claude|codex|opencode] [--permission-mode <p>] [--allow-payg] [--refresh] [--dry-run]
promptobus status [--task <id>]
promptobus done [--task <id>] [--keep-sessions] [--older-than <days>] [--yes]
promptobus abandon [<address>] [--task <id>]
promptobus stop <address> [--task <id>]
promptobus sweep <address> [--task <id>]
promptobus dismiss <address> [--task <id>]
promptobus warden [--task <id>]
promptobus review <path> [--task <id> | --title <name>] [--base <ref>] [--model <m>] [--effort <e>] [--permission-mode <p>] [--harness <h>] [--strategy <s>] [--allow-payg] [--refresh] [--approver [--brief <file>]] [--dry-run]
promptobus models [--strategy <s>] [--role <worker|reviewer|approver>] [--refresh | --no-probe] [--json]
promptobus lease [--as <address>] [--task <id>] [--wait <seconds>] -- <command…>
```

`abandon` is how the mailbox owner retires a participant whose harness reports the session dead and who has no Stop receipt. The owner's harness is whichever named this session, and the participant may be on any harness. The journal names the missing receipt and does not gain a Stop receipt. A live session is refused. `done` then closes the task.

`--harness` must be listed in `promptobus.json` `tools`. For a new ordinary `spawn` or `review` without the flag, an explicit or recorded strategy can select a harness from that list. Without a routing decision or an explicit choice, a new launch requires exactly one eligible harness. A repeat `spawn` uses its participant's recorded harness; a repeat `review` uses the reviewer's recorded harness unless an allowed explicit harness rebind takes effect. A teamlead lifts on Claude Code, Codex or opencode; Cursor is refused. A teamlead model can narrow the eligible set to one driver. A relift keeps its harness. A reporter lifts on Claude Code, Codex or OpenCode. With the shipped catalog, select OpenCode 2.3.2 with an explicit provider/model and no strategy. For Codex, name `--harness codex` for a Codex-only workspace. Its Codex private home disables project hooks and bus send, without writing the shared root. Ask that existing reporter with `promptobus report --task <root> --question <text>`; the command prints its completed reply. Launch options cannot accompany a question.

For a tree, the root orchestrator lifts a teamlead with `spawn --teamlead`. Its child task is the default in the lifted session's MCP entry; the teamlead reports upward by naming the root task explicitly. The teamlead runs at the install root on Claude Code, Codex or opencode. Give a Codex teamlead `--permission-mode full-access`: it is the narrowest profile under which its own workers and reviewers lifted in the measured proof. `--dry-run` shows the child task and session plan before starting it.

`--strategy` is one of `quality`, `balanced`, `speed`, `economy`, `balance`. Without it the command takes the recorded default if there is one, and otherwise routes nothing and takes the defaults. See [Model routing](#model-routing).

`--repo` is a path on disk. `spawn`'s `--brief` is required. `review --approver` takes `--brief <file>` for the approver's assignment: the lift prompt carries it, and after the lift the bus keeps `brief-approver-<slug>.md` in the task files, beside the worker's `brief-<slug>.md` rather than under that name. Do not send that assignment as a separate message for the approver to race its first turn. A later message to the approver stays legal. `--brief` without `--approver` is refused, because a reviewer's subject is the diff.

### Choose each participant's context

For a Host with selected context, choose `--context-purpose technical`,
`user-facing` or `author-voice` when preparing each participant. Supply additional
skills and exact resources with `--context-file <JSON declaration>` on `lead`,
`spawn`, `review` or `report`; BB uses the same flag on `task create` and
`participant add`. Make this choice as coordinator within the approved task,
without a separate question to the person for every launch.

Use the installed index descriptions to choose applicable skills, then read only
those chosen instructions to identify their required supporting files. Declare
the complete additional `skills` and `resources`, each with its reason and typed
`requires` edges. Paths are exact absolute files. Mandatory Host rules and the
module review skill stay required. Do not copy the owner's whole skill set or
profile into a technical assignment. Children need their own additional set.
A missing, ambiguous or excluded dependency blocks preparation; do not silently
omit it, broaden a directory grant or guess another source. For example:

```json
{
  "skills": [{"name": "task-check", "reason": "Validate the task", "requires": [
    {"kind": "resource", "path": "/project/.agents/skills/_shared/check.md"}
  ]}],
  "resources": [{"path": "/project/.agents/skills/_shared/check.md", "reason": "Required check instructions"}]
}
```

Replace example paths with admitted exact files. Dependency kinds are `skill`
with `name`, or `resource`/`rule` with `path`. Every additional dependency needs
its own declared node; a required rule must already be selected by the Host.
Native resource bodies must be valid UTF-8 without NUL, at most 256 KiB per file
and 1 MiB in total. Unsupported relative-resource layouts or non-owned delivery
collisions block preparation. BB keeps resource bodies behind authenticated
exact-file reads. Selection does not filter independently loaded provider or
global instructions, and does not measure actual token/cache/tool usage.

Read the worker's worktree path and branch from `promptobus status` or `promptobus_task`. Do not rebuild them from a name template. The worker may have switched branches: the line then says `WORKER CHANGED BRANCH` (`lib/worktree.js`). Publish the branch git reports.

Every native lift filters its parent's session environment, including
`PROMPTOBUS_OPENCODE_SESSION`, `OPENCODE_SESSION_ID`, `OPENCODE_SERVER_PASSWORD`,
`OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR` and `OPENCODE_CONFIG_CONTENT`, for all four drivers. The OpenCode child
gets its own contact record, holder password and config paths from the launch plan.
Explicit child values merge after the filter; do not pass parent values as child overrides.

Use `lead --resume --task <id>` only after the previous processes exit. OpenCode needs its original session database. Claude Code needs the same account store and transcript and has fixture coverage only. If proof is missing, preserve the records for inspection. Stop needs a receipt for the exact launch. Confirm mailbox ownership separately before `done`.

Lead a new Codex root with `promptobus lead --brief <file> --harness codex --permission-mode full-access`. The managed root requires this explicit profile because orchestration launches workers and reviewers; other profiles refuse before launch. Participants retain their own permissions. The managed holder binds the complete native thread as the root owner before its first model turn, then receives warden postcards. Worker, reviewer, teamlead and approver commands use that root task id. The Desktop chat supplies the brief and reads results; do not replace native mailbox delivery with a shell MCP identity shim. The person can inspect `status` and ask through `ask`; `done` refuses while the managed root or another native Codex participant lacks confirmed Stop. `lead` refuses an existing task rather than taking over its mailbox.

The Codex holder logs requested and effective model, effort, sandbox and network access before its first turn. A mismatch refuses the launch. Restricted network can surface as a DNS error: do not repeat fetch or dependency installation in the same denied sandbox or change machine DNS. Use an already authorized supported preparation route, or report the blocked participant operation. An unrestricted profile does not prove remote connectivity.

An active managed Codex root whose holder and app-server are both dead can continue with `lead --resume --task <id>`. It must retain its recorded private home and native thread; resume uses `thread/resume`, preserves the owner and journal, and refuses a closed task, an attached Desktop session, a mismatched thread or a live launcher. Normal `stop` and `done` retire the private home, so they are not a pause-and-resume mechanism. Before a new root is bound, its original assignment is injected as a native user message without a model turn; the first model input continues that assignment. A bound root whose first model turn fails retains its record, immutable assignment and history for recovery. Resume continues the injected assignment; a legacy record replays its original scope if user history shows it was never delivered. `promptobus stop orchestrator --task <id>` also cleans a dead managed root; an attached human root is refused. Before each model input, the holder refuses changed owner access and requires a fresh lift; restoring the old file does not clear the refusal. If owner access expires, renew the normal owner login and lift again: for this root, `lead --resume` once its holder and app-server have exited. Participants never receive the owner's refresh token. A dead launcher does not authorize replacing a live unbound holder; retry refuses while its holder lock or owned processes are alive.

A root already owned by a Claude Code session continues to use its messaging socket. `lead` does not convert an arbitrary Desktop chat into a managed owner. A teamlead lift records its own harness and native session as the child task owner, so Codex can lead both roots and children.

To Stop a finite managed Codex tree, the root first stops each owned child with `stop teamlead:<slug>` and retains its result and Stop proof. Then it requests `stop orchestrator` for itself. A pending self-Stop acknowledgement is not confirmation: an authorized observer inspects the retained receipt, terminal command accounting, clean app-server close and process absence. Stop leaves task metadata and its watch open. Do not use `done --keep-sessions` before confirmed Stop or treat self-Stop as a grant of mailbox ownership to another controller. Task closure and service shutdown are separate; follow the scoped owner route in the [Shared service reference](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/reference/03-cli.md#shared-service) only after all required native Stops are confirmed.

### Observe from Codex Desktop

The human's Desktop chat is not the managed orchestrator. Use the existing `promptobus digest --task <root>` projection for a progress snapshot. A terminal reporter question prints the completed answer from the bound session. The person can relay a decision to the existing root owner with `promptobus ask "<text>" --task <root>` from a plain terminal.

`promptobus observe --task <id> --wait 20` is for the selected task's already bound orchestrator only. It does not take mail, and it does not read through to child or sibling tasks. Use `nextCursor` as `--after <cursor>` after processing the page. Drain `more: true` pages and stop on closure or an idle deadline rather than starting new model turns just to poll. On failure keep the previous cursor. Stall marks are persisted observations, and worker results and review passes are not acceptance.

This command does not wake an idle Desktop conversation or inject a native notification. A separate Desktop thread cannot read message bodies through it; do not copy identity variables or claim the mailbox. A supported scoped Desktop route and live UI evidence are still needed for active-turn delivery.

Names: task id `<task-slug>-t<YYYYMMDD>-<HHMMSS>` (UTC), slug from `--slug` or the task title; worker slug `--worker`, else the repository directory, numbered `-2`, `-3` when another repository already holds it; worktree `<clone>/.promptobus-worktrees/promptobus-<task-slug>-<worker-slug>-t<date>-<time>` on branch `worktree-<that name>`; session `Worker: <slice title> (<MMDD-HHMM>)`, or `Review:` and `Accept:`, with the slug added on a name collision; Cursor names its own persist session (`lib/spawn.js`, `src/protocol.ts`).

`--title` names the slice and its session, and defaults to the brief's first line. `--task-title` names and pins the task; without it the task title joins the slice titles with ` · ` (`lib/spawn.js`).

Without `--task`, `spawn` joins the bound task, else the only active one, else creates one, and refuses to join a task another session owns. A second `spawn` into one repository without `--worker` reuses the first worker's address: it restarts a dead session and refuses a live one (`lib/spawn.js`).

`--effort` and `--permission-mode` are checked against the chosen harness before any write; a `--model` of another harness is refused by its binary only after the task and worktree exist; `spawn --teamlead` refuses a catalog-rated model with no tuple on the named `--harness` before any write (`lib/spawn.js`, 03-cli § An explicit model the catalog does not rate).

`status` prints the warden line, `warden: alive` or `NO WARDEN`, and only reads; the next `spawn`, `review`, `send`, bus tool call or turn end starts a missing warden (`lib/status.js`, `lib/warden.js`).

`stop <address>` requests Stop for one participant. Only confirmed Stop retires its disposable session record; the task, participant and mailbox stay. Across harnesses, an unresolved Stop retains the session record. Do not treat a refusal or unconfirmed attempt as proof that the session is closed. A managed Codex root stopping itself receives a pending acknowledgement: check the retained Stop proof from another authorized session after the requesting command completes. An unresolved Codex Stop keeps the record and private home. `sweep <address>` removes one accepted piece's worktree and branch once its session is dead and its merge is proven. Artifact records, `files/` entries and blobs stay on the task journal. `dismiss <address>` only stops watching. The task mailbox owner or an approver of this task in its own recorded session may call these; `done` is the owner's alone ([03-cli § Status, done, sweep](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/reference/03-cli.md#status-done-sweep-dismiss-history)).

`done` closes the task, first refusing while any native Codex participant lacks confirmed Stop (`--keep-sessions` included), stops the other sessions the bus started unless `--keep-sessions`, removes the worktree and `worktree-` branch of each closed task whose session is dead and whose work is proven merged, and last removes journals of tasks closed over 14 days ago. `--older-than <days>` previews that removal at a shorter age and deletes nothing; `--yes` applies it (`lib/done.js`, `lib/native-lifecycle.js`, `lib/prune.js`).

`review <path>` without `--task` picks up the single active task that records the path. The diff base is `--base`. Otherwise, in a worker worktree, it is the merge base with the local default branch, except that the recorded branch point is used when the worker branch is already merged or the default branch was rewritten, and the repository default branch when neither exists; in the main clone it is the repository default branch. The command prints it (`lib/review.js`). A repeat `review` sends the new diff to the live reviewer: `--strategy` is ignored, and another `--harness` is refused until `promptobus stop <address>`.

A `review` that opened a task and failed to start its reviewer leaves an active orphan that a repeated `review <path>` without `--task` skips, and prints `promptobus done --task <id>`. A failed `spawn` keeps its task and record for a repeat of the same command (`lib/review.js`, `lib/spawn.js`).

A Codex holder declines an MCP server's own elicitation with `{ action: "decline" }` and accepts Codex's per-call tool approval for a thread-wide MCP registration configured in the participant home (`environmentId` absent or null) ([03-cli § The Codex holder](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/reference/03-cli.md#the-codex-holder)).

## Model routing

`auto` is not a CLI value. You classify the task and hand `spawn` or `review` one concrete `--strategy`.

### The rubric

| The track is | Strategy |
|---|---|
| A contract, an architecture change, security, a data migration, an incident — or a task whose statement is still ambiguous | `quality` |
| Ordinary development: a feature in a known subsystem, a bug with a repro, tests for behaviour that already exists | `balanced` |
| Reconnaissance, reading a subsystem, and a small precise change in a named file | `speed` |
| Bulk low-risk routine: a mechanical rename, a mass import rewrite, a formatting sweep | `economy` |
| You pay for several harnesses and want them spent evenly — spend from the account that is behind the pace of its own window rather than from the best-rated one | `balance` |

**The price of a mistake moves a track up one row**, in that order: `economy` → `speed` → `balanced` → `quality`. A mechanical rename that touches a published surface is `speed`. A small precise change in a payment or auth path is `balanced`. Ambiguity is already priced in — an unclear statement is `quality` outright, not one row up from where its subject would sit.

Classify each track on its own. One run may spawn `quality` and `economy` side by side.

Unnamed routing offers only tuples rated for the requested role. An explicit `--model` with `--effort`, or with only one catalog effort for that model on the named harness (across harnesses if none is named), overrides the role filter with `role-not-rated-named`: it names the requested role and the rated roles. Efforts are counted before filtering, so a denied or unavailable effort does not grant an override. All allow and deny layers, native inventory, availability, subscription exhaustion and PAYG safeguards still apply. Overlays cannot widen tuple `roles`.

Role quality floors are soft; on the ten-point scale they default to worker 5, approver 7, reviewer 9; a pick below one carries `<role>-floor-not-met` (`src/registry.ts`). The shipped catalog rates no Anthropic model on Cursor (`models/catalog.json`).

`balance` is outside the quality ladder, not a general default. Propose it for a long run across subscriptions or when an account runs short; within each harness it ranks by `balanced`. Reviewers have no pinned harness ([solo-review](../solo-review/SKILL.md) § Reviewer strategy).

Each live participant of the task on a harness costs its tuples 5 score points by default (`penalties.liveParticipantPerHarness`), at most 20 (`penalties.liveParticipantCap`), under every strategy. `balance` chooses the harness by pace, so the penalty only orders the tied band. The `balance` projection uses `caps.liveParticipants.<harness>` as a ceiling; live-cap admission enforces it for every strategy and explicit model choice (03-cli § Live-cap admission).

### When `models` says an account is running short

A `near-limit` line names the harness and proposed switch: `economy` if every paced harness is short on level or rate, otherwise `balance`.

A `window-nearly-spent` row means that harness left automatic selection at 90 % or more of its binding window used; it returns once a `--refresh` shows the window refilled, or when the person names it with `--harness` or `--model`. A `candidates-empty` refusal carrying that detail means every account is past the threshold, and whether to name one and spend it is the person's decision, not yours.

Show the person the warning and affected tuple. Only with their agreement run:

```text
promptobus models strategy --set <name>
```

This sets the host's `defaults.strategy` for subsequent lifts without `--strategy`. `promptobus models strategy` shows the default and source; `--clear` removes it.

### When the local runs disagree with the catalog

Run `promptobus models calibrate` when experience contradicts a pick or after a long series on one harness. It proposes `speed` and `quotaCost`, never `quality`; insufficient data yields no proposal. Show the evidence before `promptobus models calibrate --write` updates the user overlay. `--yes` records prior consent; it cannot replace asking.

### The one question the tool cannot answer

If the run uses Cursor and `models` reports its plan missing, ask once. The user overlay at `~/.promptobus/model-routing.json` takes:

```json
"account": { "cursor": { "plan": "<the plan name>" } }
```

The plan is display-only; its absence never blocks a lift.

### The strategy envelope

Agree the envelope with the user before the first spawn, in the same approval as the split. Word that agreement as [Messages to the person](#messages-to-the-person) says. It names three things:

- the strategy of each track;
- the harnesses the run may use;
- whether pay-as-you-go is allowed (`--allow-payg`).

A fallback **inside** the envelope needs no second approval: a preflight that excludes the first candidate moves to the next one on an allowed harness, and the user already approved that. **Leaving** the envelope does need one — another harness, pay-as-you-go they did not allow, a strategy other than the one agreed for that track. Ask, in the words [Messages to the person](#messages-to-the-person) gives; do not widen it yourself.

`promptobus models [--strategy <s>] [--role <worker|reviewer|approver>]` is how you see what a strategy would pick before spawning. Show it when you propose the envelope. It probes the harnesses by default and updates the availability cache; `--no-probe` reads the cached readings only. On `spawn` and `review`, `--dry-run` reads the cache and starts nothing.

`promptobus status` prints the strategy, tuple, snapshot age and warnings of every routed participant. Audit the envelope there during the run, not only at its start. A lift routed by the recorded default rather than by a flag says so, so a run made under a switch the person agreed to is auditable as one.

### Close-time telemetry refresh

`promptobus done` writes one local telemetry record per recorded harness generation of a participant with a model, plus teamleads and the root orchestrator with a recorded session identity or model.

`done` refreshes the represented harness windows automatically. On refusal or timeout it warns, leaves the end reading absent and still closes. Local records may contain usage counts, not prompt or token contents.

### Constraints the user named

An explicit `--harness`, `--model` or `--effort` from the user travels to the CLI unweakened. **Never rewrite a named model into a strategy**, and never pass a strategy as its alternative: a named value is a constraint the resolver applies, and the CLI ends with diagnostics rather than substituting when it cannot be met. Report those diagnostics to the user; do not pick something else for them. A named model the catalog does not rate is not routed: the lift runs that id as typed under the policy in force, on `--harness` or else on Claude Code, and warns that the strategy routed nothing. Name `--harness` with it when it is not a Claude Code model.

### Step up after two rounds

`promptobus status` prints the review-round count on each participant line. When it reaches two, inspect the rounds for progress: two review rounds on one worker with no progress — the same findings return, or a fix breaks what it fixed — mean the model is under the task. A finding you filed, or the user ruled out, and named to the reviewer is not a returning one. Step up once, and only once, without asking again if it stays inside the envelope:

1. the next strategy up the rubric, or
2. an explicit `--harness` / `--model` / `--effort` tuple you name.

Re-spawn that track. Name the step-up and its reason in the run's result: a run that quietly cost more than its envelope is not auditable.

A consumer layers its own policy on top of this rubric — which models it forbids, where its reviewer runs. That belongs in the consumer's own skills, not here.

Flags, reason codes and error codes: [reference/03-cli.md](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/reference/03-cli.md) § Model routing. The catalog and overlays: [guides/model-routing.md](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/guides/model-routing.md).

## Mail

Do not poll when the warden is active. It knocks for actionable owner mail, not readable progress-only `status`. A knock names each message's type, sender and size and never carries its text. Only `promptobus_mailbox` marks mail read. Call it, then ask the bodies you need by id.

A lost knock loses nothing. The mail stays in the mailbox.

`PROMPTOBUS_WARDEN=off` disables the warden. Then participants must poll `promptobus_mailbox`.

Each driver declares one activation, `push` (the warden knocks) or `pull` (the participant polls); all four shipped drivers push (`src/driver.ts`). A knock during a turn is queued for the next turn, not steered into the running one (`activate` in `lib/driver-*.js`). A repeat knock previews only messages that arrived after the previous knock; the first knock, and the first after the session behind the contact point changed, carry the whole list. A contact point held by a session other than the address's own gets no knock, and `status` shows self-wake (`src/supervisor.ts`).

`self-wake — starting up; clears on the first knock` in `status`, the orchestrator's line included, means no contact point was handed over yet, not a broken channel (`lib/status.js`).

A Claude Code session in `bypassPermissions` without `"crossSessionInbound": "accept"` holds a postcard as a dialog; the lift writes that key for such a participant (`lib/driver-claude.js`).

The Stop guard (`promptobus guard`) returns the turn when the mailbox is unread. Same unread set twice, then it warns and lets the turn end. Empty the mailbox. Do not remove the hook.

## Worker protocol

A participant's first bus message is `status`: what it read and what it will do. Use `status` for nonblocking progress, not to request release or a mandatory answer. Before ending a blocking HOLD, send an actionable `question` to the person or participant who can answer; release comes as `answer`. Use `result` for completion, not a final `status`.

The spawn preamble reports repository dependency state. On a fresh worktree, dependency installation runs first and the repository generator after it, both before launch files are written; the launch files are written once with both outcomes. The preamble says when installation succeeded and need not be repeated, when it refused and which command to run by hand, or when there is no lock to install. A repeat spawn does not rerun or check dependencies in the surviving worktree, so the worker must look before relying on them. If installation is interrupted, the worktree can temporarily have its journal record but no launch files; a repeat spawn rewrites the launch files without checking dependencies.

A worker that cannot continue sends `question` and ends the turn. You answer with `answer`. Do not guess for the user.

Before `result` the worker sends the gate record `gates-<slug>.json` and the handover record `handover-<slug>.json` as `artifact` messages; `send` refuses one that fails its schema and names the faults ([04-protocol § The gate record](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/reference/04-protocol.md#the-gate-record)).

Evidence of a check is the command, its exit code and the gate count in the participant report and in `result.md`. The repository gates and the package's own live scripts do the checking. Native participants prove a check by the command, its exit code and the gate count in the report and in `result.md`. Do not build a bespoke verification harness. The orchestrator does not add wrapper scripts, receipt files, hash manifests or frozen review packets. Nobody adds their own wrapper scripts, receipt files, hash manifests or frozen review packets beyond what the package's own tools and repository fixtures already define.

A task's closing criteria must be checkable on the current machine. A live measurement that needs an unavailable resource (another OS, an exhausted limit, an owner action) moves to a child card, and the parent closes on the checkable part.

The paragraphs below are the BB route's own evidence recipe. Opaque UTF-8 `.txt` receipts, `commands/command-runner.js`, `commands/record-command.js` and `commands/evidence-prepare.js` are the package's tools for that route. They stay. They are not a bespoke verification harness, and a participant does not add another wrapper script, receipt file, hash manifest or frozen review packet beside them.

For the optional BB source plugin, prepare the exact owned and read roots, command cwd, build/output paths, temporary root and writable cache before `task create` or `participant add` reserves a participant. Supply the selected generation's launch/control/command and evidence input schemas, complete role literal, exact command argv/env and concrete `notRun` reasons. Do this with authorized no-model setup; do not launch a diagnostic participant to discover missing inputs. Run `node <generation>/commands/command-runner.js --preflight --admission /absolute/owned/command.json --output /absolute/owned/run --by ACTOR -- EXECUTABLE ARGS`. It checks the supplied local plan and may create missing owned/build/tmp/cache/output directories strictly below a preexisting declared owned ancestor. Read roots, environment, cwd and lease/measurement authority must already exist. This setup observation proves neither current dynamic authority, producer/evidence truth nor permission eligibility; real admission and evidence checks still run before reservation, and execution rechecks current authority.

Choose the supported checkout and permission route for the required gates before launch, including process visibility when native tests require it. A grant, BB `accept-edits`, an agent-origin form answer and a sent command do not establish escalation eligibility. If a genuine user turn is required, give the person the actual bound thread, exact bounded command and steps: open that thread, use **Send**, then select **Allow once** on the actual request for that command. That approval covers only that request. If the route is unavailable, retain the refusal or historical red and name the blocked gate as `notRun`; do not change actor, transport or permissions or repeat diagnostics. Native `full-access` requirements above describe native launches, not BB eligibility.

On a new route, complete the first real scoped card through independent review and acceptance/publication on current main before broader dispatch through that route. Land a shared prerequisite before its dependants; unrelated already-authorized work with separate resources may continue. Runtime identity comes from the existing `bb promptobus runtime describe` server/selected-host observation and recorded frozen generation. Use actual public task, thread, environment and owned-command evidence; do not require an unavailable global PID-to-BB-session mapping. Missing observations remain `UNKNOWN` or `notMeasured`, without waiving required process or cleanup gates.

Give the worker its canonical evidence recipe and exact owned input paths before the first relevant mechanical check. BB uses opaque UTF-8 `.txt` evidence, so do not require native-schema gate/handover records there. Capture the immutable `commands/command-runner.js` launcher with `commands/record-command.js`, await its terminal return, then assemble finalized originals with `commands/evidence-prepare.js`. Preserve the inner executed outcome and the outer terminal receipt/stdout/stderr; a complete inner receipt alone cannot establish launcher finalization. Follow the BB source plugin's compact evidence recipe and use the existing uploader's actual ordered part IDs. The constructor runs no suites. Repair packaging from originals without repeating an unchanged suite or inventing a receipt, PASS or not-run execution.

A BB initial review assignment carries exact current source/diff, required current command/raw evidence and explicit required prior findings and failures. Optional `support` retains the immutable multipart history index with original source/base/producer and hashes; selected history contributes zero current gates. Keep unrelated historical read/status originals available on demand without requiring them again in each closure. The same reviewer's findings closure keeps its exact changed source and relevant prior findings. Selection does not waive required gates, the exact owner declaration, token/source freshness, independent review or current acceptance; changed source requires the checks selected by the repository's acceptance procedure.

Before adding that reviewer, declare its actual environment/path, clean source SHA, original producer and binding mode, source environment and immutable binding branch/base separately from the review diff base. Use an ordinary matching reviewer environment and exact grant; do not rewrite a binding or substitute the diff base into its recorded base to pass admission.

The minimal BB default is the existing owner as executor and one fresh independent reviewer. Required checks, evidence assembly and integration bookkeeping use authorized code; an extra model needs an explicit responsibility. The optional approver pipeline remains available. Supply full current diff and relevant prior findings without the executor's private reasoning. The reviewer preserves its complete bounded report and includes one strict `Acceptance decision: {JSON}` line before the completion marker and release, copying canonical source/evidence identities from the authenticated task projection. After reading the complete report, the current owner uses `bb promptobus task accept --task TASK --reviewer REVIEWER --result RESULT_ID`. Exact current assignment/result, source/base/producer/manifest and passing required receipts are checked. A completed review's grant may remain ended. Logical acceptance records `physicalClose: false`; report completeness, Stop, drained calls, task done and delivery retain separate proof requirements. Source changes require fresh review.

BB consumers may select exact mandatory rules and their declared required dependencies, plus applicable skill roots, through the optional role/task Host selector. Preserve authority, permission and ownership rules. Technical work should not select unrelated writing profiles; user-facing or explicit author-voice work can select the requested style. Prepared selection is a maximum: expansion requires preparation again. This filters the Promptobus payload; independent BB/provider context remains a separate integration dependency, and bytes alone do not prove token savings.

For native workers, when the worker is done it takes mailbox, then sends `result` (what changed, gates as numbers, what is still open). Check its gate and handover records, then run `promptobus review` on its worktree. The reviewer's findings come to you: validate each — keep it for the worker this round, file it in the tracker, or take a fork to the user — and send the kept ones to the worker as `review`. You do not reject a finding yourself: a dispute over one goes to the user. The worker fixes and sends `result` again; check the records of the fix, tell the reviewer in a `status` message which findings you filed (with their ids) and which ones the user ruled out, and run the same `review` again. The loop ends when the reviewer returns a pass with no new finding and no kept one still open, never on your own reading of the diff, however small ([solo-review](../solo-review/SKILL.md) § Collect the report); only then lift the approver. Keep the reviewer alive until the piece is accepted: the same session reads every new version with its earlier findings in mind.

You do not merge the worker branch until you accept the result. The worker does not push and does not edit the main tree.

## Machine lease

Independent source work, setup, builds, no-model capture, focused checks, ordinary full suites and gates need no global machine lease. Before allowing overlap, name each actor's distinct worktree, build output, temporary root and writable cache, and stay within the approved card/actor limit. A pending permission or dependency wait reserves no generic compute capacity. Revalidate the exact current phase, token, scope and resource authority immediately before a delayed command executes.

Reserve exclusivity for a named conflict: mutation or publication of the same clone/ref, a shared mutable path/service, or an explicitly controlled performance/load measurement. Publication still uses `promptobus lease --key <clone-root> -- <command…>`; canonical directory keys make aliases share a lease. Distinct resources may progress together. Record a deliberate default-cache diagnostic as an exception with its exact path claim.

`promptobus lease -- <command…>` remains an optional machine measurement wrapper; the FIFO/keyed API is unchanged. A controlled measurement declares its scope, relevant competitors and any intentional parallel children before starting; those competitors must use the same declared boundary. The wrapper does not intercept bare commands elsewhere. Ordinary gates do not silently become controlled measurements. Do not nest a lease on the same resource.

Currently executing work and confirmed or UNKNOWN writers retain their resource until task-owned terminal evidence permits release. Administrative parking, idle metadata or grant revocation alone does not establish Stop/drain. Preserve original commands, failures, call completion, exact source/gates, independent review and quota evidence when allowing concurrency.

## Planned whole-run pause

### Pause at the owner's limit threshold

The owner sets the threshold for the harness window and approves pausing the whole run. A `near-limit` line from `promptobus models` is one input, not a trigger. Record the binding window and its reset time in UTC. Stop dispatching new work; let in-flight work reach a safe boundary and record anything still running or unconfirmed.

1. Send `pause` as `status` mail with `promptobus_send`, one per teamlead and directly managed participant that has a send route. Include the reset time, what to save and where to reply. Each teamlead does the same in its child task. Use only the contacts of the current task; do not send as the child owner from the root. The reporter cannot send mail: do not ask it to acknowledge either `pause` or `continue`. The root records the reporter's observed status separately, with any unknowns, not as an acknowledgment.
2. Before ending the turn, each participating address saves a state file in `files/` of its own task. Use the artifacts directory reported by `promptobus_task`: root and teamlead owners with write access can write their own new file there; a write-capable worker or approver can send a local draft as `artifact` to its task's `orchestrator` and use the landed name. A read-only reviewer sends its state as `status` for its coordinator to save in that task, without gaining write access. Record the assignment, latest completed work, next step, branch and worktree where applicable, relevant mail IDs with their task, and in-flight work or unresolved checks. Acknowledge with `status` citing the original message ID and naming the saved file (or giving the state to save for a reviewer). Teamleads also report their children's acknowledgments and gaps. After checkpointing, end the turn and do not resume work on other mail while paused.
3. The root saves its own state in the root task's `files/`, including the owner's decision, reset time, paused addresses, checkpoint paths and any missing acknowledgments. Set a one-shot timer for the reset in an already approved host scheduler to prompt the root to check the window; if none is available, arrange a reminder with the owner. Promptobus does not schedule or enforce the pause. Leave tasks, worktrees, bindings and retained Stop evidence intact: do not use `stop`, `done`, `abandon` or a mailbox claim to implement a pause. A checkpoint, an idle turn and a timer are not Stop or drain evidence.

Use `status` both ways for `pause` and `continue`. Do not use `question` or `answer` for this exchange: it must not create a new question or close an unrelated one. Status-only mail does not wake the root or a teamlead's child `orchestrator` mailbox. Arrange an explicit mailbox check by the existing authorized sessions for both transitions. Each coordinator reads `promptobus_mailbox` in its own task and matches acknowledgments by sender and the outbound message ID. If an authorized check or a matching acknowledgment is missing, leave that participant unconfirmed; a sent ID, unread count or idle line is not an acknowledgment.

### Continue after the reset

Verify that the window has reset. Inspect the root and each child with `promptobus status --task <id>`; the root sends only to its own task. For a live, eligible session, send `continue` as `status` and check for a `status` acknowledgment citing that `continue` message ID before counting it as resumed. Each live or relifted teamlead checks and continues its own participants. Record the reporter's observed status, not a reply. Do not override an intentional Stop, a pending interaction or a missing grant. Use [Stops](#stops) for other dead roles, not the teamlead command.

For a verified dead teamlead, the current root owner can relift the existing address into its active child task with the same slug and recorded harness. Keep the approved launch options. The continuation brief names all three inputs:

- the original brief (the exact kept file in the child task);
- the previous teamlead's state file in that child's `files/`;
- the unread mail for that teamlead in the linked root and child mailbox slots. Name the tasks and any known relevant message IDs; have the successor read its own mailbox rather than claiming or draining it before relift.

```bash
promptobus spawn --teamlead --brief <continuation-file> --task <root> --slug <existing-slug>
```

Codex relift still requires the previous retained terminal proof. An unreadable Claude registry is not proof of death; public relift under that condition and real Claude reconnect behavior are unverified. If liveness, authority, required Stop proof or recovery inputs cannot be verified, report the gap and leave that teamlead blocked. Do not substitute another identity, clear protections or forge a binding.

A relift starts a new session, not the old conversation. Context beyond the state file, original brief and retained mail is lost unless independently recorded. Before dispatching, the successor reads those inputs and sends `status` to the root naming what it recovered, what is missing and which children still need recovery. Check that the root alias and child owner name the same accepted session. The child health line is scoped to the accepted generation, not inherited from its predecessor. A startup health line does not prove binding, delivery or Stop. Synthetic reconnect checks exercise generation and identity fences; they do not establish a live Claude reconnect or public relift with an unreadable registry.

## Stops

`promptobus status` prints a stopped participant with a reason and a driver route. Follow that route. Do not invent a attach/stop command for a harness you have not read. `status`, `spawn`, `review`, `done` and `stop` fill the harness's own commands, such as `claude attach <id>`, into their routes from its driver (`lib/driver-claude.js`).

A stall goes to the warden journal once per sighting, to `status` and to the orchestrator's `promptobus_mailbox` reply, with no postcard; a refusal naming a reset sends the orchestrator one `unreachable` postcard and holds knocks to that participant until the named reset (`src/supervisor.ts`, `lib/server.js`).

A line that says the process is gone is not a stop. Recover a retained dead managed Codex root with `promptobus lead --resume --task <id>`. For a teamlead see [Continue after the reset](#continue-after-the-reset). Re-spawn other roles: `promptobus spawn` for `worker:<slug>`, `promptobus review <path> --task <id>` for `reviewer:<slug>`, `promptobus review <path> --task <id> --approver` for `approver:<slug>` after the reviewer has sent a result. Spawn cannot create a reviewer or approver address.

A participant who sent you mail and then ended the turn is waiting, not stopped.

For an idle BB participant paused without an intentional Stop or other user protection, first inspect the existing recovery state and current same-grant authority. A canonical `answer` ID proves it was sent, not read or applied. Use normal `bb promptobus participant resume --task TASK --participant PARTICIPANT` only while that grant remains active and the thread is eligible. Within the existing bounded delivery budget, inspect pending sequence/epoch and fresh status, require `promptobus_mailbox` consumption and a substantive status naming the answer and applied scope, then the required result after the current assignment boundary. An ended token needs a fresh bounded phase; an intentional Stop or pending user interaction remains protected. Missing acknowledgment stays blocked after the bounded attempt; do not clear every pause or loop through diagnostic turns.

## Not this skill

- One diff, no workers: [solo-review](../solo-review/SKILL.md)
