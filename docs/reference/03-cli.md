# CLI

Parser: `lib/cli.js`. Commands: `lead`, `spawn`, `step`, `review`, `report`, `models`, `stats`, `status`, `digest`, `observe`, `send`, `ask`, `link`, `unlink`, `message-order`, `done`, `abandon`, `stop`, `sweep`, `dismiss`, `history`, `guard`, `warden`, `service`, `mcp`, `install`, `uninstall`, `lease`. That list is the whole vocabulary: a message that names anything else names a command nobody can run. `promptobus/cli` exports it as the frozen `COMMANDS`, and the refusal of an unknown command joins that array, so a host passthrough reads the vocabulary rather than a copy. `test/cli.test.mjs` reads the dispatcher's own `case` labels, holds this Commands list equal to them aside from the aliases, and checks both the command name and its wrapper: it fails on any `formatCommand`, `busCommand` or `formatNpx` call under `lib/` whose command is a string literal outside them, and on a `formatCommand` or `formatNpx` call whose literal command is one of the package's own labels. It also scans non-comment string literals recursively under `lib/` for `promptobus <known-subcommand>` outside those wrappers; low-level seams receive the formatted command from their host-aware callers, so no allowlist is needed. A hint a host assembles by template is not checked — the package cannot read it.

Help and `--version` do not load the standalone host. Every other command does.

## Live Codex and mixed verification

The source checkout's `scripts/live-codex.mjs` and `scripts/live-mixed.mjs`
require observations before launch and after cleanup. Only a normal `pgrep` exit 1 means no matches.
A spawn error, signal or failed exit makes the snapshot unavailable. A successful
comparison subtracts PIDs already present in the baseline for each of the two
patterns, `Caskroom/codex` and `app-server --stdio`; any newly observed PID fails it.

Only `ENOENT` counts as a missing config file. The scripts compare the normalized
hash of `~/.codex/config.toml`, ignoring only marketplace refresh timestamps.
An absent file at both snapshots is unchanged; appearance or disappearance fails
the comparison. Other read errors make the snapshot unavailable. An unavailable
baseline exits 1 before launch; an unavailable final snapshot fails the run after
cleanup. Neither proves that the system was clean or the config unchanged.

The mixed run reads the Cursor and personal Codex registries before launch and
again after `Stop`. It reports three separate session registry verdicts.

- **Cursor registry.** The final snapshot must contain no names absent from the
  baseline.
- **Personal Codex registry.** The baseline and final snapshots must contain the
  same set of names. Order is immaterial. On a mismatch, the verdict lists `added` and
  `removed` names separately. The two snapshots show which names were present
  when read. File contents, changes between reads, and who made any change are
  outside the scope of this observation.
- **The run's own Codex registry.** Its session directory must be empty after
  `Stop`, before the stand is removed.

Of the read errors, only `ENOENT` is treated as an empty listing. Other read
errors make the observation unavailable.
A failed registry baseline read stops the mixed run before it creates the stand.
A failed final registry verdict leaves the stand available for inspection.
An unavailable final read reports the path and error while the other registry
checks still run. Normal cleanup still attempts to close the owned service.

The [registry tests](../../test/live-mixed-registry-hygiene.test.mjs) compare
personal Codex names after reordering, addition, removal and replacement.
The [machine checks](../../test/live-mixed-hygiene.test.mjs) cover an
unreadable process list, a surviving owned process and a remaining pane.

Mixed runs may share a `TMPDIR`. Final cleanup removes only the current run's
stand after confirming its own cleanup; an unconfirmed result retains it.
A neighboring directory's prefix and creation time do not establish whether
this run stopped. The pre-start sweep of previous stands follows separate
[ownership rules](../guides/contributing.md#sweeping-run-directories). Session
registry names are a separate observation from directory cleanup.

Normal mixed cleanup starts both native Stops before awaiting either, with one
5000 ms deadline established at cleanup entry. Each driver receives the remaining
allowance from that same deadline. Service closure has a separate boundary.

## Claude package canary verification

The canary compares only the marketplace names in two snapshots of
`~/.claude/plugins/known_marketplaces.json`: before the installed version check
and after the live loop, even if the loop fails. Name order and changes to
values under an existing name do not affect this verdict; a name added or
removed between the snapshots does.

Only `ENOENT` counts as an absent marketplace file, which contributes an empty
set of names. Other read errors, invalid JSON, and an invalid marketplace map
make the observation fail.

The canary also observes selected settings and plugin state. It does not verify
the entire home directory or detect changes that are reverted between snapshots.

## Portable role instructions

`promptobus/instructions` exports pure worker, reviewer, approver, teamlead,
reporter and orchestrator renderers with TypeScript input types. Native planners
retain launch, permission, snapshot and repository preparation; the renderers
receive the resulting task context and concrete tool, continuation, environment
and publication bindings. Extraction preserves the native prompts and supported
role refusals. [Source mapping](../../lib/prompts/README.md).

For BB, `renderBbInstructionSkill` supplies the standing role contract and
`createBbInstructionDelivery` separates a short skill selection from an initial
task-context prompt. The caller obtains authenticated bindings before creating
that context; a renderer authenticates nothing and grants no rights. Snapshot and
gate evidence can be named as declared artifacts. Long role text belongs in plugin
skills; long task inputs belong in initial prompts or artifacts, since dynamic
configuration instructions are limited to 4096 characters. A changed model or
role requires the corresponding supported session setup, not hot reconfiguration.

The returned SDK-compatible configuration selects no tools (`tools: []`). The
caller adds its authenticated registered tool selection before `agents.configure`;
putting tool names in the prompt alone does not expose them. A BB approver sends only to the task orchestrator, even when the worker is a registered contact.

## Launch previews

Use `--dry-run` with `spawn`, `step`, `review`, `report`, `lead` or `lead --resume` to preview a launch. The preview reads the existing journal without recovering it. It leaves the checkout, launch files and grants untouched and does not start a participant. When a gate or reviewer checkpoint needs committed facts, the preview checks the message-order fence and quarantine. It refuses to use facts while the fence changes or the journal contains unresolved mail. A live operation retains normal recovery.

When the Host reports an uncached requirement, the preview prints `preparation required` with its source and unresolved ref, then exits successfully. Launch previews use cached model availability and local session observations. An absent session observation remains unknown. A missing file in a confirmed context still produces an error.


A resume preview validates the retained owner and binding from disk. The plan reports that a real resume still has to verify that the previous launcher, holder and app-server have stopped.

Git reads during preview require a Git executable that supports `--no-lazy-fetch` (Git 2.45 or newer). A Git executable that rejects the option stops before reading objects. If the review needs an object absent from a partial clone, the refusal names its object ID. Prepare the required objects before retrying.

Before comparing the working tree, review preview checks the effective Git filter for tracked paths. It refuses a path with a configured external clean or process filter and names the path and driver. The comparison itself uses packaged Git metadata and a snapshot of standard file-conversion settings, including the effective `core.attributesFile`. An explicit attribute tree (from `attr.tree` or `GIT_ATTR_SOURCE`) must resolve locally. If the repository has `info/attributes`, preview reports its path and stops before comparing files because the isolated comparison cannot keep its precedence. Preview discards the result if it finds that file after a comparison. It reads the target index, objects and working tree without loading the target or user Git configuration during comparison. Committed changes to submodule revisions are included. Preview skips uncommitted changes inside submodule checkouts.

Preview reads of committed facts accept the same journal volumes as ordinary reads. The ownership, fence and quarantine checks still apply. The feed limits described under [observe](#observe) apply to observation requests.


## Lead

Choose a driver with managed root operations. When several qualify, pass `--harness` or
use a routing strategy. A new launch does not imply support for resuming a retained owner.
Resume uses the recorded driver and refuses a different one. Preview defers process checks.

For Claude Code, run `promptobus lead --harness claude --brief ./task.md`. The default permission mode is `auto`. Use `promptobus lead --resume --task <id>` after the launcher and native process have exited. A missing transcript or a different account store blocks the launch. The [Claude Code root contract](05-drivers.md#managed-claude-code-root) has fixture coverage only.

`promptobus lead --harness opencode --model provider/model --brief <file>` uses
`--permission-mode auto`. The server must report the selected provider, model and variant
before the first turn. Each task has a private database. After interruption,
`lead --resume --task <id> [--brief <continuation>]` requires the original database,
session id, creation time, workspace and previous launch proof. The previous launcher
and server must have exited. A missing session refuses recovery. Only a session recorded before submission can replay an empty history.
Empty history after dispatch or uncertain delivery refuses recovery. Stop targets that session and
retains a running server when it cannot prove the session list is empty.
An unbound attempt with retained files requires inspection before retrying the same task.
Cursor remains unavailable because project MCP servers can enter the shared checkout launch.

For a managed root, run `promptobus stop orchestrator --task <id>` from an authorized session.
Before `done`, Promptobus checks the [Stop receipt](04-protocol.md#managed-root-stop-receipts)
and the caller’s authority separately. A terminal with only a task ID cannot claim the mailbox.

### Codex root

`promptobus lead --harness codex --brief <file> --permission-mode full-access [--task <new-id>] [--title <text>] [routing flags] [--dry-run]`
starts a managed Codex root orchestrator at the install root. It creates a new root task,
not a child. An invalid task id or an existing task refuses before
session preparation; the existing owner and journal remain unchanged. The first brief
heading supplies the title when `--title` is absent. Without `--task`, the command generates
an id. The unrouted Codex default is `gpt-6-astra`; `--model` or routing can select another
model exposed by the account.

The Codex root owner receives canonical skills and the mechanism MCP set in a private home,
without writing a project layer at the shared root. It requires explicit
`--permission-mode full-access`, selecting `danger-full-access`; other profiles refuse
before routing, reading the brief or creating a task. Participant lifts under a workspace-write
owner are unsupported. Participants retain their separate permission profiles. Project hooks are
disabled in its thread. Before binding, the holder preserves the original assignment as a
native user message with `thread/inject_items`; this starts no model turn. The first model
input continues that stored assignment. The holder waits after `thread/start` until the complete native
thread identity is recorded as the task owner, then begins the first model turn. Worker,
reviewer, approver and teamlead commands use the same task id and their existing role gates.

The holder and warden wake this owner for actionable mail, not for readable progress-only `status`. From a plain terminal, `ask --task
<id>` sends a question as `user`, and `ask --answers --task <id>` consumes its replies.
`status` and `digest` inspect progress. `done --task <id>` refuses while the managed owner
or another native Codex participant lacks confirmed Stop, `--keep-sessions` included.
`--dry-run` prints the plan without creating a task, a participant home or a model turn. Actual launches hold a task-scoped
lease until native binding completes; a competing launcher refuses before touching session files.
A dead launcher does not make its detached holder dead: a retained live unbound root also
refuses retry, even under a different title. Once its owned processes are gone, a retry
removes the dead unbound registry record before reusing its private home. Rollback changes
only the record of its own launch. The holder lock covers startup before process ids are
published, and an immutable launch nonce prevents a delayed child from adopting a replacement
record. Stale cleanup and holder acquisition hold the same launch-transition mutex. A live
retained sibling prevents cleanup of their shared private home. Native callbacks patch only
their own launch and remove only their own lock and socket. This command does not claim or
convert an existing Desktop chat.

On Codex 0.158.0, a live managed owner read its task metadata on the first turn, received
mail through warden wake, answered `user`, and stopped on `done`; the recorded launch,
question and close outcomes all have exit code 0. [Live evidence](../../test/fixtures/codex-app-server/0.158.0/ManagedRoot-0.158.0-2026-10-01.json).
`lead --resume --task <id>` continues an active managed Codex root with its recorded native
thread and private home. It refuses a live holder, app-server or launcher, a closed task,
an attached Desktop owner, and any identity or workspace mismatch. With no new `--brief`,
the next turn continues the prior assignment from history. The original assignment is also
retained immutably in the private session record and the native injected history. Resume
continues that history; legacy records without an injected assignment check user-message
history and replay an undelivered assignment, retaining any new continuation.
A supplied brief is a continuation,
not a new task. The task creation time, mailbox owner and native thread identity stay the same.

For a [root thread handoff](../../skills/orchestrate/SKILL.md#root-thread-handoff), checkpoint first and agree a continuation route and responsibility for the original participants before exiting. Without a route, stop dispatching and stay at the checkpoint. An ordinary root mailbox can pass to an explicitly approved successor after the old owner has ended. This does not transfer a managed Codex launch. A fresh managed `lead` needs a new task; its new thread does not inherit participants, mail or Stop evidence from the previous task.

A root bound before a failed first model turn retains its record and private rollout for
recovery. `stop` and `done` retire the home, so they do not leave a resumable root. An interrupted
holder that has exited with its app-server leaves history available; verify both processes
are dead before resuming. Renew expired owner credentials with the normal owner sign-in;
resume copies a fresh access snapshot and never rotates a refresh token.

On Codex 0.159.2, the resumed model remembered an initial marker after the original brief was
removed; `thread/resume`, the same thread id, unchanged task creation and owner, and four
successful MCP reads are recorded in the [native resume evidence](../../test/fixtures/codex-app-server/0.159.2/ManagedRootResume-0.159.2-2026-10-01.json).
Before a native root's first model input, the rollout already held its matching session
header and exact original user assignment. After `SIGKILL` of both owned processes,
`lead --resume` restored the same id and the model recovered that scope; task creation
and owner stayed unchanged. [Cold-root evidence](../../test/fixtures/codex-app-server/0.159.2/ManagedRootEmptyRecovery-0.159.2-2026-10-01.json).
The same public assignment injection materialized an empty native thread on
[0.158.0](../../test/fixtures/codex-app-server/0.158.0/ManagedRootAssignment-0.158.0-2026-10-01.json).

Long-lived holders refuse changed owner access before the next model input and require
a fresh lift. Expired owner access requires normal owner sign-in and a fresh lift too.
A retained managed root whose holder and app-server have both exited can use `lead --resume`;
it starts a new app-server from fresh access-only credentials and refuses a live process.
Participants never rotate the owner's refresh token. The source, guards and evidence are in
[participant authentication](05-drivers.md#codex-participant-authentication).

## Spawn

Required: `--repo`, `--brief`. `--brief` is a file (`lib/spawn.js`). The file itself is the orchestrator's and temporary: after a successful lift the bus keeps its own copy in the task files folder as `brief-<worker>.md`, next to the review diffs, and names the path in the lift output. Every lift stores the brief it was given: a repeat at the same address takes the next number (`brief-<worker>-2.md`) and never overwrites the previous one. A refused spawn keeps nothing, and `--dry-run` does not predict the path: it writes nothing, and which number a name takes is the race's to decide at the write.

`--repo` names a repository inside the install root ([02-host § Standalone host](02-host.md#standalone-host)). The path is canonicalized first. A path that is then outside that root is refused with its location before spawn checks the clone. A directory whose name starts with `..` stays inside, and review names that clone. A symlink spelling of the install root is that root: spawn and review use the canonical path of the clone, and review of the main checkout is not treated as a worktree. Review refuses a clone outside the install root as outside the workspace.

New managed worker and approver worktrees are created under `<clone>/.promptobus-worktrees` (`WORKTREE_DIR_REL` in `lib/worktree.ts`). Before adding exclude rules or running `git worktree add`, `spawn` and `approver` verify through the Host (`verifyWorktreeCloneRoot`) that the target is an actual Git clone root in an allowed workspace zone and never the workspace root itself. New trees register their own `service-worktrees-promptobus` rule (`**/.promptobus-worktrees/`) in shared Git `info/exclude` while preserving existing `.claude/worktrees` and user rules. Existing participants recorded under either `.claude/worktrees` or `.promptobus-worktrees` continue to resume, `done`, and `sweep` by their recorded absolute `metadata.worktree` after verifying Git registration and `promptobus-owner.json` generation continuity without migrating existing trees. A name alone never selects a checkout. Without an absolute path, a named tree blocks closure, participant cleanup and journal removal for that task. Resume refuses an existing tree unless its branch, task generation, participant generation and Git marker agree. A missing directory with no recorded generation cannot authorize reuse of a surviving branch. First creation and a retry with only a matching `nativeUnlaunched` reservation require a new branch. Git creates it with `worktree add -b` so a concurrent branch creation blocks the lift. Cleanup leaves every Git worktree lock in place until its owner unlocks the tree, even without `--reason`.

Each registration check asks Git for the linked checkout root, its administrative directory and the common Git directory in one `rev-parse` call. The reply must contain exactly three absolute paths on separate lines. Spaces are significant. A failed command or an ambiguous reply cannot establish ownership. The repository check, registration backlink, worktree list, branch and generation marker remain separate checks.

`spawn --worker <slug>` lifts the pipeline's owner step at `<owner name>:<slug>`. The step's `edits-tree` kind gives it the worker worktree, rights and catalog role; a routed lift records the declared step name beside that catalog role. With no declaration, the owner remains `worker:<slug>`. The flag name stays `--worker` under either declaration.

The participant prefix scan skips records whose `addressOf` result is `null`, including missing, empty or non-string address fields. These records remain unchanged; addressed participants still reserve their sidecar names, and task ownership checks still apply with or without `--task`.

`spawn --teamlead --brief <file> --task <root> [--slug <s>]` is the child-task path. The caller must own an active root task. The slug names `teamlead:<slug>` in that root; the brief's first heading supplies it when `--slug` is absent. The child task's `parent` names the root, and its `orchestrator` owner and the root teamlead are bound to the full id of one harness session. The session runs at the install root, where `promptobus.json` lives, with the brief in its prompt. Its MCP entry defaults to the child task as `orchestrator` and names the root in `PROMPTOBUS_ROOT_TASK`; an upward `status` names `task:<root>` explicitly and is stored in the root orchestrator's mailbox from `teamlead:<slug>`. The teamlead has one mailbox: the slot of its child task's `orchestrator` and the slot of `teamlead:<slug>` in the root, read, counted and knocked as one ([04-protocol § Addresses](04-protocol.md#addresses), [ADR-028](../adr/adr-028-participant-mailbox.md)). Root mail and sibling mail to `teamlead:<slug>` land in the root slot and stay in the root journal; a header of such mail names the root task. A send from the child to `root:<root slug>`, a record present in the first child journal before the driver admits tool calls, is stored in the root orchestrator's mailbox from `teamlead:<slug>`. The prompt names both. Mail an earlier version left at either slot is read in place, under its own id. A read whose root slot does not read, such as an unwritable history directory, names it in the reply and on stderr, returns the child slot, and leaves the root slot for the next read. The two slots are one mailbox only while the root record and the child `orchestrator` are bound to one session: after a `claim` on the child the root slot is the root record's own again and is not read by the claimant. The prompt requires the first `status` to list the rule files the teamlead read, directs small coordination to sibling teamleads, and raises changed logic, changed requirements and unanswered brief or rules questions to the root without waiting for a request. Between sibling teamleads of the same root, only `question`, `answer`, `status` and `artifact` pass; the bus refuses `task`, `result` and `review`.

If a stopped Codex teamlead leaves its child task active, the root owner can claim the child mailbox with `promptobus_mailbox { claim: true, task: <child> }`, then run `done --task <child>` and `done --task <root>`. The closed child and the teamlead's matching retained Stop proof permit root close after the claim. Both participant entries must still match the receipt's session reference, thread and launch, and retain the same Stop proof with the root alias on the teamlead. A live registry record, live owned process or missing receipt still refuses close. A failed link check names the teamlead and child task. Claiming a live mailbox does not prove Stop.

The [orchestrate skill](../../skills/orchestrate/SKILL.md#choosing-a-flat-task-or-a-tree) selects a flat task for up to 5 pieces, up to 3 concurrent workers, one repository group with one acceptance recipe and up to 8 hours. From 8 pieces, 4 concurrent workers, two groups with different acceptance recipes, or a contract between groups that needs an owner above both, the root orchestrator (TGM) raises a two-level tree. The task owner chooses the shape for 6 or 7 pieces, and for a run over 8 hours without another tree trigger. These thresholds come from the owner's measurement of 33 task journals on 2026-09-26; they are instructions, not a CLI validation rule.

The same skill words every message to the person once, in [Messages to the person](../../skills/orchestrate/SKILL.md#messages-to-the-person). A question, a status report and the reporter's answer stand alone. The split, the shape choice, the strategy envelope and the reporter link to that section:

<!-- quote:../../skills/orchestrate/SKILL.md -->
```markdown
A message to the person — your question, your status report, or the reporter's answer — is read with the queue, the run and your context closed. A question is answered from its own text: it says what is asked, why, and what each answer changes, so the person decides rather than presses the recommended option. Use no term or abbreviation you introduced yourself (a worker slug, "piece", a review code). A participant address (`worker:<slug>`, and the same shape for a reviewer or an approver) and a review code never reach the person without a plain description of the work. A definition new to the person is used only after they confirm it. Name a task by its number and its title, never by the number alone: the title goes with the first mention in a message, in every heading and in every table row; later mentions in the same paragraph may use the number alone. Each list item counts as a paragraph.
```
<!-- /quote -->

A teamlead's group runs in its child task. The TGM holds contracts between groups and receives changes of logic, changes of requirements and questions the brief and rules do not answer. An optional reporter lifted on the root by `promptobus report --task <root>` reads the whole tree's journals, `promptobus_digest` and `promptobus_status` for the person; it names the message behind an answer and does not call a result accepted. When those records cannot answer, its reporter-only MCP `promptobus_ask` asks the root orchestrator as `user` and reads the later answer. The terminal `promptobus ask` refuses a reporter session. See [Report](#report) and [ADR-022](../adr/adr-022-user-addressee-and-orchestrator-debt.md).

Claude Code, Codex and opencode lift teamleads at the shared install root. Help lists registered drivers with the required operations. The planner also checks the Host’s selection. An explicit `--harness cursor` or a Cursor-only catalog model is refused before any session starts with the ADR-024 project-layer reason: Cursor reads its project layer from the selected working directory, and a teamlead seated at the install root would mutate the shared tree (`lib/spawn.js`, `planTeamlead`). The refusal stands until that layer can be seated without writing the shared install root. An opencode teamlead carries its config by environment (`OPENCODE_CONFIG`), so the project layer never lands in the shared tree. An explicit `--harness codex` or a Codex-only catalog model selects the Codex driver. A strategy considers eligible tuples for the role. Cursor cannot be selected. A relift keeps its original harness. `--dry-run` prints the root, child, address, cwd, MCP entries, command and prompt without creating either a task or a session. For Codex it also names the install-root `features.hooks=false` thread override and sandbox choice. `--permission-mode full-access` is available to a Codex teamlead and requests `danger-full-access`; the 2026-09-27 lift proof did not retain the applied sandbox, while a later direct teamlead thread returned `dangerFullAccess` from `thread/start` ([05-drivers](05-drivers.md#codex--codex-harness-driver--the-third-production-bus-driver)). A pending relift intent remains untouched during planning, dry-run and unsupported-harness refusals; replay happens only on execution. A live teamlead address refuses a second lift; after its session dies the same address relifts into the same child task and rebinds both records. Its session name includes the full root task id and slug even when another brief has the same heading. For Claude Code, the short id printed by `claude --bg` must match the live `claude agents --json` row used for the full owner id; an unidentifiable launch is refused. Claude Code takes the MCP config, settings and plugin directory per session; Codex keeps its MCP entries and copied skills in an isolated `CODEX_HOME`. An opencode lift carries its MCP set, model default and permission map in `OPENCODE_CONFIG` and its skills in `OPENCODE_CONFIG_DIR`, with one `serve` holder per participant. Neither launch writes project files at the install root.

The Codex teamlead's `full-access` profile completed real Claude Code, Cursor and Codex worker lifts and real reviews on all three harnesses on 2026-09-27. All three participant lifts refused under `workspace-write`: Claude Code could not create its job directory, Cursor could not write its session file, and Codex could not listen on its session socket. Reviews were not attempted in that profile. A later Codex reviewer, lifted by the Codex teamlead after its prompt named read-only shell access, returned a result. The install-root snapshot and git status stayed unchanged and no foreign hook marker appeared. These runs establish `full-access` as the narrowest completing profile measured. The 2026-09-27 lifts did not capture the applied teamlead sandbox; later direct teamlead threads returned `dangerFullAccess` from `thread/start`.

A same-slug Codex teamlead relift requires the previous retained terminal proof.
It reserves the actual new launch ID on both seats while retaining the old proof,
then replaces the generation-specific fields when the new thread binds. An unknown
invoked outcome blocks close and another relift. Recovery replays only the reserved
generation and preserves a completed new Stop; see [Codex holder shutdown](05-drivers.md#codex-holder-shutdown).

For Claude Code, child creation needs the full session id from `claude agents --json`; a short id from the launch output does not bind the child owner, so that lift is refused. Codex binds the app-server thread id and its holder waits for that binding before the first model turn. The child link is written as soon as the session id is observed. The kept brief is `brief-teamlead-<slug>.md` in the child task's files directory. Initial creation places the complete root teamlead and child owner in the pending parent link, so recovery of that link restores both addresses with their session references. A relift writes a separate rebind intent in the root task store before changing either journal. It replaces the child owner's session reference and launch id along with its full owner id; if the brief heading changes, status and the child warden inspect the new live session. Replay holds the root task lock from reading that intent through updating the child and root journals and deleting that same intent. A stale retry leaves a newer intent alone. If interrupted, repeating the same `spawn --teamlead` replays the bindings before checking liveness; a still-live launched session then causes the normal already-running refusal instead of starting another session.

For a [planned whole-run pause](../../skills/orchestrate/SKILL.md#planned-whole-run-pause), the owner coordinates checkpoints, the reset timer and continuation. Pause and continue use `status` mail both ways with acknowledgments matched by message ID. Status-only mail does not wake an orchestrator; arrange explicit mailbox checks. Observe the reporter's status without requesting mail from it. There is no pause or timer flag. A live teamlead continues in its existing session; for a verified dead teamlead the root owner passes a continuation file as `--brief` with `--teamlead`, `--task <root>` and the existing `--slug`. That file names the original kept brief, the state file in the child task's `files/` and the teamlead's unread mail. It does not restore the old conversation or bypass the existing active-task, ownership, liveness or native terminal-proof checks. Top-level `promptobus --help` lists this syntax; `spawn --help` is not a help route.

An unreadable Claude registry is not evidence that the predecessor is dead. Public relift under that condition and real Claude reconnect are unverified; the [synthetic reconnect checks](02-host.md#session-identity) do not establish either. [Generation health](#status-done-sweep-dismiss-history) describes the accepted generation, not native Stop proof.

New launches use the tools enabled by the Host that support the role. `--harness` restricts the choice to one of them. A strategy must respect this restriction.

Without a routing decision or an explicit choice, a new launch requires exactly one eligible harness.

With several candidates the CLI can prompt on a terminal. Noninteractive calls and `--dry-run` list the candidates and refuse before journal recovery. A refused choice or route never triggers another selection. A recorded session retains its own harness. A new launch at that address checks admission again.

The worker preamble receives the actual absolute worktree path through `host.workerPreamble`, and the package lists the session's allowed roots: the worktree cwd first, then the added rule directories. This reaches workers on every harness, including a host whose own preamble omits the path. The list describes the session roots; repository edits belong in the worktree. The same path is used for the launch cwd and the participant record, so a worker need not rebuild it from the repository name or branch.

**Participants are lifted on macOS and Linux; Windows is outside the participant contract** (owner decision, 2026-09-16). The Cursor participant is a live pane of a tmux server, which Windows has no native form of, and the Codex holder — the app-server process, its registry, wake socket and signals — is measured on macOS only. Neither driver probes, adapts or promises Windows — a lift there is unmeasured rather than refused by name — and the two cards that carried the Windows line were closed with this boundary rather than returned. The host CLI itself stays cross-platform ([02-host](02-host.md) § command resolution).

**A participant must not be able to READ its parent's session, not merely have the mechanism decline to use it.** The names are one shared list, `PARENT_SESSION_ENV` in `lib/session-env.js`, because they belong to no single driver: `CLAUDE_CODE_SESSION_ID`, `CLAUDE_CODE_MESSAGING_SOCKET`, `CLAUDE_CODE_MESSAGING_TOKEN`, `CLAUDE_PID`, `CLAUDE_EFFORT`, `CODEX_HOME`, `CODEX_THREAD_ID`, `BB_THREAD_ID`, `BB_ENVIRONMENT_ID`, `BB_PROJECT_ID`, `BB_THREAD_STORAGE`, `CURSOR_CONVERSATION_ID`, `AGENT_CLI_SOCKET_PATH`, `AGENT_CLI_LOG_PATH`, `CURSOR_AGENT_SOCKET`, `PROMPTOBUS_CURSOR_SESSION`, `PROMPTOBUS_OPENCODE_SESSION`, `OPENCODE_SESSION_ID`, `OPENCODE_SERVER_PASSWORD`, `OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR`. Each driver's `SESSION_ENV_DROP` is that list, and `--dry-run` prints it. Measured 2026-09-12 before the change, on a synthetic parent environment through each driver's own `sessionEnv` — the function `lib/spawn.js` calls: eight of ten watched parent values survived into a Claude participant, nine into a Codex one, eight into a Cursor one, and `sessionIdentity()` returned the parent's id in all three. It read `CLAUDE_CODE_SESSION_ID` and nothing else at the time — before ADR-019 moved session identity into each driver — so a participant of any harness answered with the id of whoever lifted it; with the parent's copy gone it answered `null`. What it answers now is [02-host § Session identity](02-host.md#session-identity). The same-harness case was never protected by the list: a Claude participant's own `CLAUDE_CODE_SESSION_ID` and messaging socket are set by the harness over the inherited ones, measured on a live participant, so Claude → Claude was correct by that overwrite rather than by the mechanism. The messaging pair is why this is more than a wrong identifier: `registerWake` writes exactly those two into the contact point and the warden knocks with them, so a participant of another harness held its orchestrator's wake credentials. Whether a knock from a stranger holding that token is accepted was not measured and is not claimed. **`extra` merges on top of the drop, in every driver**: a caller that names one of these deliberately wins, an ancestor that merely has it never does. Two drivers used to merge first and delete after, which silently removed a value the caller had set — harmless while the list held one name, not harmless now. Dropping `CLAUDE_EFFORT` with the rest does not change what the session runs at: measured 2026-08-28 on `claude` 2.1.237 by the `effort` field of the transcript, three headless runs in a clean directory — `CLAUDE_EFFORT=max` with no flag gave xhigh, no variable and no flag gave xhigh, and `CLAUDE_EFFORT=max` with `--effort low` gave low. The variable leaks a stale value and decides nothing; the flag decides.

The shared list also drops `OPENCODE_CONFIG_CONTENT`. A managed OpenCode lift creates its own late MCP layer instead of inheriting its parent's.

Declaring a harness is a hand edit of the tool manifest — under the standalone host, the `tools` array in `promptobus.json` — and the refusal for an undeclared one names that file and that field. There is no `tools` subcommand; the only command the refusal prints is the host's own sync (`promptobus install` standalone), which lays out the adapters after the edit. A consumer whose CLI does have a declaration command says so through its own host.

`--strategy` routes the lift instead: the resolver picks the harness, the model and the effort, and `--harness`, `--model` and `--effort` become constraints on that choice rather than values ([Model routing](#model-routing)). Routing joins the same gate order — everything before any disk write — so a strategy with no candidate leaves no task, no worktree and no participant behind. It routes a LIFT: a repeat spawn at an address already in the journal keeps the harness that address was lifted with, and says the flag was ignored. A `--model` the merged catalog does not rate is not routed: the lift takes the id as typed ([An explicit model the catalog does not rate](#an-explicit-model-the-catalog-does-not-rate)).

`--new-task` and `--task` conflict. Without `--task`, spawn joins the only active task, or opens a new one when several actives exist and this session has no binding. A task owned by another session refuses a silent join.

An owner slug cannot start with the name of an active declared gate followed by `-`, because the two addresses would name the same files in `workers/`. A name from a gate that is no longer declared is allowed only when no participant already in the task owns those files. The refusal names that participant before any launch file is written; an unoccupied name remains available.

`--title` names the worker slice. `--task-title` names the task on create. `--dry-run` prints the plan. A real lift prints the `worker rules:` block too, listing the rule files handed to the participant; the dry-run and real-lift lists are the same. For Codex, its command line is descriptive: `codex app-server --stdio` receives the prompt through a `turn/start` request, so the prompt is not a positional `<prompt>` argument; other drivers print their runnable argv with the placeholder.

The worker gets an isolated git worktree. The main tree is not edited. Read the branch from `promptobus status` or `promptobus_task`, not from the worktree name.

Top-level `promptobus --help` lists `read-only` and `workspace-write` for an ordinary Codex worker. `full-access` belongs to the managed lead profile, not to `spawn --repo`. The worker flag is rejected in preflight, before worktree creation or native launch; this is not a provider failure.

Claude Code requires workspace trust for `claude --bg`. On Claude Code 2.1.311,
a linked worker worktree inherited trust from the original checkout after the
checkout was approved once in Claude Code. If a new repository returns
`Workspace not trusted`, review and trust the original checkout in Claude Code
before retrying the lift. Promptobus leaves the harness's trust records to
Claude Code.

**A repeat spawn restarts a dead participant, and refuses at an address whose session is alive**: it would send a second session into the running one's worktree and branch. The refusal names the second-slice route (`--worker <name>`) and the restart route: `promptobus stop <address> --task <id>`, both filled in, for any harness whose driver declares `stop` — all four do — and the driver's stop phrase only for one that does not. That stop takes this one participant through its driver and leaves the task open ([Status, done, sweep](#status-done-sweep-dismiss-history-prune)). The route used to be the driver's phrase: Codex's named `done`, which closes the whole task and every managed session in it, and Claude's and Cursor's named a harness command with a literal `<id>` — by hand, Cursor's leaves the turn's tool processes and the session record behind.

A lift that cannot confirm a session persists `metadata.session: null`; this says that the session reference was not recorded at write time, not that the journal proves whether a session existed briefly. `promptobus status` reports that diagnostic alongside the session-state line based on `metadata.name` and the supplied session snapshot. A legacy participant record with neither `session` nor `sessionId` gets the corresponding incomplete diagnostic alongside its session-state line.

**A Cursor lift refuses when a persist-session mark does not take.** After the session appears, the lift sets `@promptobus_task` and then `@promptobus_address` and reads each `tmux set-option` exit code, then reads the option back. One retry, then spawn exits 1. The line names the option — `@promptobus_task did not take on persist session <name>` — inside `persist session did not lift (…)`, and the persist session is stopped, so an unmarked session is not left on the shared server where it cannot be told from a foreign one. A list of sessions that lacks the mark after a lift that already returned is a different failure: the lift does not return until the read-back matches ([05-drivers](05-drivers.md#cursor-the-persist-session)).

For Codex, the participant's working directory is an explicit `runtimeWorkspaceRoots` entry rather than an implicit consequence of `cwd`. A worker and an approver therefore receive their working directory plus `addDirs`; a reviewer runs in its private review directory and receives the reviewed tree plus `addDirs`. The same list bounds write approvals. This does not make unix-socket bind available when the outer harness sandbox forbids that operation: adding another writable temp root changes a path permission, not the network capability.

**The price of `--permission-mode bypassPermissions` on Claude Code, and what the lift now pays it with.** A session lifted that way does not deliver a peer message whose sender did not attest its permission mode — it holds the message as a dialog and says so in those words. The warden's postcard is such a message, so the one notification a participant must never miss was the one it never saw; the session's record went to `waitingFor: "permission prompt"` while its own turn ran on, so `promptobus status` and the tail of `promptobus_mailbox` called a person to a session that was working, and a participant that had already ended its turn never woke at all. Measured 2026-09-11 on claude 2.1.263, one background session per mode with the postcard knocked into its messaging socket: `bypassPermissions` held it (`status: waiting`, `state: done`, `waitingFor: "permission prompt"`, the log naming the fix); `dontAsk`, `acceptEdits` and `auto` each took it — `dontAsk` is not a prompt-bypassing mode in the sense the dialog means, however its name reads.

So the participant settings file the Claude driver writes carries `"crossSessionInbound": "accept"` — the key the harness's own dialog names — and only under a mode measured to bypass prompts. The same lift with the key was measured delivering the postcard with no dialog at all. The key is not added under the other modes: there the dialog is a real review step and a person is in reach to answer it, and opening every session to unattested peers is a change no measurement asked for. `spawn` does not refuse `bypassPermissions`: the mode is the orchestrator's decision about its own run, and the bus's job was to stop losing its own notifications to it.

**The other four keys of that file, and what each is for.** `"disableRemoteControl": true` is written for every role: a background session registers an account Remote Control session on claude.ai by default, and a stopped participant can stay listed there as offline for good; a participant is driven over the bus and has no need for the entry ([05-drivers](05-drivers.md#a-stop-returns-after-the-record-is-gone-not-after-the-command-returns)). `enableAllProjectMcpServers` is there because without it a background session in a repository that has an `.mcp.json` stalls on the interactive server-choice dialog, and there is nobody at the keyboard to answer it — the same class of loss as the held postcard, arriving one step earlier. `viewMode: "focus"` is for the person who looks in: a summary rather than a sheet of tool calls. `permissions.deny` is written FIRST and only where tools are actually denied; key order in the file is not behaviour, so this is a convention rather than a requirement, and the reason to state it is that there is no reason to reshuffle it without cause. The approver is in a linked worktree, so Claude Code keeps its normal background worktree isolation ([05-drivers](05-drivers.md#approver-worktree-project-layer-and-publication)).

**A held message and a permission prompt arrive through one field, and the stall predicate separates them by the bus's own marks.** A prompt is what *suspends* a turn: a session standing at one has not reached its Stop hook and has said nothing since. A participant that held the postcard never saw it, carried on with the turn it was in, ended that turn and reported — so after its last activation the bus has both its end-of-turn mark and a message from it, and only then is the stall dropped and no person called. Neither mark lifts it alone: an end-of-turn mark alone would silence a dialog that ended a turn in silence, and a message alone would silence a prompt hit later in a turn that had already spoken. The end-of-turn mark is the loop guard's, written on every turn end, and it is the one fact about the turn that does not come from the record the held message falsifies. A participant with no such mark keeps its stall — it has never yielded a turn, and reading that absence as "carried on" would silence the first prompt of a run; so does one whose turn ended *before* the activation, which is the genuinely deaf case — a worker that sent a `question` and will not wake from the answer, and that is something a person has to fix. What stays open is a turn begun without an activation; the bus does not start one, and a person who does is at the session already. The route printed for a dialog names every possibility and the key that ends the second, because a participant lifted by an older mechanism gets no such settings file.

**There is a third reading of that field, and the route no longer claims which one it is.** Observed 2026-09-12 on a live worker of a run: `promptobus status` printed `session "Worker: …" STALLED: permission prompt — only a person can answer: claude attach 352b5f94`, the orchestrator read it, told the owner a person was wanted and named the command, and no dialogue existed. The session was working the whole time — eight commits, `npm test`, `npm run audit` and the gates all went through it — and four of its `Bash` calls had been refused by the harness's own auto-mode classifier, each returning at once with `Permission for this action was denied by the Claude Code auto mode classifier`. The two states need opposite things: a standing prompt is cleared by a person attaching, a refusal that has already returned cannot be — there is nothing to attach to, and what is wanted is a permission rule decided outside the session. The route therefore names all three readings — a prompt of the session's own work, a held peer message, a refusal that has already returned — and asserts none of them.

**What is measured here and what is not.** Measured: `sessionStall` reaches `kind: 'permission'` only through a non-empty `waitingFor` (`lib/driver-claude.ts`), the printed reason is that field's own value, and the field carries a short label from a fixed observed set — `permission prompt`, `sandbox request`, `input needed` — that names no cause. So the record carried `waitingFor: "permission prompt"` at that moment and carries no such field now, which makes the mark transient. **Not measured: what set it.** A held peer message is ruled out for that session — its participant settings file has no `crossSessionInbound` key, which the lift writes only under a prompt-bypassing mode, and `auto` takes a postcard without one — but that the classifier's refusal is what set the mark remains an inference. It is not closed by a stand either: the refusal is not reproducible on demand, and the same command shape refused an hour earlier went through later, so no probe can pair a refusal with a registry read.

**Before launch files are written, the lift asks Git what it is about to overwrite.** The rule is the hazard, not one harness: launch files land in a directory the driver claims inside the participant's working directory, and a directory copied whole WIPES its destination first. So each driver names the directories its launch files claim — `options.launchDirs`, `.cursor` for Cursor and `.codex` for Codex — and the caller runs `git ls-files` in every working directory those files point into, naming the tracked paths in a warning. **What is asked about is the paths the lift will write, not the claimed directory whole.** A project may lawfully keep its own `.codex/config.toml` or `.cursor/rules` there — a worker's trust record exists so that it READS exactly those — and no lift touches them; asking about the directory would have named them on every lift and called them about to be overwritten, which is false twice over. The claimed directory is what says where a launch file's path stops being the working directory and starts being the relative path Git is asked about; a copy destination is one of those paths, so the wipe is noticed on it alone, without a sibling file being written beside it, and a directory handed to `git ls-files` lists everything tracked under it, which is exactly the subtree the copy replaces. A driver whose launch files land outside the repository claims none and is asked nothing; Claude Code's mcp-config and settings file go to the task store, so it is that driver. That Git read uses the shared wait and output ceilings, disables path escaping for non-ASCII names, and goes through the process boundary so the execution trace records it.

**A Codex participant lifts in a `CODEX_HOME` of its own** ([ADR-008](../adr/adr-008-codex-reviewer-working-directory.md)). The driver builds one directory per participant under `$TMPDIR/promptobus-codex-homes` at mode 0700, named by task and address plus `_` and the sha1 of the resolved `harnessStateHome('codex', env)` (`PROMPTOBUS_CODEX_HOME`, or the bound host), deterministic so `--dry-run` prints the path a real lift will use. A sweep removes only names that carry the suffix of the registry it is reading; a home of another registry, and a home an older version left with no suffix, stay where they are ([05-drivers](05-drivers.md#sweepparticipanthomes--remove-every-home-of-this-registry-that-no-session-record-names)).

At lift, `config.toml` at mode 0600 contains the mechanism's `[mcp_servers]` entries, `[features] apps = false` and, for worker, reviewer and approver, the trusted realpath of their own working directory. The lift writes an `auth.json` snapshot at mode 0600 when present, with the subscription refresh token removed; a missing copy is reported and an environment API key can still authenticate. A linked worktree with a planned guard hook also receives `hooks.json` in this home, while an ordinary working directory keeps the hook in its own `.codex/`. A Codex teamlead's lift instead copies `skills/` into the home and disables hooks there; admission itself depends on the registered driver’s role and managed HTTP operations independently of this layout ([Spawn](#spawn)). App-server may later write its session rollout here. The conditional hook copy and role boundaries are in [05-drivers](05-drivers.md#codex-the-phrases-a-participant-is-addressed-by).

The owner's Codex home is read for its latest access snapshot before model turns, and the PARTICIPANT path never writes to it: no `[projects]` record and no session rollout land there. One part of the mechanism does still start `codex app-server --stdio` in the owner's home — the availability probe, before any participant exists, to read the account's limit — and `initialize` loads that home's configuration, so the marketplace snapshot refresh is NOT something the isolation stops. That is why the integrity check below is per section and not a file hash. `stop` removes the home with the session record, a failed lift removes it too, and the removal only ever touches a direct child of the homes root, so a record naming the owner's home cannot take it with it. A home with no `auth.json` to copy is not a refusal — an account driven by an API key in the environment lifts without one — but the lift says so.

That trust record is what opens the project's own `.codex/config.toml` and `.codex/agents` to the participant, and it is written to the home rather than to the project: codex-cli 0.146.0 has no command for it, and neither does 0.156.1 (`codex --help`, 2026-09-25). The key must be the RESOLVED path. Measured on one stand, three runs: with `[projects."<realpath>"]` the project's own MCP server came up in the thread; with the unresolved `/var/…` spelling of the same directory it did not, and app-server wrote `Project-local config, hooks, and exec policies are disabled … until the project is trusted`. What is trusted is the participant's OWN working directory — a worker's worktree, a reviewer's own directory, or an approver's worktree. The tree under review never is: it reaches a reviewer as a read among the thread's `runtimeWorkspaceRoots` and no further, because a repository must not hand MCP servers to the session judging it ([ADR-008](../adr/adr-008-codex-reviewer-working-directory.md)).

**Workspace skills reach a Codex participant as files.** The driver copies `<workspace root>/.codex/skills` into the working directory's `.codex/skills`, the way the Cursor driver copies `.cursor/skills`, and writes a self-ignoring `.gitignore` beside it so the copy stays out of a worktree's diff and goes away with the worktree at `done`. Codex reads a project's `.codex/skills` whether or not the project is trusted, so the copy alone is enough. Worker, reviewer and approver roles get it on Codex. The roots under `~/.agents/skills` follow `HOME`, not `CODEX_HOME`. Before `thread/start`, the holder reads `skills/list` and suppresses only user-scoped copies colliding with loaded canonical names through exact-path `skills.config` session overrides. Unrelated personal skills remain visible; the owner's files and settings stay unchanged.

The canonical directory may be an alias: the holder also recognizes the physical path returned by Codex. See the [isolated measurement](../../test/fixtures/codex-app-server/0.170.0/participant-config.md) for what the pre-start skill list and the thread-scoped MCP inventory establish.

**A repository that generates its process skills** rather than committing them declares the command in its own `promptobus.json`, in the optional `generate` field, as an argv array and never a shell line:

```json
{ "generate": ["npx", "--yes", "github:owner/tool", "init"] }
```

This is the repository's file, and it is read by path — the host is not asked, because a generator belongs to the repository being spawned into and a host describes a workspace. `--dry-run` reads the declaration from the clone, because the worktree does not exist yet; the run reads it from the **worktree**, which is what the participant will see, so the two can disagree and the worktree decides. The same file lists, in `trustedHooks`, the project hook commands a Codex or Cursor lift keeps beside its guard, and that field is read where the hooks file it judges is: the main checkout's working file for Codex, the worktree's index for Cursor ([hooks and trust](../guides/hooks-and-trust.md#a-projects-own-hook-records)).

Where it runs in the order matters three times over. It runs after the participant record is in the task journal, so an interrupted generator — `npx` over the network can block for minutes — cannot leave a worktree directory that the next spawn refuses to reuse. It runs **after the dependency install**, so a generator may run a tool the repository pins in its own lock, `npx --no-install <tool>` or `npm run …`: before `npm ci` that tool is missing from the worktree, and `npx` resolves a copy installed in an enclosing directory, such as the clone root, instead. Both steps run before the launch files, so the driver cannot overwrite what they wrote; launch files are written exactly once after both steps. The approver lift keeps the same order. A refused install does not skip the generator, and the same upward resolution can then hand it the enclosing copy and a success; so can a repository without a lock, where nothing is installed. When the install refused, or the worktree has no `node_modules` when the generator starts, the preamble says which of the two it observed, and a refused install also turns the operator's success line into a warning. A generator that fails after a refused install tells the participant to get `npm ci` working first. The note depends on the worktree, not on the generator: one that uses no dependencies, such as `npx --yes <remote tool>`, still gets it when the worktree has no `node_modules`. The lock is looked for before the generator runs: `generate` is not a manifest producer, and a `package.json` or `package-lock.json` it writes gets no install.

Skills in git stay the default and cost this step nothing. A repeat spawn into a surviving worktree does not run the generator or check dependencies again, and the preamble says to look before relying on either. If `npm ci` succeeds, the preamble says it already ran and need not be repeated; if it refuses, it names the reason and command to run by hand and asks the worker to say so in its first status; without a lock, it says there is nothing to install. A refusal does not refuse the lift — the operator gets a warning with the exit code and a log beside the worktree (`<worktree>.generate.log`); the generator and dependency install share one logged run classifier, including the same `was not found in PATH (<argv[0]>)` ENOENT wording. A `generate` that is present but is not an argv array of strings is reported as a broken declaration rather than as no declaration at all. What the generator leaves is checked once it succeeds: files git can see make the worker's branch dirty from its first second and stop `done` from ever sweeping the directory, so the repository must ignore what it generates and the lift says so out loud when it does not. Git status is read file by file, with untracked directories expanded, and only paths that appear while the generator runs count as its own; an unignored `node_modules` the install left is reported by the install's warning, not the generator's. A tracked file the generator changed is reported apart: `.gitignore` cannot cure it, so the operator and the preamble say not to commit the change and to restore the file. When git does not answer, what the generator left is reported as not checked rather than as clean.

**What the worker preamble asks for at the end of the run.** The hand-off form — the four lines **Done**, **Gate**, **Open**, **Decide** — is built here (`buildPrompt` in `lib/spawn.js`) and again in the reviewer's preamble (`lib/review.js`), from the constants in `lib/handoff.js` so the two copies cannot drift on a number. Beside those four lines the worker is asked for two machine records, each sent as its own `artifact` message before the result: the gate record (`gates-<worker slug>.json`) for what was run — which an approver carries too — and the handover record (`handover-<worker slug>.json`), the worker's alone, for the five pre-handover checks that make the run mean anything — the difference of verdict NAMES against the base commit, the mutation probe, `git status --porcelain` at both ends of it, every red called environmental with its run on base, and every gate that was not run with its reason. All five are required and a check left out is not a check passed; the only way past one is its `notRun` branch with a reason. A card's own verification run is not a sixth check. It is an entry of the gate record with `kind` `verification`; an entry with no `kind` is a `gate`. The line "gates N, green M" counts by command, and only the entries whose `tree` and `dirty` match the tree the line is about — a worker's clean HEAD, an approver's merged tree. Entries on other trees are history and are not counted. N is the number of distinct `command` values among those gate entries — an entry with no `kind`, or `kind` `gate`. Different spellings of one command are different commands; keep one spelling. M is how many of those have a latest entry that exits 0. An entry whose `counts` carry `gates` and `green` is the aggregate itself, not a gate, and is not counted in N. When the record has no per-command gate entries, the runner entry's own `gates` and `green` are the line. When per-command entries exist, they are counted by command and must agree with the runner entry when the record has one. An entry with `kind` `verification` is a card's own run and is left out of both. After the aggregate, the Gate line names each verification run with its exit code, or says "verification K, green L". The field, the default, and why it can first be sent in the next release are in [the gate record](04-protocol.md#the-gate-record). The package delivers the requirement, publishes the shape, and checks a record against its schema at `send` — an invalid one is refused with its faults named, so it does not reach the reviewer looking like evidence. What the package does not do is RUN the checks or judge them: that is the participant's and the reviewer's. The shapes and the reasoning are in [04-protocol](04-protocol.md): [the gate record](04-protocol.md#the-gate-record) and [the handover record](04-protocol.md#the-handover-record). Beside the two records the preamble states the attachment contract — every file the worker attaches before `review` runs is listed in its reviewer's subject — in the words that subject uses, because both sides read them from one constant.

The participant preamble names the generator and dependency outcomes in every case, including "no generator declared" and "no lock". Because launch files now wait for dependency installation, Ctrl+C during `npm ci` can leave a recorded worktree without launch files; a repeat spawn rewrites those files but does not rerun or check dependencies. A participant that is never told cannot notice that its repository's rules or dependencies are missing.

The automatic install uses the worktree root lockfile. It does not discover separately locked packages. Follow the repository's setup instructions before running their checks. When the generator output ends with a recognized Node crash report, the warning and preamble show its terminal exception rather than an earlier error or the runtime version. Other failures keep their output tail. The adjacent generator log retains the captured stdout and stderr.

### The session id after a lift

Source: `lib/liftoff.ts` — `spawnedSessionId`, `sessionIdFull`.

The lift passes a UUID chosen before launch through `--session-id` and writes it on the participant record first. `claude --bg` 2.1.284 ignores that flag: on 2026-10-04 both measured launches printed `warning: --bg manages the session id; ignoring --session-id`, and the session ran under an id of its own. A lift that binds before launch therefore also points its bus entry at a session record, and the session's own MCP handshake replaces the chosen UUID with the id the session calls itself ([02-host § Session identity](02-host.md#session-identity)). After launch, the record from `claude agents --json` is the harness's direct answer; `parseSessionId` guesses an id out of free text and will guess differently on another claude build. Its third pattern is a deliberately narrow spare — the value must carry a digit, or "session started successfully" would declare `started` the identifier — and no match is `null`. Without a handshake binding, the chosen UUID remains the binding when neither post-launch source yields one.

**The post-launch persist keeps a handshake binding and checks it against the harness alone.** Under the task lock it reads the session record. A bound id is written as the record's `sessionId` rather than the chosen UUID; it is compared only with the id `claude agents --json` names (`sessionIdFull`), never with the UUID that stands in when the harness names none. A named id that disagrees refuses the lift, naming both ids, with the role's route to stop the session and lift it again; the handshake's id leaves the record with the rest of the prelaunch binding, as on any failed lift. A harness that names no id leaves the handshake binding standing and refuses nothing, and a lift bound to no session at all is still refused on the unbound path below.

A value parsed out of the output binds a participant only in the shape of a session id — a uuid, or a hex head of six or more characters. The spare pattern's token is not taken for one: `spawnedSessionId` answers `null` for it. A lift without a chosen UUID or a post-launch id is refused rather than leaving a record that can never send ([§ Send](#send)).

`spawnedSessionId` is not called `sessionIdOf` on purpose. That name is the participant-record accessor in [protocol.ts](../../src/protocol.ts), where it means the FULL identifier, and two different subjects under one name in one repository is how a reader is misled. Nor is it "short": the first branch returns the short `id` of the harness record, and the first `parseSessionId` pattern legally returns a full uuid out of the text. The subject is "the session id as the lift learned it".

`sessionIdFull` is the other one — the identifier the session calls itself (`CLAUDE_CODE_SESSION_ID`), kept in the participant record as `sessionId`, which core `sessionIdOf` reads from the other side. Nothing is guessed there: the "short id is a prefix of the full one" link was removed by one measurement and is not a contract, and the address-ownership gate is fail-closed on it. No record means `null`, and the gate falls back to the prefix.

## Review

When a reviewer session is dead, `review` starts a replacement with a pointer to the previous reviewer's last terminal result beside the new diff. The replacement checks those findings for closure first, then reviews the rest of the diff. The result is selected from that reviewer's messages in send order, before launch; no follow-up message is needed. Committed native finding checkpoints also reach the replacement in full with their verified artifact references, even before a terminal result. Without a prior result or checkpoint, the initial prompt is unchanged. Live or unknown sessions keep the existing re-review route.

**An OpenCode reviewer can request a session variant.** Pass `--harness opencode --model <provider/model> --effort xhigh`. The holder must advertise the model and variant. The driver confirms the selection before making the session reusable or sending the first prompt. A confirmed Stop or a fully cleaned-up variant refusal allows a new selection for the same reviewer address. An unresolved cleanup still refuses. A replacement with no selection flags keeps the recorded `xhigh` model and effort.

The orchestration guidance assigns this responsibility to the reviewer:

<!-- quote:../../skills/orchestrate/SKILL.md -->
```markdown
| Reviewer | `promptobus review` | Read every diff of a piece, send findings, confirm their closure on its next pass; a replacement reads the last terminal result beside the new diff and checks those findings for closure first | Fix the findings |
```
<!-- /quote -->

`step <name> <path> --task <id>` lifts the named gate in the installation's declared pipeline. The first gate has no predecessor precondition. Every later gate requires a `type=result` from the preceding gate's participant for the same subject, committed strictly after its current assignment boundary. A `writes-main-tree` gate also requires the owner's current result for that subject, whether or not it is the first gate. A refusal names the missing participant or result; the bus does not judge its body. The command prints the selected step. `--base`, routing flags and `--dry-run` have the review lift's meanings. `--brief <file>` is available to a `writes-main-tree` gate. An unknown name or the owner step is refused with the declared pipeline named.

`review <path>` selects the first `reads-diff` gate and `review <path> --approver` selects the first `writes-main-tree` gate. Both print the selected step. If a kind is absent, the alias refuses and names the declaration. A `reads-diff` step uses the reviewer's read-only working directory and snapshot path; a `writes-main-tree` step uses the approver's worktree from local main. The rights and working directories of other kinds are not generalized by this lift.

When the requested approver subject lacks its required current reviewer result, the refusal lists usable subjects in the same task with current results and shows `review <subject> --approver --task <id>` for each (or the named `step` command for a different acceptance gate). For example, a clone root does not inherit a reviewer result from a worker worktree. The suggested subject still has to pass all acceptance preconditions, including the owner's current result.

The owner-result precondition reads the declared owner address. With owner `builder` and gate `approver`, the gate waits for `builder:<slug>` to report a result for the subject after its causal `assignmentAfterId` boundary and any later canonical `task` or `review` assignment. Initial worker/reviewer/approver prompts reserve that boundary before launch without creating a mailbox message; reassignments retain their committed message ID. `reviewAssignedAt` and `started` remain wall-clock measurements, not freshness proofs. A retained participant without causal evidence requires a supported fresh assignment. The reviewer and approver select only the declared `edits-tree` owner whose recorded worktree matches the subject; another participant on that worktree cannot supply the owner slug or diff base.

The path is required. There is no cwd resolve. `--title` is required to open a new review task. `--task` sends a new diff to the existing reviewer. Without `--task`, directory pickup finds the single active task that records the target as the declared owner's worktree or as a reviewer's literal `metadata.repoAbs`; a repeat solo review can therefore start from the reviewer's own directory, while several claims still require `--task`. `--base` sets the diff base. `--dry-run` prints the plan. A new reviewer lift prints the `reviewer rules:` block too, listing the rule files handed to that participant; the dry-run and real-lift lists are the same. Layout and argument refusals are ordinary command outcomes: the CLI prints one `✖` line and no stack trace.

**The diff file is a snapshot, and a re-review re-snapshots.** `files/review-<worker>.diff` is written once, at the call, and compares the selected base with the working tree — not with `HEAD`, because reviewing purely uncommitted work is supported. Before a real review snapshot, the command refreshes Git's index stat data with `git update-index -q --refresh`. Preview snapshots omit the index write. One `git diff --raw --stat --patch` pass reads the patch, its stat and raw tracked-tree records; those records are compared with the captured `HEAD` without reading the tracked tree again, while untracked paths are listed separately. The command says `tracked tree clean`, or says `tracked tree dirty` and names the modified tracked paths. The reviewer prompt instead says `At snapshot time the tracked tree was clean/dirty` and, for dirty state, names those paths. A dirty tracked tree changes the snapshot in both directions: a mutation probe can temporarily remove content already committed at `HEAD`, while an uncommitted edit can enter the review although no commit contains it. The command warns about that state but neither waits, locks the worker nor changes the comparison.

The worker goes on committing after the call: from that moment the file only ages, and a reviewer that trusts it reports closed findings as open (observed twice on 2026-09-06). Nothing locks the worker's tree, so the file is not made to follow it — the age and tracked-tree state are named instead, in three places. The reviewer's prompt calls the file a snapshot, gives the moment and worktree HEAD, and requires a check against the working copy before every finding whether the snapshot said clean or dirty. If the two contradict, the reviewer does not run Git or file a finding: it reports the discrepancy as unresolved and hands the orchestrator `git show <sha> -- <path>` as the verification command. The command prints the snapshot moment, HEAD and tracked-tree state beside the `diff base` line. And the reviewer's participant record keeps them in `metadata.diffAt`, `metadata.diffHead` (absent on a repository with no commits), `metadata.diffClean` and `metadata.diffModifiedTracked`; `promptobus status` and `promptobus_task` print them in the participant's line after `bg-session`, so the orchestrator can answer how far behind the file is and whether it matched `HEAD` without opening it or asking the reviewer. These fields are the adapter's, like `repo`, `worktree` and `session` beside them ([04-protocol](04-protocol.md): the core does not look into `metadata`), and are absent on a record from a lift older than this release — a participant's line then simply has no snapshot part, the same way it has no `bg-session` part when there is no session. A repeat of the command with `--task` writes a NEW numbered diff file and sends its path to the live reviewer, and the record and printed state move to that snapshot with it: a re-review is how a stale file is refreshed, and there is no `--fresh` for it.

**What the reviewed address attached before review ran is part of the subject, by name, type and time.** The list is read once at snapshot time from the task journal, which binds each artifact to its sender. A later file arrives only with a re-review. A broken artifact record is named, so a short list is never silent. The worker's worktree belongs to that worker; approvers whose reviewSubject names the same tree are listed after the worker's own attachments. The approver's separate worktree belongs to that approver, so a review of it lists the approver's attachments as the subject evidence. Legacy approvers without a recorded worktree may still be found at the clone root. When several matching approvers exist, the latest started one supplies the list; an unreadable or tied start time picks no list. The gate and handover record blocks below it resolve artifact stems and compare their tree sha with the snapshot. The contract sentence comes from ATTACHMENT_CONTRACT in lib/handoff.js and is quoted by the reviewer subject and both worker and approver preambles.

**The reviewer is given no second immovable artefact, and that is a decision rather than an omission.** The candidate was the worktree's `HEAD` content of every changed path, taken by the package beside the diff (`git show <sha>:<path>`), so that a reviewer meeting "the working copy contradicts the snapshot" could tell a snapshot the author has outrun from one taken over a dirty tree, without running Git. It is refused for three reasons, written here so the option is not re-proposed as new. It would close the discrepancy only on the diff's own paths, while the prompt sends the reviewer into the working copy far wider than that — call sites of changed methods, neighbouring code, tests — where an artefact of the changed paths helps with nothing. It is expensive in the one budget that matters: measured 2026-09-12 on a seven-file branch of this repository, the diff was 22 422 bytes against 306 067 bytes of full `HEAD` content for the same files — 13.6× — written on every review and every re-review, and read by a model whose context is the budget. And it guards a report that is already forbidden: on a contradiction the reviewer files no finding at all, so "a closed finding reported as open" is closed by the instruction and not by an artefact.

**Reviewer file access follows the harness boundary.** `Bash` stays in the Claude reviewer's deny list and Cursor keeps `Shell(**)` denied. Codex disables `features.shell_tool` and `features.unified_exec` at thread scope; the read-only sandbox remains in force. Its `reviewer_files` MCP server supplies bounded `read_file`, `list_files` and literal `search_text`, without launching subprocesses. The reviewed tree, canonical rule/skill paths, private review directory and task artifacts are readable. Classified external writes remain disabled. See [execution-free Codex review](05-drivers.md#execution-free-codex-review).

**So a discrepancy is resolved by the orchestrator, which already holds both halves of the answer.** The reviewer's report carries the exact verification command — `git show <sha> -- <path>`, with the worktree HEAD the prompt named — so the check is a paste rather than a reconstruction; and `promptobus review --task <id>` re-snapshots, which is the remedy whenever the answer turns out to be that the file has aged. The reviewer reports the discrepancy without trying to resolve it in its own session.

**Where the reviewer works.** A Claude Code reviewer sits in the reviewed directory itself: its read-only is held by a settings file written for one lift, and nothing of the mechanism's lands in that tree. The other two have no such file — they read permissions, skills and configuration from the WORKING directory — so each gets a directory of its own beside the participant files in the task store, named after the participant's settings-file stem: `<stem>.cursor-sandbox`, `<stem>.codex-sandbox`. The reviewed directory is attached to those as a read (`--add-dir` for Cursor, `runtimeWorkspaceRoots` on `thread/start` for Codex), the way the rule files and the diff already are, and approval containment follows the same two fields — the session record's `cwd` and `addDirs`. The directories are deterministic rather than `mkdtemp`, so `--dry-run` prints the path a real lift will use, and `done` sweeps them with the rest of the participant's files, by the address stem and without asking a driver. `review` prints `reviewer home: <path>` for a harness that has one, on a real lift as well as in `--dry-run`: the `reviewer … started in <repo>` line names the repository under review, which for these two is not the session's working directory.

That directory is what lets a Codex reviewer have workspace skills at all — the review procedure arrives as a module skill — and what lets it be trusted: `[projects."<realpath>"] trust_level = "trusted"` in its own disposable `CODEX_HOME`, exactly as for a worker's worktree, because what is trusted is a directory the mechanism built rather than the repository being judged ([ADR-008](../adr/adr-008-codex-reviewer-working-directory.md)). The Cursor sandbox is `git init`-ed at lift, because `.cursor/mcp.json` is read only inside a repository; the Codex one is not, because its MCP set comes from the participant home's `config.toml`. The lift erases the skills destination and nothing above it, so the trusted directory's project layer is whatever the mechanism last put there; why that needs neither a full wipe nor a trust refusal, and when to revisit it, is in [ADR-008](../adr/adr-008-codex-reviewer-working-directory.md). **Codex reads a project's `.codex/skills` from a directory that is not a git repository** — measured 2026-09-12 on one live reviewer turn, so the sandbox needs no `git init` and does not get one. The stand: a standalone-host workspace inside no repository at all (`git rev-parse --show-toplevel` refuses and no `.git` exists anywhere up the tree), one stub skill in its canon whose `SKILL.md` carries a marker string, and a reviewer lifted by `promptobus review <path> --harness codex` against a four-line diff. What was observed, in the participant's own session rollout: Codex built its skill-roots table with the sandbox first — `r0 = <sandbox>/.codex/skills` — listed the stub among its available skills by name and description, and the model then read `SKILL.md` at the path that table gave it and obeyed it, opening its report with the marker. The path reached the model only through the harness's roots table: the review prompt names no skill, no skill path and no such directory, which the dry run confirms. The second run after `git init` was therefore not needed, and the control it would have provided is unspent rather than failed.

**That same turn could not deliver its report, and the two facts belong together.** All four of the reviewer's bus calls — three `promptobus_mailbox` and the `promptobus_send` carrying the result — failed with `user rejected MCP tool call`, each immediately after the holder declined an `mcpServer/elicitation/request`. The marker above was read from the session rollout, not from the message the card expected it in, because that message never left the participant. The bus server is not the source: started exactly as the participant's `config.toml` starts it, and driven by a client that declares the elicitation capability, it issues no server→client request at all and its `promptobus_send` succeeds.

**A second live run, 2026-09-12, contradicts the first on the same defect, and the difference is the mechanism's own version.** A mixed round driven by the consumer's CLI put a Codex reviewer through six bus calls in two turns — two of them `promptobus_send` carrying review reports — and every one of them `completed`; `grep -c elicitation` over that holder log is `0`, and the record's `methodsCalled` holds no approval method at all. That run's participant was lifted by a host pinned to the released package, which delivers the bus entry as a `ThreadStartParams.config.mcp_servers` override MERGED onto the owner's personal `~/.codex/config.toml`; the run that failed was lifted by this working tree, where the participant has an isolated `CODEX_HOME` holding the mechanism's entries and nothing else. Ruled out as the difference, each with its own evidence: `approvalPolicy` (`on-request` in both), the transport (stdio in both), the bus server's tool set (unchanged between the two versions, and it declares no annotations), and the `mcp_servers` keys themselves — NEITHER config names an approval key. What is not established is which absence in the isolated home flips codex-cli from not asking to asking, and the holder log is now able to answer it on the next live turn. So the defect is not universal to a Codex participant: it is this configuration of one, and [The Codex holder](#the-codex-holder) says which.

Every Git read in `review` uses the same wait ceiling and output budget. It also sets `core.quotePath=false`, so non-ASCII paths have one spelling across base detection, snapshots and refusal diagnostics. Base-detection helpers retain their legal `null` or boolean outcomes; the diff wrappers retain their `{ out }` or `{ refusal }` result shape.

The reviewer is read-only in two layers. A driver that declares mechanical MCP
denial receives the host's canonical external write-tool classification and places
the translated ids in its deny settings; the shipped Claude driver provides this
layer. The prompt remains the second layer for every external MCP action outside
that classification. Codex places each classified tool in its server's
`disabled_tools` entry, and since
[ADR-008](../adr/adr-008-codex-reviewer-working-directory.md) that covers every server
the participant has: a Codex reviewer lifts in an isolated `CODEX_HOME`, the
owner's personal MCP set is not in it, and neither is codex-cli's built-in `codex_apps`
server, which the home turns off. Cursor mechanically denies file and shell writes
through `.cursor/cli.json` and declares `mcpDenyTools`. Each host-classified
external write becomes `Mcp(server:tool)` in that file. The token was measured
on `cursor-agent` 2026.11.05-86047df and `cursor-agent` 2026.11.22-e9042b2: the harness blocked the named tool before
the server process saw the call, and the proposed write left no file. A lift
that would pointwise-enable a classified host server refuses every other
reported binary version. On `cursor-agent` 2026.09.26-dd393fe, pointwise enable
made fixture and bus calls return `Not connected`, and no connected tool was
blocked. The driver enables `promptobus` and a host server only when that
server is a key of the MCP fragment written for this lift and a deny token
names it. It does not take enable names from the home MCP file and does not
pass `--approve-mcps`. A re-review stops before the diff is sent when the private
`.cursor/mcp.json` and `.cursor/cli.json` are missing, unreadable, or differ from the fresh
external servers and `Mcp(server:tool)` pairs. Missing files are not treated as an
old bus-only launch. An incomplete host classification,
or a missing member where the host hands the participant any server but the bus,
refuses a mechanical reviewer before launch files are written — the classification
must cover every server the participant receives, not only the third-party ones. Their `denyTools` settings still protect the
file and command surface.
A harness that cannot deny session tools must fail before spawn (`src/driver.ts`
`denyTools`). The Promptobus bus tools stay available so the reviewer can deliver
its `result`.

**On codex-cli 0.146.0 a tool named in `disabled_tools` is absent from the thread's tool inventory, and on 0.156.1 it still is.** The measurement is in the [enforcement fixture](../../test/fixtures/codex-app-server/0.146.0/DisabledToolsEnforcement-0.146.0-2026-09-11.json) and was re-taken on 2026-09-25 with the same answer ([0.156.1 record](../../test/fixtures/codex-app-server/0.156.1/DisabledToolsEnforcement-0.156.1-2026-09-25.json)): two threads differing only in that key, on the shipped form where the entries live in the participant home's `config.toml`. The MCP server was asked `tools/list` in both and answered with both of its tools; the thread-scoped `mcpServerStatus/list` reported `read_tool` alone where `write_tool` was disabled, and both where it was not. So the filtering is app-server's, above the server, and it is not something the server does to itself. The ceiling is stated in the same fixture: no client-visible method returns the tool payload of the model request, so what is measured is the inventory app-server holds for the thread, not the request it builds from it. The prompt keeps naming itself as the second layer for that reason.

That measurement needed no model turn. The two paid turns the owner authorised for it were spent on 2026-09-11 and answered nothing, and the fixture records both rather than hiding them. The first was not captured at all — the agent message arrived as `item/started` and `item/completed` with `text: ""`, and the rollout holding the text was removed with the participant home before it was read. The second fixed the capture and showed the first was not a capture bug at all: the assistant message is genuinely empty, `task_complete` carries `last_agent_message: null`, `item/agentMessage/delta` never fired, and 94 of 100 output tokens were reasoning. A turn that answers nothing says nothing about the tools it was offered.

The earlier [0.146.0 no-turn fixture](../../test/fixtures/codex-app-server/0.146.0/McpServerStatusList-0.146.0-2026-09-10.json) stays as the record of the override form that is no longer shipped: `initialize` and `thread/start` accepted a `config.mcp_servers` entry carrying `disabled_tools` and the entry reported `ready`, while its `mcpServerStatus/list` never replied within that probe's window. The request does reply — asked about eight seconds after `thread/start` and given the same to answer. On codex-cli 0.156.1 the same override-form probe got its reply about 1.1 s after it asked, right after `ready`, with `read_tool` alone in the inventory ([0.156.1 record](../../test/fixtures/codex-app-server/0.156.1/McpServerStatusList-0.156.1-2026-09-25.json)).

**The built-in finding format defines the label, and the label is the finding's cost.** Where no module skill is declared, the procedure in the prompt is the built-in format — `<file>:<line> [critical|major|minor] gist — suggested fix` — and it says what the label answers for: what breaks, or stays unverified, if nobody fixes the finding. `critical` breaks in use, loses data or grants a right nobody granted; `major` breaks a stated contract or rule, or leaves a case the change claims to cover unchecked; `minor` costs locally and nothing else depends on it. The size of the fix is not the label and belongs in the suggested fix: a two-line fix is `major` when the cost is high, and a large rewrite stays `minor` when the cost is low. Writing in prose that the cost is really higher than the label is forbidden — the label rises instead — and doubt resolves upwards, because the two errors do not cost the same: an understated label hides an expensive finding among cheap ones and the orchestrator picking by label misses it, while an overstated one costs one more read. The measurement behind this, taken by the consumer on 2026-09-12: of 154 findings labelled `minor`, 123 were `minor` by cost, and the other 31 were labelled by the size of the fix with the cost agreed in prose beside the label. A module skill that declares a scale of its own keeps it: the definition sits in the built-in branch alone (`procedure` in `lib/review.js`).

The review verdict is a result from the reviewer participant, not any result already visible in the orchestrator's mailbox. A live wait therefore matches the normalized `sender` together with `type: result`; an earlier worker result remains unread until its participant is consumed and cannot satisfy the review step.

`--strategy` routes the reviewer the same way it routes a worker, with `--role reviewer`'s rules — the quality floor and the diversity bonus ([Model routing](#model-routing)). The worker the review is about is the live participant the pick is measured against. A re-review sends a new diff to a reviewer that is already up, so there is nothing to route and the flag is reported ignored. On a re-bind the flag is ignored for the same reason: `--harness` names the tool.

**One live session per reviewer address is the caller's discipline, not a lock.** The harness of that session stays while the session is alive. `review <path> --harness <h>` on an address already in the journal asks the driver's registry which state that session is in. A live session is refused. The refusal names `promptobus stop <address> --task <id>` and then the same review with `--harness <h>`. A session the driver cannot answer for is `unknown`, and unknown is not gone: the refusal says it saw unknown, names why that read failed, and names the driver's session list to check. It does not name `promptobus stop`, which refuses the same unknown. A gone session — the measured `dead` state, no live record, absent or stale — re-binds the address to `<h>` and lifts a new session there with the full prompt and the new diff. The command prints one line naming the old harness and the new one. Every new lift of the address copies `metadata.harnessHistory` onto the replacement record. A re-bind appends the closed generation — `{ harness, from, until }`, plus `model`, `effort`, and the routing decision (`tupleId`, `strategy`, `strategySource`) when the old record had them. A later lift that is not a re-bind keeps that list and does not append. `from` is that harness's last lift, used for `spawnedAt` and `durationSec`. The counting window of a closed generation starts at the previous entry's `until`, and at the start of the address when it is the first, so a same-harness re-lift between those stamps does not drop the earlier rounds. `status` names the current harness and prints each earlier generation's round, question and result counts on their own clause, from that same window, so they are not added to the new tool. `done` writes one telemetry row per generation that recorded its own model: the closed row carries that harness, that model, and that generation's routing decision, and the open row counts from the last closed `until`. Its idle and delivery samples use that same bound: the last closed `until` when the address was re-bound, and the whole address when it never was, so a same-harness re-lift does not drop samples from before the last `started`. A closed generation with no model of its own is not given the current generation's model. A same-harness repeat on a gone session is still a new lift of that same tool, with no new history entry. Two overlapping `review --harness` calls on a gone address can both pass the liveness read and both lift; the second record replaces the first and the first session is left running. That is caller discipline, as two approvers on one clone are ([ADR-024](../adr/adr-024-approver-acceptance-in-own-worktree.md)). A worker address is not re-bound. An approver address is not re-bound either: that refusal names the session state it saw — `alive`, `gone` or `unknown` — and names no route this command cannot perform.

**Approver lift — `--approver` with `--task`.** The same command lifts `approver:<slug>` when `--approver` is passed together with `--task <id>`. It does not compute a diff or start a reviewer. It requires the matching reviewer's current result for the requested subject, without judging the result body. It also refuses a closed task or a harness that cannot lift an approver.

The approver session cwd is a new worktree based on local main; the clone root and the worker tree are attached through `addDirs` for publication and reading the piece. The record keeps `reviewSubject` for relift and `repoAbs` for cleanup after a worker tree is swept. A fresh worktree runs its declared generator and dependency install before launch files. `--brief <file>` is optional and only legal with `--approver`: the text is the assignment in the lift prompt, so it is present on the first turn, and after a lift that started the bus keeps a copy in the task files as `brief-approver-<slug>.md`, the same occupancy `spawn` uses for `brief-<slug>.md`, taking the next number on a repeat. The stem is its own, so the copy is not the worker's `brief-<slug>.md`. An empty name is refused the same way `spawn` refuses it. A dry-run, a reuse of an approver already on the bus, and a refused lift leave no new copy; a reuse says the running approver does not receive the file. Without `--approver` the flag is refused, because a reviewer's subject is the diff. A later message to the approver stays legal and is not how the first assignment is delivered. The approver preamble quotes `ATTACHMENT_CONTRACT`. Direct worker↔approver mail is open once the approver is registered. Acceptance publishes with `promptobus lease --key <clone> -- git -C <clone> merge --ff-only <approver branch>`; a refusal after main moves requires a new squash and gate run in the approver worktree ([ADR-024](../adr/adr-024-approver-acceptance-in-own-worktree.md)).

**Claude Code, Cursor, Codex and OpenCode declare approver lift.** Each seats the session in its own worktree. Codex's linked-worktree hook discovery redirects to the clone checkout, so the driver copies its own hooks document into the isolated participant home. A live Codex lift recorded SessionStart from that document and left the clone root byte-identical. A clone-root `.codex/hooks.json` holding a record its repository's `promptobus.json` does not trust, or a malformed `.codex/config.toml`, refuses a Codex lift before the worktree is created; a malformed config at that path can stop the session before its isolated home takes effect. A live Cursor lift loaded its worktree `.cursor/` MCP entry, permission configuration and Stop hook; a proof-only `Write(**)` rule denied a file write while the bus answered, and the clone root stayed byte-identical. An existing launch file or skills directory that the bus did not write is refused rather than overwritten; Cursor's hooks file is merged over an unedited tracked `.cursor/hooks.json` instead ([hooks and trust](../guides/hooks-and-trust.md#a-projects-own-hook-records)). [05-drivers § Approver worktree](05-drivers.md#approver-worktree-project-layer-and-publication) records the proof journal.

For a Codex approver, the first lift reserves `nativeLaunchId` before creating or
preparing its worktree. The driver binds the actual thread and session-record
pointer to that same identity. A later generation requires confirmed Stop proof;
`pending: true` alone cannot replace unknown native work. A caught setup refusal
releases only its exact never-invoked reservation. See
[approver launch admission](05-drivers.md#approver-lift-after-a-reviewer-result).

### Approver harness recovery

An existing approver keeps its original harness even after it stops. A different `--harness` is refused before native launch; that refusal is not evidence of a model or native outage. Repeat-reviewer rebind rules do not apply to approvers.

Recovery on a different harness requires explicit owner authorization for a fresh owned subject for the same card, fresh results for that subject, and the intended harness selected on its first approver lift. The exact end-to-end recovery sequence is not verified here. Do not edit, claim or relift the old approver on a different harness. Preserve its identity, harness and failed generation, including the absence of native Stop proof. Evidence from the fresh subject cannot serve as Stop proof for the old generation.

## Model routing

The whole surface runs: `models`, `--strategy` and `--allow-payg` on `spawn` and `review`, and the libraries under them — [Availability](#availability-the-adapter-the-preflight-and-the-cache), [Catalog and overlays](#catalog-and-overlays) and the [Resolver](#resolver). This section is the contract [ADR-005](../adr/adr-005-ten-point-scale-absolute-bands-calibrate.md) fixed, written here before any of it so that the shapes, the flags and the codes were decided once instead of nine times, and so the golden fixtures in `test/fixtures/model-routing/` had something to be golden against. It is still written contract-first: what a reader needs is what the surface promises, not the order the promises were kept in.

**Six things this section keeps apart.** They are six different facts about one run, they are decided by different parties, and collapsing any two of them is how a routed pick stops being explainable.

| The fact | Where it is stated | Whose it is | Not the same as |
|---|---|---|---|
| rating of a tuple | `ratings` in `models/catalog.json` ([guides/model-routing.md](../guides/model-routing.md)) | the maintainers, from a named source | anything this account measured |
| runtime availability | the availability snapshot: `available`, `exhausted`, `unavailable`, `unknown` ([Availability](#availability-the-adapter-the-preflight-and-the-cache)) | the local account, as its harness answers | a rating, and never a permanent property |
| remaining subscription limit | `windows[].usedPercent`, scored as `remaining` ([Resolver](#resolver)); a binding window at or past `nearLimit.excludeAtUsedPercent` takes the tuple out of automatic selection | the harness account, in its own windows | zero — unknown is a state, penalised, never blocking |
| money cost | `prices` and `billing` of a catalog row; the gate is `payg-not-allowed` / `--allow-payg` | the plan the account is on | `quotaCost`, which rates subscription spend and carries no money |
| an explicit constraint | `--harness`, `--model`, `--effort` | the person who typed it | a preference — a named value is never replaced |
| the two decisions | the strategy is chosen by the agent from the task (`skills/orchestrate/SKILL.md` § Model routing); the tuple is chosen by the CLI ([Resolver](#resolver)) | one each | each other — neither party decides the other's half |

**Maintainer note: this section is read as data.** `test/model-routing.test.mjs` (`docSection`) slices this file at four of the `###` headings below, by exact text — `Reason codes`, `Exclusion, adjustment and warning codes`, `Error codes`, `Files` — and reads every table row inside a slice as a declared code, comparing the result against the schema enums in both directions. Three rules follow. A `###` heading added between those four, or one of them renamed, feeds its own tables into a code list: **new subsections go after the `Files` heading**, where every subsection added after those four has gone. Prose above them must not spell a sliced heading with its `###` prefix, or the slice starts at the mention instead of the heading — which is why this paragraph names them without one. And the failure is loud rather than silent, `a code table came back empty — the headings moved`, but it still costs a confused run to read.

### Commands

```text
promptobus models [--strategy <quality|balanced|speed|economy|balance>] [--role <step-name>] [--refresh | --no-probe] [--json]
promptobus models validate
promptobus models strategy [--set <quality|balanced|speed|economy|balance> | --clear]
promptobus models calibrate [--json] [--write] [--yes]
promptobus models --clear-exhausted <harness>
promptobus spawn  … [--strategy <quality|balanced|speed|economy|balance>] [--allow-payg] [--refresh]
promptobus review … [--approver] [--strategy <quality|balanced|speed|economy|balance>] [--allow-payg] [--refresh]
```

`models` prints what the resolver would pick right now: the chosen tuple, every candidate it considered with its score components, the models the account exposes that the catalog does not rate, and the warnings. Without `--strategy` it takes the recorded default and falls back to `balanced` where none is set. A launch without either strategy uses [unrouted selection](#spawn). `--role` accepts the shipped `worker`, `reviewer` and `approver` names and any declared step name, and defaults to `worker`. A step uses its kind's catalog role (`edits-tree` → `worker`, `reads-diff` → `reviewer`, `writes-main-tree` → `approver`) and its declared `qualityFloor` when present; otherwise the merged catalog-role floor applies. The decision names `step`, `role` and the effective `qualityFloor`; the text header shows the floor for a declared step. The text form prints at most eight unrated rows per harness and counts the rest (`… and N more`); `--json` carries every row, so the two outputs cannot drift.

If an overlay needed to read that default is malformed or unsupported, `spawn` and `review` refuse the launch with the layer, path and `promptobus models validate` command. `models` emits the same diagnostic before its normal refusal, while `models validate` continues to refuse the same stack, so a recorded default is never silently dropped.

**`models` probes by default.** It asks every declared harness except one held by a reset-less exhaustion, and writes the answers to the availability cache. Use `--no-probe` to read cached facts without asking the harnesses or writing the cache. `--refresh` remains an explicit spelling of the default probe; it cannot be combined with `--no-probe`. The command has no `--dry-run`; that flag belongs to `spawn` and `review`.

**`models` prints the availability it decided on, and both forms print the same one.** Under the candidates comes an `availability:` block: one line per harness with its state, tier, effective plan and relative capacity by window kind, and under it one line per window — the window's id, its `kind`, the percentage used, its `lengthSec`, what it binds, and its reset time. The block travels inside the decision document (`harnesses`, [ADR-005](../adr/adr-005-ten-point-scale-absolute-bands-calibrate.md)), assembled by the command from the snapshot after the resolver has answered, because the resolver reads no disk. That is why it is in the document rather than only on the page: `render` prints the decision and nothing else, so a text form fed from a second source would show what `--json` does not carry. The block is optional — a decision assembled without a snapshot in reach is still a decision, and prints no such section. The effective plan comes from `account.<harness>.plan` when declared, otherwise from the adapter tier; an absent value prints `plan unknown`. Each capacity names its overlay source or `default`, which has value 1.

A `kind` is a name and `lengthSec` is the number. The line prints both as supplied by the adapter; the display derives neither. The Codex adapter selects its kind from source duration before writing the snapshot ([Codex availability](#codex-availability)). A `monthly` billing cycle remains a harness name rather than an assumed thirty days. A window binds `account`, one `model` family by the name the harness gave it, or one `pool`; the ids behind a scope are in `--json` for a machine and not on the page for a person.

**Each reading has its own age.** `snapshot.takenAt` is the moment the snapshot was assembled; `snapshot.harnesses` gives availability and inventory ages for each harness and the age of each window by id. A reading carries `checkedAt`, `ageSec` and `source`. An expired cache entry or failed probe retains the last windows with their original `checkedAt`; the resolver can still use their percentages, while the decision shows how old they are. Inventory age cannot make a newer window look old, and an exhaustion held until reset does not hide its window age. The text output prints these ages under the snapshot line and the same fields appear in `--json` and participant routing metadata.

`--json` prints the decision document; its shape is `schemas/model-routing/decision.schema.json` and it is pinned by `test/fixtures/model-routing/decision.json`. The text output is pinned byte for byte by `test/fixtures/model-routing/models.txt`: candidates are printed in the order the decision document lists them — scored first by descending total, then excluded ones by canonical priority.

**The text form ends with one line about the telemetry file** — how many records it holds and how large it is. The role summary is available from the library, not put in the decision. The line is printed beside the decision rather than inside it, and `--json` does not print it at all: that form is one document a machine parses, and the count is not a field of it. See [Participant telemetry](#participant-telemetry).

`models validate` checks the catalog and every overlay: schema, references to tuple, model and harness, rating ranges, weight sums, duplicate ids, and rules that both allow and deny the same name. A `byRole` key must be a catalog role or a step admitted by the host's declaration; an unknown key is named at `allow.byRole.<name>` or `deny.byRole.<name>`. It also checks the host's pipeline declaration and reports each refused field as `pipeline-invalid` on the layer that holds it, the path of `promptobus.json` ([02-host § The pipeline declaration](02-host.md#the-pipeline-declaration)).

`stats` reads local telemetry for its run report; `models` reads it for the record count and file size in text output, not in `--json`. These reports are descriptive. `models calibrate` compares the same records against the shipped catalog and proposes `speed` and `quotaCost` ratings, never `quality`. A proposal does not change any overlay. Only `--write` with confirmation applies the proposed `ratings` to the `user` overlay.

Calibration groups ratings by `(harness, model, effort)` and lists each key's run and accepted-piece counts by step, with the catalog role beside each step. This keeps one rating per tuple while showing which steps supplied its evidence. It never groups by `tuple`, because a lift made with an explicit `--model` carries no routing decision and its record's `tuple` is `null` — grouping by tuple would silently drop most of a person's evidence. A model alias is resolved to the full id through the driver's own dictionary (`options.modelAliases`) before a catalog row is looked up, so runs typed `--model opus` land on the row that rates `claude-opus-5-5`. An alias in front of more than one id resolves to none of them — two ids is not a resolution, and taking the first would attribute a person's runs to a row at random — so `options.modelAliases` names exactly one id per alias and is a *different table* from the availability adapter's `MODEL_SCOPE_IDS`, which names a family and may name several. The two looked like one dictionary for as long as every family served one model, and the Claude driver handed over one object for both until the `fable` family gained a second id.

**An alias resolves to where the proven binary points it today, and a telemetry record carries no binary version.** So a run recorded as `--model fable` before 2.1.257 is read now as `claude-fable-5-1`, and one recorded as `--model opus` before 2.1.280 as `claude-opus-5-5` — the model that alias means today — and each is rated against the successor's row. That is the honest limit of resolving a name whose meaning moved, not a defect to work around: the alternative is to resolve nothing and rate no aliased run at all. It is also one more reason a catalog row is never keyed on an alias — a row keyed that way would carry the same drift silently and with a date claiming otherwise.

Per key it prints the run count, the medians of completion `durationSec`, `turns` and `reviewRounds` per accepted piece — a run that was not dismissed before `done` and sent at least one result — the median usable throughput from every record carrying that evidence, and the median window delta, which is one number per run: the largest movement among the windows that applied to it. A throughput observation is either output-token count with model-active generation duration or a harness-provided tokens-per-second value. A partial observation remains visible with the missing component as `null`, but does not enter the throughput median. A dismissed run still counts as a run, spend and throughput evidence when it has a usable observation, and never as an accepted piece; a window that went backwards mid-run is a reset and contributes nothing.

The evidence threshold for `quotaCost` is 5 runs per key ([ADR-005](../adr/adr-005-ten-point-scale-absolute-bands-calibrate.md), a constant and not an overlay key); below it the line reads `insufficient data: N of 5` and has no `quotaCost` proposal, and a key no catalog row rates gets its medians and no proposal. Speed uses the same threshold for 5 usable throughput observations pooled per `(harness, model)`, across every effort rung, so a rung may still receive its model's one `speed` proposal even when that rung has fewer than five runs or no records yet. The most-observed eligible key is the local pivot for `quotaCost` and keeps its catalog bands; when eligible keys tie on run count, the earlier `(harness, model, effort)` key is the pivot. Separately, the most-observed model with enough throughput is the speed pivot and keeps its catalog speed band; every other model moves from its own catalog speed band by one band at a 1.5× surprise against the ratio its bands imply and by two at 3×, capped at ±2 and clamped to 1…10. That one speed proposal is applied to every rated rung of the model, including a rung with no telemetry record. Every band compared against is the shipped catalog's, not the merged stack's, so running the command twice on one telemetry file proposes the same thing twice instead of walking the rating a step per run; an override the person already has is printed beside the catalog band with its source layer (`catalog 5, overlay "workspace" 6`). `speed` rises with unexpectedly higher tokens per second; `quotaCost` rises when its windows move unexpectedly far. Completion `durationSec` remains evidence about time from lift to participant end and is never a speed input. A missing or incomplete throughput observation omits speed and says why, and so does a measured zero; a missing window or a measured zero omits `quotaCost` for the same reason. `quality` is never proposed from telemetry — the accepted-piece and review-round counts are printed as a note.

`--json` prints the whole report as one document. `--write` merges only the proposed `ratings` into the layer whose id is `user`, per tuple and per rating, keeping every other key of that file and every rating the person set by hand that it does not propose; when it proposes a rating for a tuple and field, that value replaces the hand-set value for that tuple and field. A `user` overlay still on `schemaVersion` 1 is raised to 2 with the block, since a version 1 overlay carrying `ratings` no longer loads. A present overlay whose JSON value is not an object is refused before writing, naming its path and the found shape; its bytes stay unchanged. Only ratings that moved are written: an override equal to the catalog band would go on overriding after the next catalog update moves the row underneath it. If a layer above `user` already names any tuple/rating pair being written, a successful write warns with the highest such layer and those pairs because the higher values take effect; the JSON `write.shadowedBy` field carries the same `{ layer, tuple, ratings }` entries. In text mode the telemetry line and full proposal are printed before the command asks on the terminal and takes `y` or `yes`, in any case. Without a terminal it refuses unless `--yes` is also given, even when no rating would move; the text proposal precedes that refusal, while `--json` raises it before its single stdout document. `--yes` on its own, with no `--write`, is refused rather than ignored. Under `--json` the outcome of the write is a field of the single document on stdout, and every refusal is raised before that document is printed. This is the one exception to the `user` layer being read-only for the tool ([ADR-005](../adr/adr-005-ten-point-scale-absolute-bands-calibrate.md) § Host contract, superseded here for this command alone), and it is that narrow: only `calibrate --write`, only `ratings`, only after the proposal is shown and agreement is recorded.

The subcommand owns its flags: `--set` and `--clear` are accepted only by `models strategy`, while `--write` and `--yes` are accepted only by `models calibrate`; placing one on bare `models` or another subcommand is refused rather than silently ignored.

`models --clear-exhausted <harness>` drops an exhaustion the cache is holding with no known reset. Nothing else clears one: an exhaustion with a reset expires by itself.

`--strategy` on `spawn` and `review` hands the resolver an intent. `auto` is not a value here — the orchestrating agent turns a task into one concrete strategy before the call. Without `--strategy` the command takes the recorded default if one is set, and otherwise applies [unrouted selection](#spawn).

**Precedence: flag → overlay default → none.** `--strategy` on the command line always wins, which is the rule [ADR-005](../adr/adr-005-ten-point-scale-absolute-bands-calibrate.md) fixed for `--harness`, `--model` and `--effort` — a named value is never replaced. Below it, `defaults.strategy` from the merged overlays: a scalar, so the highest layer that names one wins. Below that, nothing — and nothing is the legacy path, so ADR-005's "a call with no `--strategy` routes nothing" still holds word for word where no layer sets one. A lift routed by the default records `strategySource: "overlay:<layer>"` on its decision and in `metadata.routing`, so a run made under a switch a person agreed to is auditable as one; a lift routed by a flag records no source, because there is nowhere else the value could have come from.

Reading the default costs the overlay files and no probe, so a `spawn` that routes nothing still asks no harness anything.

`promptobus models strategy` with no argument prints the effective default and the layer that set it. `--set <name>` writes `defaults.strategy` into the host's writable layer ([02-host](02-host.md)): it keeps every other key of that file, creates it with a `schemaVersion` when it is not there, writes atomically with mode `0600`, and refuses when no layer is writable — a host that declares layers and marks none, or declares none at all, has nowhere to keep the value and is told so rather than written to somewhere of the tool's choosing. `--clear` removes the key and leaves the rest. Both writes refuse a present writable overlay whose JSON value is not an object, naming its path and the found shape while leaving its bytes unchanged. When what was just written is shadowed by a layer above the writable one, the command says so: the value would otherwise sit on disk doing nothing.

**One question the tool cannot answer, and no command writes it.** Today there is one — Cursor's plan name, which no method returns. It lives in the user overlay under `account: { "<harness>": { "plan": "<name>" } }`. `models` prints the key, the value where a person set one and the layer it came from, and the path to add it to where they have not; a person or an agent adds the line. There is no writer for two reasons: the writable layer is per-workspace, so a tool-written answer would be given again in every workspace, which is the opposite of "asked once"; and declaring a second writable layer to carry one string would make "exactly one writable layer" false the first time it was used. The value is display only and enters no score, and the snapshot keeps what was measured — a typed string never reaches the cache.

`--allow-payg` admits pay-as-you-go tuples, which are otherwise excluded from automatic selection. The shipped catalog currently has no pay-as-you-go tuple, so the flag admits no shipped candidate today; an overlay's `payg.allow` has the same limit.

`--harness`, `--model` and `--effort` remain constraints, not wishes: a named value is never replaced. A `--model` no tuple names is the one exception to routing a lift, not to that rule: the lift runs that id unrouted ([An explicit model the catalog does not rate](#an-explicit-model-the-catalog-does-not-rate)). If the named combination is unavailable or exhausted, the command ends with diagnostics. A tuple whose binding window is nearly spent is not refused when `--harness` or `--model` names it: it is scored, and the decision carries `window-nearly-spent-named` — the person named it, the person spends it.

`--dry-run` prints the routing decision using the availability cache. Adding `--refresh` still uses the cache and starts no harness probe. A stale or absent snapshot appears as `stale_cache` with a `snapshot-stale` warning. A cache entry that was never written carries the epoch as its `checkedAt`.

The CLI help summarizes the calibration evidence thresholds:

<!-- quote:../../lib/cli.js -->
```text
                              behind each — quotaCost needs 5 runs per key; speed needs
                              5 usable throughput observations per harness/model across
                              effort levels. Quality is never proposed from telemetry.
```
<!-- /quote -->

### Reason codes

The state of one harness in the availability snapshot, with its reason. `snake_case`, quoted verbatim from ADR-005 — the snapshot vocabulary keeps the spelling the decision fixed, while package error codes below follow the `kebab-case` of `ERROR_CODES` (`src/bus/errors.ts`).

Eight codes, and ADR-005 named a ninth. `model_not_available` was retired before anything ever wrote it: a snapshot entry's state is the HARNESS's, so the only state that code could have accompanied is an `unavailable` that takes every tuple of that harness with it — which is precisely what the decision forbade for a model absence. The fact it was meant to carry is per tuple and is already reported per candidate, as the `model-not-in-inventory` exclusion below, with the better diagnosis. It is gone from the schema enum and from `AVAILABILITY_REASONS` together with this table; the drift check reads the two and keeps them one list.

| Code | State it accompanies | Meaning |
|---|---|---|
| `binary_missing` | `unavailable` | The host's `resolveToolBin` found no binary for that harness |
| `not_authenticated` | `unavailable` | The binary is there, the account is not logged in |
| `subscription_exhausted` | `exhausted` | The limit is confirmably spent; `resetAt` when the harness gives one |
| `probe_timeout` | `unknown` | The adapter did not answer inside the 15 s preflight budget |
| `probe_failed` | `unknown` | The adapter answered with an error that is not one of the above |
| `quota_unknown` | `unknown` | Auth is fine and the remaining limit could not be established — the harness exposes no source for it, or the source it does expose could not be read this time |
| `stale_cache` | `unknown` | The cache entry is absent or outlived its TTL and no probe ran — `--no-probe` or a routed dry run. An expired entry retains its windows and their timestamps; one the cache never held carries the epoch — never checked. `source` stays `cache` for both |
| `manual_exhaustion` | `exhausted` | A limit the machine observed and no reset time is known for. `markExhausted` writes it when a lift was refused on a spent limit and the harness named no reset; nothing else writes it, and no person marks a harness in v1. The code says who may clear it — only `--clear-exhausted` — not who wrote it |

### Exclusion, adjustment and warning codes

Why a candidate did not reach scoring, what moved its score, and what the person is told. `schemas/model-routing/decision.schema.json` carries the same three enums; this table is the prose half.

| Kind | Code | Meaning |
|---|---|---|
| exclusion | `model-not-in-inventory` | The catalog rates the tuple; the account does not expose that model |
| exclusion | `role-not-allowed` | The tuple is not rated for the role being routed, and no named model with a selected effort overrides that rating |
| exclusion | `constraint-mismatch` | An explicit `--harness`, `--model` or `--effort` rules it out |
| exclusion | `denied-by-policy` | An allow/deny rule of the merged policy; `detail` names the rule and every layer that wrote it — a deny list accumulates, so a ban two layers wrote is lifted in neither of them alone |
| exclusion | `payg-not-allowed` | Pay-as-you-go without `--allow-payg` |
| exclusion | `harness-unavailable` | The harness snapshot is `unavailable` |
| exclusion | `harness-exhausted` | The harness snapshot is `exhausted` |
| exclusion | `window-nearly-spent` | The tuple's binding window is at or past `nearLimit.excludeAtUsedPercent` (90) used — 10 % or less of it remains. `detail` names the harness, the window's kind and id, the used percentage, the threshold and the reset time, and `usedPercent` carries the number. An `unknown` harness with a retained measured window can be excluded by this rule; one without an applicable window receives the neutral remaining score and penalty. A window whose `resetAt` has passed is left out of the test — its figure is an expired measurement — and the most spent of the other applicable windows decides, so the window that excluded a tuple may differ from the pace table's binding window; a window with no `resetAt` keeps excluding: its `usedPercent` is the measurement, and the sixty-second refresh repairs it once the account refills. A `--harness` or `--model` that names the tuple waives it, with `window-nearly-spent-named`. When every candidate is past the threshold nothing is chosen and a lift refuses as `candidates-empty`, its rendered decision naming the `--harness`/`--model` that would spend each account — no fallback spends what the threshold holds back. The routing line names each harness — or pool, where the harness has pools — that left selection once, as `window-nearly-spent <harness> [<pool>] <percent> %`, after its warnings; the exclusion carries `usedPercent`, and `pool` when the window's scope names one |
| adjustment | `unknown-availability` | −10: the remaining limit is unknown, counted as a neutral 50 % |
| adjustment | `live-participant` | −5 per participant already live on that harness, capped at −20 |
| adjustment | `reviewer-diversity` | +5: this reviewer's harness or model differs from the worker's |
| warning | `role-not-rated-named` | A named model with an explicit or unambiguous effort was scored for a role outside its catalog rating; the warning names the requested role and the rated roles |
| warning | `pool-denied-named` | `--model` explicitly named a Cursor model whose pool is denied for automatic routing, or whose pool is unknown while a Cursor pool is denied. The lift continues and the warning names the pool rule |
| warning | `stale-rating` | A tuple's `assessedAt` is old. A warning only — never an exclusion |
| warning | `unknown-remaining` | At least one harness could not report its remaining limit. The line says why: the harness exposes no limit source, or — for a harness answered as `stale_cache` whose cached entry carried windows — `window entries expired <N> s ago; refresh with --refresh`, counted from the moment the sixty-second window TTL ran out. The penalty is the same either way |
| warning | `reviewer-floor-not-met` | No reviewer candidate reached the quality floor; the best remaining one was taken |
| warning | `approver-floor-not-met` | No approver candidate reached its quality floor; the best remaining one was taken |
| warning | `worker-floor-not-met` | The same for the worker's floor, which [ADR-005](../adr/adr-005-ten-point-scale-absolute-bands-calibrate.md) sets at 5 |
| warning | `near-limit` | The best-scored representative of a harness whose binding window is at or past `nearLimit.usedPercent` (80), or whose underspend is below `nearLimit.underspend` (−15 points). A harness is short when either test trips; with several pool representatives, other pools are not checked and the warning remains one per harness. The line names the window, its reset, which of the two tests tripped, and the strategy to propose: `economy` when every paced harness is short, `balance` otherwise — it never switches one. It is a pace measurement and not a short form of `unknown-remaining`: that one says a harness exposes no limit source at all, and a harness with no paceable window raises no `near-limit` however spent it looks. It is also silent when the strategy it would propose is the one already running — a warning that recommends what is already happening is noise — so one snapshot legitimately raises it under one strategy and not under another, and two outputs differing on this name are two decisions rather than two vocabularies. The warning carries `harness` and `usedPercent` — the binding window's — as fields, and the routing line of `spawn`, `review` and `status` prints each one once as `near-limit <harness> <percent> %`. A harness past `nearLimit.excludeAtUsedPercent` has no scored tuple and therefore no representative: the `window-nearly-spent` rows say it instead |
| warning | `balance-fallback` | `--strategy balance` and no harness could be paced — every candidate's binding window is unknown, spent or already reset. Within each harness, the least-used measured pool supplies its best candidate; the best of those representatives is picked by the `balanced` weights. With no measured pool, the harness supplies its best scored candidate |
| warning | `live-participant-cap` | `--strategy balance` and `caps.liveParticipants.<harness>` bounded the harness choice: the line names the harness, its live count against its ceiling, the tuple held out, the one taken instead, and the overlay key. Raised only when the cap actually moved the pick — and once more, in its other wording, when every paced harness is at its cap and the pick was made as if none were set |
| warning | `snapshot-stale` | The decision was made on cache entries past their TTL |
| warning | `probe-incomplete` | An adapter missed the preflight budget and its harness is `unknown` |
| warning | `flag-not-in-inventory` | An overlay's `flags` rule names a mark no model of this run's snapshot carries. The rule excluded nothing — and a harness that lists no models has no flag to match, so silence is not absence |
| warning | `window-nearly-spent-named` | A tuple past `nearLimit.excludeAtUsedPercent` was scored only because `--harness` or `--model` named it: the person named it, the person spends it. Once per harness, naming the window, its used percentage, its reset and the flag. `--effort` alone names no account and waives nothing |

### Error codes

Routing failures end the command. Every one of them happens before any write: no task, worktree or participant exists when they fire — except `limit-hit-at-start`, which is the one case where the store is already written and the command says so.

They are `PromptobusError` codes and live in `ERROR_CODES` (`src/bus/errors.ts`) — which is why they are `kebab-case` while the snapshot's reason codes above keep the `snake_case` the decision fixed. The drift check reads this table against that list, so the two cannot part.

`limit-hit-at-start` is raised by the lift itself (`lib/liftoff.ts`): the two refusal branches that hold the harness's own words — a non-zero exit and a session that never came up — throw a `PromptobusError` with that code when the late-start hook marked the cache, and end through `fail()` when it did not. So the code means both halves at once: the limit was hit AND the harness is now marked exhausted. A limit refusal whose mark could not be written — an unreadable routing path, a read-only directory — leaves through `fail()` with no code, because there is no mark for a consumer to act on and the person still gets the same diagnosis. What a person reads does not change either way: the CLI catch prints a `PromptobusError` as one line and exits 1, exactly as `fail()` does.

| Code | When |
|---|---|
| `strategy-unknown` | `--strategy` is not one of the five values |
| `role-unknown` | `--role` is neither a shipped step nor a declared routed step with a catalog role |
| `harness-unknown` | A harness the workspace does not declare is named — by `--clear-exhausted`, or by `--harness` on a routed `spawn` or `review`. The routing catalog is filtered by the declaration, so a tuple of an undeclared harness is never in the snapshot to be chosen from |
| `catalog-invalid` | The shipped catalog cannot be read or has an unsupported schema; `models validate` also uses it for catalog schema or reference findings |
| `overlay-invalid` | The host declaration or an overlay cannot be used; `models validate` reports schema, reference or contradiction findings, and routed-call messages name the host or overlay layer |
| `pipeline-invalid` | The `pipeline` declaration in `promptobus.json` does not hold: the first use of the role registry refuses with one line per finding, and `models validate` prints the same lines, each naming the field |
| `constraint-unknown` | An explicit `--harness`, `--model` or `--effort` matches no tuple in the merged catalog. A lift does not raise it for `--model`: it runs that id unrouted ([An explicit model the catalog does not rate](#an-explicit-model-the-catalog-does-not-rate)). No command takes `--model` otherwise, so on `--model` the code reaches only a library caller of `routingContext` that does not pass `liftUnrated`. A `--harness` the workspace never declared is refused by `harness-unknown` before this one: "you do not have that harness" is the more useful of the two answers |
| `constraint-unavailable` | The explicitly named tuple exists but its harness is `unavailable` or `exhausted` |
| `candidates-empty` | Nothing survived filtering. The decision document is still printed, with `chosen: null`. It ends `spawn` and `review`; `models` prints the document and exits 0, because answering the question is what that command is for. A lift with an unrated `--model` that the allow and deny lists in force refuse ends with it too, naming the rule and no decision |
| `harness-refused` | A declared harness lacks `approverLift` for the requested role, before preflight or any disk write |
| `limit-hit-at-start` | The limit was hit between preflight and start and the cache was marked exhausted; the command does not retry. A mark that could not be written leaves through `fail()` without the code |

### Files

| What | Where | Notes |
|---|---|---|
| catalog | `models/catalog.json`, shipped with the package | `schemas/model-routing/catalog.schema.json` |
| overlays | `host.routingPaths().overlays`, lowest precedence first | standalone: `user`, then `workspace` — the writable one, at `<promptobusHome>/model-routing.json`, which is what `models strategy --set` writes ([02-host](02-host.md)) |
| availability cache | `host.routingPaths().cacheFile` | mode `0600`; no prompt, token, email or open account id |
| participant telemetry | `telemetry.jsonl` beside the cache | mode `0600`; JSON Lines, `schemas/model-routing/telemetry.schema.json`; the same rule, plus no path, no session id and no message body |

### Availability: the adapter, the preflight and the cache

The harness-neutral half: the adapter contract, the budgeted preflight and the cache. Each adapter has its own subsection below; a driver that declares none answers `unknown` / `probe_failed`, which the resolver penalises rather than blocks. Every adapter guards its own child pipes, so a stream error cannot escape as an uncaught exception before `close` carries the outcome. `lib/model-routing/adapter-common.js` holds what the Claude and Cursor adapters share — the spawn-and-capture dance behind that guard, one keychain read, one HTTP-JSON call, and the `verdict()` shape all three adapters, the preflight and the driver stand-in build; Codex's own app-server lifecycle stays its own function, since it is a long-lived RPC child rather than a spawn-and-capture.

**The adapter** is a `tool` name and one method, declared by a driver as `availability` (`src/model-routing.ts`, `src/driver.ts`):

```ts
tool?: string
probe({ host, toolBin, timeoutMs, refresh }): ProbeVerdict | Promise<ProbeVerdict>
```

`toolBin` is the binary of `tool`, resolved by the preflight before any adapter started; an adapter that declares no `tool` is handed `null`. **An adapter does not call `resolveToolBin` itself**, and the reason is the next rule. `timeoutMs` is what is left of the preflight budget when the adapters start — they run in parallel, so each may use all of it. The verdict is one harness entry of the availability snapshot, so nothing translates between a probe and the file:

| Field | Meaning |
|---|---|
| `state` | `available`, `exhausted`, `unavailable` or `unknown` |
| `reason` | one of the eight codes above, `null` exactly when the state is `available` and nothing qualifies it |
| `message` | a human diagnosis. Never harness output verbatim: this is the one free-text field that reaches disk |
| `checkedAt` | ISO-8601 with milliseconds; the preflight stamps one if the adapter omits it |
| `source` | `probe` — this run asked the harness; `cache` — a live entry was reused; `manual` — a person marked it. **Nothing in v1 writes `manual`**, the late-start mark included: it is written under `probe`, because the harness itself said so when it refused to start. The slot is reserved for a person typing it, which no command offers. Do not read `manual_exhaustion` as this value — the reason says who may clear the entry, the source says who learned it |
| `resetAt` | when an exhausted limit is known to reset; `null` means unknown |
| `version` | the harness binary version, when the probe read it |
| `tier` | the plan the account is on, `{ name, source }` or `null` (ADR-005). `source` is `credentials`, `probe`, `derived` or `user`. The name is shaped like a code — no spaces, no `@` — because it is the second adapter-authored string that reaches disk and `message` is meant to be the only free-text one. Carried and displayed; an input to no score |
| `credits`, `resetCredits`, `spendControlReached` | informational, and Codex is the only harness with them: whether the account holds spendable credits at all, how many window resets it may spend, and whether its own spend control says it is at its ceiling. Nothing scores them and nothing spends a reset — the amount is deliberately not carried, being a fact about the account rather than about the plan, while a boolean about the plan's policy is not |
| `models` | the inventory the account exposes. An adapter does not fill `rated` — it knows the harness, not the catalog. A row the harness lists and declines to offer is carried with `hidden: true` in the availability snapshot (ADR-005), so the cache preserves what the harness lists; the resolver's inventory and runtime list filter it out, and `models` prints those filtered projections rather than the whole inventory |
| `windows` | normalised limit windows. A harness that exposes none reports none; the remaining limit is then unknown, never modelled. Since ADR-005 a window states `kind` (`session`, `weekly`, `monthly`), `lengthSec`, `usedPercent`, `resetAt` and an explicit `scope` — `null` for the whole account, `{ model, models? }` for one family, `{ pool: "auto", models }` or `{ pool: "api" }` for Cursor's two pools. A scope that covers models names them by id, so nothing infers a family from a display name |

**A probe must not block the event loop**, and that is a rule of the contract rather than a style. The preflight runs every adapter at once and bounds them with a timer beside their promises: a probe that holds the loop stops that timer from firing, stops its neighbours from making progress, and stops its own kill timer — the 15 s ceiling then becomes the sum of the blocking probes, and the mechanism meant to cap it cannot run while it is blocked. So no `spawnSync`, no synchronous host call, no busy wait. A synchronous return is still lawful and is what an immediate answer looks like: the rule is about holding the loop, not about returning a promise. `resolveToolBin` is the call this rule took out of the adapters — it is synchronous by contract and a host may start a process inside it, which no adapter could have fixed from its own side.

**The deadline is answered on, never waited past.** An adapter that kills its child when its deadline passes answers there and then, and lets go of the pipe and the child handle in the same breath. `close` fires when the last stdio pipe closes rather than when the child dies, so a process the harness left behind — a wrapper's `sleep`, any grandchild that inherited the pipe — keeps a probe that waits for `close` pending long past the kill, and an unread pipe holds the command open after the verdict was already written. Measured 2026-09-05 on all three adapters against a `#!/bin/sh` wrapper whose `sleep 5` held the pipe, with a 300 ms deadline: the verdict at ~305 ms, and the run held 5.2 s past it until the pipe was released.

An adapter that throws is `unknown` / `probe_failed`, and the thrown text is discarded rather than written: an adapter wrapping harness output in an error would otherwise put it on disk. An adapter with something to say answers with a verdict.

An adapter that answers outside the contract is `probe_failed` too, and the diagnosis names the field. All three closed lists are checked — the state, the reason and the source — plus a `checkedAt` that cannot be read; a reason is required for every state but `available`, which is the only one none of the eight codes accompanies. The written cache promises to validate against its schema, and a misspelt `quota-unknown` would break that promise from inside: the command would report success and leave a document nothing can read back. The offending value is quoted back only when it has the shape of a code, so the message can show a typo without becoming a second route for harness output.

Inside `models` and `windows` the check is by value and it drops the element, not the verdict: a blank model name, a `usedPercent` outside 0…100, a missing or unknown `kind`, a missing `lengthSec` or one of zero, a flag outside the closed list, a scope that is none of the three shapes. A window marked `estimate: "local-estimate"` may omit `usedPercent`; every other window still needs one. An adapter that garbles one row of an inventory still knows whether the account is logged in, and nothing here repairs a value — a number invented by the mechanism would validate while saying what no harness said. A `resetAt` that cannot be read becomes `null`, the schema's own word for unknown.

Two of those drops are ADR-005's and are worth their own sentence. A window with no length has no pace — `elapsedShare` cannot be computed from it — so an adapter that cannot state a length reports no window, which is already the rule for a harness that exposes none. And a garbled scope takes its window with it rather than becoming `null`: `null` is the claim "this binds the whole account", and widening a per-model weekly cap into an account-wide one would apply it to every tuple of that harness. The one scope that legitimately arrives incomplete is a model scope with no resolved ids — the adapter could not turn the harness's display name into catalog ids — and that window stays, is printed for a person, and binds nothing.

The tier is dropped to `null` rather than costing the verdict, for the same reason: nothing scores it, so losing it costs a line of output. The flag list is closed (`no-zdr` and `off-allowance`, in the snapshot schema's own enum) because an overlay may deny by a flag, and a name checked against nothing would let a typo ban silently nothing; the price is that a new mark a harness starts printing needs a release rather than a data change. `off-allowance` is also denied by the resolver when no overlay names it.

**The preflight** (`lib/model-routing/preflight.js`) runs every adapter at once under one total budget of 15 s (`PREFLIGHT_BUDGET_MS`). A harness that has not answered by then is `unknown` / `probe_timeout` and does not hold the command: the person waits once for the slowest harness, never three times in a row. The result is the availability snapshot, valid against `schemas/model-routing/snapshot.schema.json`.

The Codex and Cursor timeout fixtures require a descendant's readiness receipt
after a successful write to inherited stdout and before advancing the adapter's
deadline.

**It resolves the binaries first, once each, and the budget covers that too.** Every adapter's `tool` is resolved before the race — one call per binary name, so two harnesses naming one binary cost one resolve — and each probe is handed its answer. A host that has no `resolveToolBin`, or whose call throws, yields `null` for that harness, and the adapter says in its own words what a missing binary means. The resolve runs under the same deadline as the probes: when it is spent, no further binary is resolved and the harnesses that were never reached report `probe_timeout` saying the budget went on resolving — a slow harness and a slow host send a person to different places. A synchronous call cannot be interrupted, so a run may outlive its budget by the one resolve already in flight, and by no more.

What is asked, and what is taken from the cache:

| Run | Probed | Taken from the cache |
|---|---|---|
| plain | harnesses with no live entry | every live entry |
| `--refresh` | everything except a reset-less exhaustion | a reset-less exhaustion, which no probe can lift |
| `--dry-run` | nothing | every live entry; the rest is `unknown` / `stale_cache` |
| `--refresh --dry-run` | none | cache or unknown availability |

A routed lift also re-probes an exhaustion with a known future `resetAt`, even if the cache would otherwise hold it. A successful probe may reveal a plan upgrade before the reset. A failed probe leaves the held exhaustion in place; a reset-less exhaustion remains sticky until `--clear-exhausted`.

**The cache** (`lib/model-routing/cache.js`) sits at `host.routingPaths().cacheFile`, mode `0600`, written as a temporary neighbour and renamed over, with its directory created as needed. Entries are merged, never replaced wholesale: a late-start mark writes one harness without re-probing the others.

`writeEntries` drops an incoming harness name that fails the snapshot's `HARNESS_RE` (`^[a-z][a-z0-9-]{0,31}$`) instead of writing an invalid property key. Preflight names dropped keys once in a warning and still returns the probed snapshot; if every incoming key is dropped, no cache file is created. The cache boundary protects the document; it does not reject a malformed workspace declaration while reading it.

**A preflight cache write that fails is a warning, not a failed probe.** The probed snapshot is still returned and the warning names the cache file; the next command will probe again because nothing was persisted. A write explicitly requested by `clearExhausted` remains a refusal.

**The cache lock serializes concurrent writes.** The rename keeps a reader from ever seeing half a document, but it cannot make the read-merge-write one step: a `spawn` and a `models --refresh` in another terminal would both read the same document, both merge their own harness into it, and the second rename would win — the loser's entries gone and its harness re-probed next run. So a writer holds a lock file next to the cache (`<cacheFile>.lock`) across the read, the merge and the rename. `clearExhausted` takes the same lock. For a fresh lock, a writer waits up to 2 s before falling back to an unlocked write, which can lose a neighbour's entry.

If the lock disappears between a failed exclusive create and the age check, the writer retries the create within the same wait budget. It does not unlink the path: a different writer may already have acquired it. Preflight reports a write that falls through with `WITHOUT the lock`; the concurrent-writer fixture checks for that warning only after every child's stderr has closed.

A lock older than 15 s blocks cache writes. Age alone does not prove the owner is gone, and checking the file again does not make removal atomic: another writer can acquire the path between the check and removal. Promptobus leaves the lock and cache unchanged. Preflight still returns the probe's result and warns that it was not saved. Late-start exhaustion marks and explicit `--clear-exhausted` updates cannot be saved either. If the owner does not release the lock, stop all writers that use this cache, including background commands. Then remove only the `.lock` file named in the diagnostic and retry.

**A cache of another `schemaVersion` is discarded, never migrated** (ADR-005). The document version is 2 since the tier, the window `kind` and `scope`, and the `hidden` mark arrived; a file of any other version is read as a cache that holds nothing, so every harness reports `unknown` / `stale_cache` and the next run probes. The reason is what the file is: its shortest fact lives sixty seconds and its longest an hour, so a reader for the old shape would buy at most one hour of not asking and then be kept forever. It costs one entry that no TTL clears — a reset-less exhaustion — once, at the upgrade, and the next lift that hits the limit writes it again through the same hook. The message beside `stale_cache` says which of the two happened: a first run reads `no cache entry for this harness`, a discard reads `the cache was written by an older version (schemaVersion N) and was discarded`, because a person meeting the second in the words of the first would go looking for a bug that is not there.

**A preflight that probed nothing writes nothing.** It has learned no new availability fact. The returned snapshot has its own assembly time, while each cached inventory and window retains its measurement time; a cache write would only move the document stamp.

TTLs, as a cascade — the first line that matches an entry wins:

| Entry | Live until |
|---|---|
| `exhausted` with a `resetAt` | that reset |
| `exhausted` with no `resetAt` | `--clear-exhausted`, and nothing else. `--refresh` does not lift it, and such a harness is not even probed |
| `probe_timeout` or `probe_failed` | `checkedAt` + 5 min |
| carries `windows` | `checkedAt` + 60 s — an entry is only as fresh as the fastest fact inside it |
| anything else | `checkedAt` + 1 h — auth, model inventory and the tier, which changes about as often as a login does |

The file holds no prompt, no token, no email and no open account id. The mechanism is not a filter but the shape: a verdict is projected field by field onto the closed snapshot schema before it is written, so anything an adapter attached beside the declared fields never travels. v1 assumes one locally authenticated account per harness, so the file carries no account key at all; the schema keeps a `fingerprint` slot for the day that changes, and the rule that comes with it is that the key must be opaque and one-way.

Two library entry points sit behind the commands. `clearExhausted(host, harness)` is what `--clear-exhausted` calls: it drops a reset-less exhaustion and reports whether there was one, and it leaves an exhaustion that names its reset alone. `markExhausted(host, harness, { resetAt, reason })` is the late-start hook — a driver whose session failed to start on a limit calls it. Without `reason` the code is derived from the evidence the helper can see: `subscription_exhausted` with a reset, `manual_exhaustion` without one. `reason` is how a caller states evidence the helper cannot see, and there is one such case: a harness that says the limit resets and names the time in a person's words and a person's timezone ("resets at 3pm") is a subscription limit whose reset nothing may parse, so it is `subscription_exhausted` with `resetAt: null` — a pair the derivation cannot express. That is the reason the Claude driver's late-start mark carries when the refusal named a reset; a refusal that explained nothing carries `manual_exhaustion`. Both are sticky, because neither has a `resetAt`: with no reset the reason says who the limit belongs to, not when it comes back, and `--clear-exhausted` is the only door out of either. A `reason` outside the two codes falls back to the derivation rather than writing a code the snapshot schema does not have. Its `source` is `probe`, not `manual`, and the two words are about different things: the harness itself said so — it was asked to start and answered — while `manual` means a person typed it, which nothing in v1 does. The reason code is what carries "only a person clears this"; the source carries who learned it. The mark is per harness, not per tuple: the snapshot has no tuple dimension, and a limit is an account fact. A `dryRun` option makes every one of these writes a no-op.

### Catalog and overlays

The catalog file, the layer merge and the checks `models validate` prints. The operational half — what is in a row, how the layers combine, the canonical-priority convention, and the overlay file a person copies — is [guides/model-routing.md](../guides/model-routing.md).

For structured findings and cache-only routing readiness, import `routingDiagnosis` from `promptobus/integration` and call `await routingDiagnosis(host)`. For the CLI validation report and its command result, import `runPromptobus` from `promptobus/cli` and call `await runPromptobus(['models', 'validate'], { host })`. Both use the host's configured stack. There is no exported pure validator for an arbitrary in-memory layer.

`loadCatalog`, `validate` and `validateLayers` in `lib/model-routing/` are internal implementation details, not package entry points:

| Call | What it answers |
|---|---|
| `loadCatalog({ host, constraints })` | the merged tuple list and policy: the shipped catalog, then every overlay `host.routingPaths().overlays` names in that order, then the caller's constraints. A missing overlay file is normal; a present but unreadable one is a `GateError` |
| `validate({ host, constraints })` | `{ ok, errors, warnings, layers }` for the real stack. A broken file is a finding here, not a throw — this is the call a person makes when a file is broken |
| `validateLayers({ canonical, overlays, constraints, now })` | the same verdict for documents already in memory: `canonical` is `{ data }`, each overlay `{ id, path, present, data }` |

`--harness`, `--model` and `--effort` reach the merge as constraints and are carried through untouched — the resolver applies them. `--allow-payg` is the one constraint that changes policy at that layer, and it is opt-in: its absence does not undo an overlay that opted pay-as-you-go in.

Policy-block merges ignore a JSON `__proto__` key instead of assigning it to the merged object. This keeps the `weights`, `penalties`, `bonuses`, `qualityFloor`, `balance`, `nearLimit`, `caps` and `payg` blocks on `Object.prototype` and prevents an overlay from adding inherited policy fields; the same guard applies to the other policy blocks that merge keys individually.

`account.<harness>.capacity.<kind>` is a positive relative multiplier no greater than 1,000,000,000 for `session`, `weekly` or `monthly`. The bound keeps derived score and pace numbers finite. Remaining allowance and balance pace use it; a missing kind uses 1 and retains the prior estimate. The adapter tier names alone provide no numeric default. `models` shows the effective plan and capacity in text and JSON. `account.opencode.allowance.monthlyTokens` is a separate absolute allowance in tokens, with no default. It is not a capacity weight. OpenCode windows use 20 percent of it for the 5-hour window and 50 percent for the week. Until it is set, those windows show no used percentage.

`caps` merges harness by harness like `account` does: the highest layer that names a harness wins for that harness and leaves the others where they were. A harness it names that this CLI does not drive is an error rather than a warning, for the reason a misspelt `account` key is one — a ceiling on a name nothing recognises bounds nothing, and a person who wrote one believes their run is held to two participants when it is not.

**A ban is final from below, and a `deny` list accumulates.** [ADR-005](../adr/adr-005-ten-point-scale-absolute-bands-calibrate.md): a deny list of any selector kind is the union across every layer that states one. A ban written in any layer stands, no layer above it lifts one, and lifting one means editing the layer that wrote it.

```text
// user layer                        // workspace layer, above it
{ "deny": { "tuples": ["a"] } }      { "deny": { "tuples": ["b"] } }
// merged: deny.tuples = ["a", "b"] — both bans hold
```

Under the old rule the workspace layer's list replaced the user's, and `a` came back. That is the cost the first consumer measured: to make its own bans hold it had to sit above a person's file and erase that person's `deny.tuples` with it.

**An `allow` list intersects.** A tuple must be named by every allow list of that kind that any layer states, so one sentence covers both lists — *a layer's rule survives every layer above it* — which is the sentence the resolver already applies across selector kinds, with the layer as one more axis. Two layers narrowing different ways therefore intersect to nothing, and a file that says "allow" then admits no tuple at all; that case is checked rather than discovered, below. An intersection that came out empty is an allow list which admits nothing, and it is not the same document state as no allow list of that kind.

Neither list can be cleared: the overlay schema refuses `deny: {}` and `deny: { models: [] }` alike, and every denied name must exist in its selector vocabulary, so "deny nothing" cannot be written.

**Three more selectors**, additive and usable in `allow` and `deny`:

| Selector | What it names | Where it is applied |
|---|---|---|
| `flags` | a mark the availability snapshot carries on a model row — `no-zdr` and `off-allowance`. It is the one selector whose names are in no catalog, so they are checked against a closed list (`MODEL_FLAGS`, mirrored into the overlay schema's own enum and into the snapshot's). A new mark a harness starts printing needs a release rather than a data change. `off-allowance` is denied even when the overlay does not name it | after the inventory step of the resolver, because that is where the model row it reads arrives |
| `pools` | a Cursor billing pool, `cursor:auto` or `cursor:api`. `deny.pools: ["cursor:api"]` holds api models out of automatic selection; `--model` may explicitly name one and prints `pool-denied-named`. When no pool membership can be read, any pool deny holds out every Cursor candidate until a probe or retained membership supplies it | after the snapshot identifies the pool, before scoring |
| `byRole` | a nested rule block scoped to a catalog role or declared step — `deny: { byRole: { security: { harnesses: ["cursor"] } } }`. Routing `security` of kind `reads-diff` applies unscoped, `byRole.reviewer` and `byRole.security` rules together: denies union, allows intersect. `validate` refuses a name outside the host's declaration and the three catalog roles | wherever the rule it wraps is applied |

**Silence is not absence.** A harness that reports no inventory has no flags to match, so a flag deny excludes nothing there: a person who must never run outside zero-data-retention does not get that guarantee from a harness that lists no models, and the reference says so rather than appearing to. Read the other way, the same fact settles the allow half — `allow.flags` means "only models carrying this mark", and a tuple whose mark cannot be seen is not one of them, so it is excluded. A rule whose flag no model of the run carries raises the `flag-not-in-inventory` warning.

`validate` covers the shape of every layer, duplicate tuple ids, a harness no driver of this CLI drives, an effort outside that driver's `EFFORT_LEVELS`, weights that do not sum to 100, references to a tuple, model, harness or effort that does not exist, a flag outside the closed list, a `byRole` key outside the catalog roles and declared steps, a name that is both allowed and denied in one layer — which nobody writes on purpose — a rated row whose rating has nothing behind it, the host's pipeline declaration, each refused field a `pipeline-invalid` finding on the layer that holds it, and the host's own declaration: exactly one layer is writable whenever any layer is declared, reported here as a finding on the layer `host` rather than thrown, because a person whose host declares none would otherwise be told by `models validate` that their stack holds and by `models` that it does not. The layer list it prints marks the writable one. Three checks are ADR-005's, and every one of them names the layer that wrote each half. They are named by a `rule` field on the finding rather than by an error code of their own: `models validate` raises the code of its first finding, so a new value there would change what a consumer branching on `overlay-invalid` receives.
The `account` block is checked against the same harness vocabulary as the catalog and selectors. An answer for a harness this CLI does not drive is an error, not a display-only value that can remain in an overlay without affecting a command.

**A rating with nothing behind it is `catalog-invalid`.** ADR-005 rates from published results, and `evidence` grew the object form that carries the citation: `{ text, sources, interpolatedFrom, hypothesis }`, with the bare string still lawful for a row written before it. Each entry of `sources` names one rating and its `basis`, `version`, `agentHarness`, `provenance`, `figure`, `url` and `date` — [ADR-005](../adr/adr-005-ten-point-scale-absolute-bands-calibrate.md) requires the version and the agent harness of every figure and dropped `fieldSize`, because absolute bands read no field. For each of `quality`, `speed` and `quotaCost`, a row states one of three things and `validate` refuses a fourth: the rating is cited in `sources`; the row is `interpolatedFrom` a base row that cites it or names it as a hypothesis, which is why an `interpolatedFrom` naming no tuple is itself an error; or the rating is named in `hypothesis` because no figure can be cited for that model and effort rung. Naming a rating in both `sources` and `hypothesis` is an error too — it is one or the other.

For a figure without a stated effort on a ladder without `max`, citation also needs the exact model's harness default measured at a catalog rung ([guide § Re-rating a row](../guides/model-routing.md#re-rating-a-row)). `codex-gpt55-medium` cites Terminal-Bench 2.1 under Codex CLI at its measured `medium` default. `claude-sonnet-xhigh` keeps `quality` as a hypothesis: the SWE-bench Verified figure names no effort or harness, and the Claude Code 2.1.280 binary's baked Sonnet 5 default is `high`, not `xhigh`. `codex-mini-medium` also remains a hypothesis because Codex CLI 0.156.1 lists no exact `gpt-5.4-mini` model. `models validate` checks citation or hypothesis presence and their exclusivity; it does not verify the external page's effort or a harness default.

For a `quotaCost` promotion, each `sources` entry also carries `validUntil`, `listFigure` and `listBand`: the observed date and the list figure and band it replaces.

| Check | Kind | What it says |
|---|---|---|
| `allow-intersection-empty` | error, under `overlay-invalid` | the allow lists of one selector kind intersect to nothing across the layers that state one, so no tuple is admitted. Without this the symptom would be `candidates-empty` with no explanation |
| `deny-covers-allow` | error, under `overlay-invalid` | every name the intersected allow list admits is denied somewhere |
| `allow-shadowed-by-deny` | warning | a name allowed in one layer and denied in another. Under replacement this was the contradiction ADR-005 asked `validate` to refuse; under union it is lawful and deny wins, so it becomes a warning that sends the person to the file which took their allow list away |

`models validate` also prints the deny rules in force, each with the layer that wrote it and the sentence that only that layer can lift it — no allow list anywhere reaches a ban, because deny is applied after allow.

Its other warnings are `stale-rating` — a rating older than `STALE_RATING_DAYS` (90), never an exclusion — `ladder-indistinguishable`, and two of its own, `priority-duplicate` and `priority-not-canonical`, which check the canonical-priority convention the guide documents and never reach a decision. `promotion-expired` is validate-only: it names a `quotaCost` promotion whose last observed date passed, and never reaches a decision.

**The ratings are integers from 1 through 10, and both documents are on `schemaVersion` 2** ([ADR-005](../adr/adr-005-ten-point-scale-absolute-bands-calibrate.md)). A catalog on any other version is refused, as it always was. An overlay on version 1 is still read where it carries no `ratings` — a deny list, a strategy default, an account answer, a consumer's policy layer: none of those changed shape, so nobody has to edit a file whose meaning did not move. An overlay on version 1 that DOES carry a value on the rating scale is refused by the load and by `models validate` with the route to fix it, naming the keys it found: *rewrite `ratings` on the 1–10 scale and set `schemaVersion: 2`*. Three keys are on that scale — `ratings`, `qualityFloor` and `reviewerQualityFloor` — and the floors are the easy miss: `reviewerQualityFloor: 5` meant the top band of five and reads here as half way up ten, so a file read unchanged would lower a person's reviewer floor from the default of 9 to 5 in silence. Nothing is scaled for them: a 3 was a middle of five and is a low third of ten, and a value written on a replaced scale is indistinguishable from one written on the new one, so the document version is the only thing that can tell them apart.

**`ladder-indistinguishable` is a warning and never a removal.** Two rungs of one effort ladder can land on the same three ratings once the bands clamp, and both stay in the catalog: the effort is still a launchable choice, and a rung deleted because the coarse rating could not tell it from its neighbour would be a rung a person can no longer ask for. The warning names both ids so a maintainer can decide whether the ladder wants re-rating.

A finding carries `code`, the `layer` id it belongs to, `at` for the field, `message`, and `rule` where the check has a name of its own (the three above). `layer` is whoever wrote the key in question — the overlay that wrote that weight set, or the one that wrote the deny half of a pair, and `defaults` where none did. A merged list has as many writers as there are layers that stated one, so the merge records every allow and deny rule rather than one layer id per key. A decision warning requires `code` and `message`; optional `harness` and `usedPercent` carry the near-limit snapshot facts. Merged-catalog warnings contribute only their `code` and `message`.

**A merged-catalog warning names its layer too.** `priority-duplicate`, `priority-not-canonical` and `ladder-indistinguishable` are raised from tuple VALUES after the merge, and `layer` on each of them is the highest-precedence layer among the values that raised it — `catalog` when no overlay patched any of them. Layers apply in precedence order, so the last one to touch a value in the finding is the one that made it appear, which is the only question a reader puts to these three: *is this mine, or did it ship with the package?* The values each code reads are fixed: `priority-duplicate` reads the two canonical priorities; `priority-not-canonical` reads the priorities that set the order and the `quality` ratings that set the verdict; `ladder-indistinguishable` reads every rating of both rungs, and no overlay may patch `roles`, so a rung collision is attributable to the ratings alone. Provenance for these three is therefore defined and always present — never absent, and `catalog` rather than nothing when the shipped file is the answer. It comes from the same merge record the finding `layer` above comes from: `sources.ratings.<tupleId>.<rating>` and `sources.priority.<tupleId>`, which is what `mergeRouting` writes as each layer is applied. **`models validate` prints it** the way it prints a finding's, as `<code> · <layer>: <message>` — the question is asked at the command far more often than at the library call, and a warning that carried the answer only into a return value would not answer it. A warning with no layer keeps the plain `<code>: <message>` rather than a dangling separator.

### Claude Code: what its adapter asks

Implemented. The adapter is declared as `availability` on the Claude Code driver and lives in `lib/model-routing/adapter-claude.js`. One probe is one auth check, one local credential read and one HTTP GET — and no turn.

| Fact | Where it comes from |
|---|---|
| binary, version | the preflight's resolve of `claude`, handed over as `toolBin` — the adapter neither searches `PATH` nor resolves anything itself |
| auth | `claude auth status --json` |
| models | the driver's static dictionary: pinned ids, aliases and `DEFAULT_MODEL`, independent of version labels. This is not a live model listing or proof that a build accepts every id. Actual CLI/API unavailable-model errors remain authoritative. |
| tier | `claudeAiOauth.rateLimitTier` in the local credential record, read with no request at all — `{ name, source: "credentials" }`. Only when the record names none is `GET /api/oauth/profile` asked for `organization.rate_limit_tier`, and then the source is `probe` |
| remaining limit | `GET https://api.anthropic.com/api/oauth/usage`, the endpoint Claude Code's own `/usage` command reads (measured 2026-09-06 on 2.1.251) |

**The proven version is a measurement, not a floor.** `PROVEN_CLAUDE_VERSION` in `lib/driver-claude.ts` is 2.1.280 (2.1.263 before it, and 2.1.251 before that), and it is the version on which the warden's delivery by injection into a live session's messaging socket was last *observed to work*. It gates nothing: the driver does not refuse an older or a newer binary, and an injection a build silently stopped accepting costs a participant no message — it simply learns of one when it next calls `mailbox` itself. It was first proven by a spike on 2026-08-29 against 2.1.251 and re-proven on 2026-09-06 against 2.1.263 and on 2026-09-23 against 2.1.280. The number is there so that `promptobus status` and `doctor` can print `injection proven on claude <version>` and a "why does the participant not wake" hunt starts by comparing that against `claude --version`. `PROVEN_CURSOR_VERSION` and `PROVEN_CODEX_VERSION` also record provenance. Native harness version labels do not refuse a lift; actual command failures and the consumed Codex schema contract retain their checks.

**Re-proving it costs one lift and one message.** The check is a participant in a throwaway standalone workspace (`promptobus.json` with `{ "tools": ["claude"] }` and `PROMPTOBUS_HOME` inside it), a brief short enough to end its first turn, and then a bus message sent to it while `claude agents --json` shows its `status` as `idle`. The measured orchestrator side used `promptobus mcp` driven over stdio — `initialize`, then `promptobus_send` — with that `PROMPTOBUS_HOME` and without the messaging pair of the session running it. `promptobus send` is also a CLI command (`lib/cli.js`), but using MCP here fixed the test's server environment. The wake landed when the same record goes back to `busy`/`working` without anything else touching the session, and the participant's own reply arrives in the orchestrator mailbox. On 2.1.263, measured 2026-09-06: session `b1e3fc2c`, message out at 07:56:26.508Z, reply in at 07:56:32.744Z — 6.2 s — and the `agents --json` record form was unchanged (`pid, cwd, kind, startedAt, sessionId, name, id, status, state`). On 2.1.280, measured 2026-09-23 with `--model opus --effort low`: session `a6ef0a35`, message out at 21:37:25.070Z, the warden's knock at 21:37:25.190Z, the record back on `busy` at 21:37:25.814Z, reply in at 21:37:31.276Z — 6.2 s again. The record carries the same nine fields, and `startedAt` is a number of epoch milliseconds, which nothing on the Claude path reads. One value differs from what the recipe used to wait for: after the first turn the record read `status: "idle"` with `state: "working"`, and only after the reply turn `idle`/`done` — so the recipe keys on `status`. The throwaway's `done` appends one record to the person's own `telemetry.jsonl`, because that file sits beside the host's availability cache rather than under `PROMPTOBUS_HOME` ([Participant telemetry](#participant-telemetry)).

**Nothing runs `claude` with a bare word.** An unrecognised word after the binary name is not an unknown subcommand — it is taken as a PROMPT and starts a turn on the person's plan. So the argv is a subcommand `claude --help` lists with flags that subcommand's own `--help` lists, and the suite pins it whole.

**The inventory is not a listing.** On `claude` 2.1.263 the binary still publishes no model list at all: no `models` subcommand and no `--list-models` (`claude --list-models` → `error: unknown option`, exit 1). So the inventory is the driver's dictionary — `MODEL_IDS`, `MODEL_ALIASES` and `DEFAULT_MODEL`, independent of version labels — handed to the adapter by the driver as `inventoryFor` rather than imported back out of it, because a module of the mechanism reaching into a driver is the crossing the adapter-boundary gate refuses. This adapter imports no driver module at all — the dependency runs one way, `driver-claude.js` → `adapter-claude.js` — so it passes that gate on its own and is deliberately absent from the gate's `DRIVER_OWN` exemption list: an exemption a file does not need would hide the crossing the list exists to catch. It is in `DRIVER_PRIVATE` instead, which is the other half of the same rule — the driver may import it, and nothing else in `lib/**` may. A name in that list the catalog does not rate is not a mistake: it becomes an unrated runtime row, which is what the aliases are.

**The help sentence and the baked alias block answer different questions.** `MODEL_ALIASES` starts with the aliases in `claude --help`, because that is the human-facing set the harness tells a person to type; the baked `aliases` block also contains resolver entries that help omits. An alias beyond the help sentence passes two gates: it is in the baked `aliases` block of the proven binary version, and its full id passes a one-turn liftoff on this account while the catalog rates that id. On 2.1.263 it maps `haiku` to `claude-haiku-4-5`, and the one-turn check `claude -p --model claude-haiku-4-5 --max-turns 1 'reply with the single word ok'` returned `ok` on 2026-09-09, so the driver carries this one proven alias beside its full id. The same check refused `claude-mythos-5-1`, and that family has no baked alias, so neither the id nor an alias for it enters the inventory. The baked block is evidence for this explicit, rated exception, not an unreviewed replacement for the help sentence.

**On 2.1.280 the other three aliases were re-read, and only `opus` moved.** The help sentence still names `fable`, `opus` and `sonnet`, and there is still no `models` subcommand. The baked `aliases` block reads `sonnet:{default:"claude-sonnet-5",…}`, `haiku:{default:"claude-haiku-4-5"}` and `fable:{default:"claude-fable-5-1",per_provider:{gateway:"claude-fable-5"}}`. `latest_per_family` reads `{fable:"claude-fable-5-1",opus:"claude-opus-5-5",sonnet:"claude-sonnet-5",haiku:"claude-haiku-4-5"}` and `alias_migration` is still `{}`. The second table this build carries, `provider_alias_targets`, agrees on `fable` and `sonnet` and differs on `haiku`, where it names `claude-haiku-4-5-20251001`. Where all three tables agree the read settles it, so `fable` and `sonnet` were not run. `haiku` got one turn, `claude -p --model haiku --max-turns 1 --output-format json 'reply with the single word ok'`, on 2026-09-23. It answered `ok`, and both its `modelUsage` and its transcript name `claude-haiku-4-5-20251001`. That is the API's dated name for the model, not a second target. The 2026-09-09 full-id check on 2.1.263, `--model claude-haiku-4-5`, left the same dated name in its transcript. So `MODEL_ALIAS_IDS` keeps `haiku` → `claude-haiku-4-5`, the id the catalog rates, and `fable` → `claude-fable-5-1` and `sonnet` → `claude-sonnet-5` as they were. That the two spellings name one model is read from those two transcripts, not from a request log.

**The rated names are full ids, and the aliases are not.** `--model` takes either — its help says "an alias for the latest model … or a model's full name (e.g. 'claude-fable-5')" — but an alias names whatever the vendor points it at today, so a catalog row keyed on one keeps its ratings and its `assessedAt` through a re-point and starts describing a model nobody assessed, with nothing going red. The rated rows therefore name full ids (`MODEL_IDS`), the suite pins every Claude row against that set, and the hazard is written for a person in [guides/model-routing.md](../guides/model-routing.md). `claude-fable-5`, `claude-fable-5-1` and `claude-opus-5-5` are in both the rated rows and `MODEL_IDS`; `claude-haiku-4-5` joined after the one-turn check and now has its own worker ladder, while `claude-mythos-5-1` remains unrated because that check refused it. Rating an id the inventory did not carry would have excluded every row as `model-not-in-inventory`. The lift is untouched: an alias is as lawful at `--model` as it ever was, and `DEFAULT_MODEL` is still one.

**What a lagging proven binary costs: the best model of the family is not routable.** This is the concrete harm a lagging proven binary caused, and it is worth naming because nothing about it goes red. Between 2.1.257 — where the binary's own changelog records `claude-fable-5-1` arriving *and becoming the default Fable model* — and the day this driver was re-proven, `PROVEN_CLAUDE_VERSION` sat on 2.1.251, whose baked table still said `fable:{default:"claude-fable-5"}`. `MODEL_IDS` was read off that table, so the successor was in no inventory; a catalog row for it would have been excluded as `model-not-in-inventory`; and with no row, the resolver could not pick it. `promptobus spawn --model claude-fable-5-1` was never refused — the driver passes `--model` through verbatim, and the newer binary on `PATH` would have started it — but no routed pick could ever land there. The lag is therefore not a broken lift; it is a silently smaller candidate set, in which the top model of the top family is missing and the run picks the second-best while reporting success.

**Both Fable ids are in the list, and both carry rated rows — a read rather than a courtesy.** On 2.1.263 the baked table holds `claude-fable-5` and `claude-fable-5-1` as separate first-party rows of `family:"fable"` (`display_name` "Fable 5" and "Fable 5.1", knowledge cutoffs January 2026 and June 2026), both appear in the binary's own array of ids it accepts, and Fable 5.1's row names `fallback_3p:"claude-fable-5"` — the vendor's own statement that the predecessor is still served. What moved is only the alias: `fable:{default:"claude-fable-5-1",per_provider:{gateway:"claude-fable-5"}}` and `latest_per_family.fable:"claude-fable-5-1"`, with `alias_migration` still `{}` — the binary rewrites no id, so the predecessor still means itself. A predecessor leaves `MODEL_IDS` and the catalog when the vendor stops serving the model, which is a fact to be read out of that table, not inferred from the alias having moved.

**Fable 5.1's `quality` remains a stated hypothesis under the successor rule.** The Terminal-Bench 4.0 anchor pair is dated 2026-09-09 and keyed to Claude Code: 40 % → 1 and 60 % → 10, derived from the [public leaderboard](https://snorkel.ai/leaderboard/terminal-bench-4-0/)'s GLM-5.3 row at 41.8 % ±3.2 (released 2026-08-14) and Fable 5.1 row at 57.9 % ±3.8 (released 2026-09-01). Fable 5.1's 57.9 % figure would band quality 9 under that pair, but the figure uses a different source from Fable 5's SWE-bench rating and cannot demote a successor that beats its predecessor on every published head-to-head, so `claude-fable-51-xhigh` keeps quality 10 as a hypothesis and records the figure and band as supporting evidence; its high and max rows follow the effort-ladder rule. `speed` cites Artificial Analysis at 70 tokens/s → band 2, and `quotaCost` cites Anthropic's own launch page, $10 in / $50 out → blended $30 → band 10; the cache-read cut to $0.25 is real and the blended `(input + output) / 2` rule does not read it. The same Artificial Analysis read also turned Fable 5's `speed` from a hypothesis into a citation at 72 tokens/s, in the same band 2 it already held.

**Opus 5.5 is in the list, and the `opus` alias follows the proven binary to it.** The installed `claude` reached 2.1.280 on 2026-09-23, and its baked table — read offline, no paid turn — holds `claude-opus-5-5` as a first-party row of `family:"opus"` (`display_name` "Opus 5.5", knowledge cutoff June 2026, `fallback_3p:"claude-opus-5"`, `pricing:"tier_4_20_cache_read_0_20"`), lists it beside `claude-opus-5` in its array of accepted ids, and points the alias at it: `aliases.opus:{default:"claude-opus-5-5",per_provider:{bedrock:"claude-opus-5-5",vertex:"claude-opus-5-5",foundry:"claude-opus-4-6",mantle:"claude-opus-5-5",anthropic_aws:"claude-opus-5-5",gateway:"claude-opus-4-7"}}` and `latest_per_family.opus:"claude-opus-5-5"`, with `alias_migration` still `{}`. So the id is in `MODEL_IDS` and the catalog, the `Opus` scope names both ids, and the predecessor keeps its rows because the binary still takes it. The same binary also carries a second table, absent from 2.1.263, that the offline read cannot rank against the first: `provider_alias_targets.opus:{default:"claude-opus-5",…}`. So the alias moved on the live lift rather than on the read — the re-proof participant above, lifted with `--model opus`, names `claude-opus-5-5` as the model of every turn in its transcript. `MODEL_ALIAS_IDS.opus` is therefore `claude-opus-5-5`, and `models calibrate` books a `--model opus` run to Opus 5.5's rows.

**Historical model refusals remain evidence, not admission rules.** 2.1.263 carries no `claude-opus-5-5` at all (`grep -a -c` over the binary: 0), and a one-turn check on it on 2026-09-23 — `claude -p --model claude-opus-5-5 --max-turns 1 --output-format json 'reply with the single word ok'` — exited 1 with `API Error: 400 Claude Code 2.1.263 does not support this model; version 2.1.280 or newer is required. Run 'claude update', …`, and its `modelUsage` was empty: no tokens were spent. The driver now reports the same static dictionary for every version label; an actual unavailable-model error still refuses the launch. Version discovery remains telemetry: real preflight/lift can ask `readToolVersion` once when the host omitted it, while `--dry-run` does not. An absent or unparseable label never filters the dictionary.

**`claude auth status --json`** is the whole auth check, and it is the one non-interactive check the binary offers today (measured 2026-09-05 on 2.1.251: three runs at 0.86 / 1.17 / 1.36 s, exit 0, one JSON object). Its keys are `loggedIn`, `authMethod`, `apiProvider`, `analyticsDisabled`, `projectsDirectory`, `email`, `orgId`, `orgName`, `subscriptionType`. Exactly one of them is read — the `loggedIn` boolean. Three of the rest are an email address and an open account id, which the cache promises never to hold, so they stop at the adapter and the suite greps the written snapshot for them.

**Where the credential is read from, and what is taken out of it.** On macOS it is a keychain generic password — service `Claude Code-credentials`, account the OS user — read with `/usr/bin/security find-generic-password -s 'Claude Code-credentials' -w`. The path is absolute rather than resolved through `PATH`: every other binary this package runs is the host's to resolve, and this one is a platform tool being handed a request for a token. Everywhere else the record is the file `~/.claude/.credentials.json`, read if it is there. The Linux path is not measured — the spike of 2026-09-06 ran on macOS, the file's shape is the same JSON by Claude Code's own documentation, and that is the whole of the evidence for it.

The record's `claudeAiOauth` block carries `accessToken`, `refreshToken`, `expiresAt`, `scopes`, `subscriptionType` and `rateLimitTier`. Three fields are read and no fourth: the access token, the expiry and the tier. `refreshToken` is never parsed out at all, so it cannot travel by accident, and the token that is read reaches exactly one place — the `Authorization` header of the GET below. It is in no verdict, no message and no cache file, and the suite greps both the verdict and the written snapshot for it.

**The adapter never calls the refresh endpoint.** A refresh rotates the credentials Claude Code itself is holding, so a preflight that did it would sign a person out of the session they are working in. A token past its `expiresAt` is reported, not repaired: `unknown` / `quota_unknown` with the tier still on the harness, because the tier was read offline and an expired token does not unknow it.

**The call, and how the answer becomes windows.** `GET /api/oauth/usage` with `Authorization: Bearer <access token>`, `anthropic-beta: oauth-2025-04-20` and `Accept: application/json`. The answer's `limits[]` is the only part read — the top-level `five_hour` and `seven_day` objects duplicate two of its rows, and neighbouring keys with odd names are experiments. Three row kinds are placed and the rest are left out:

| Row | Window |
|---|---|
| `kind: "session"` | `{ id: "session", kind: "session", lengthSec: 18000, scope: null }` |
| `kind: "weekly_all"` | `{ id: "weekly", kind: "weekly", lengthSec: 604800, scope: null }` |
| `kind: "weekly_scoped"` | `{ id: "weekly-<display name>", kind: "weekly", lengthSec: 604800, scope: { model, models? } }` |

`usedPercent` is the row's `percent`, capped at 100; `resetAt` is `resets_at` normalised to the snapshot's UTC-with-milliseconds form. The lengths are the kinds' own and the payload states neither, which is why they are written in the adapter once — ADR-005 requires `lengthSec` on every window, and an adapter that cannot state a length reports no window.

A `weekly_scoped` row names its model by display name, and the adapter resolves that name into ids — `scope.models` — because the resolver matches by exact id and infers no family. The table is the driver's (`MODEL_SCOPE_IDS` in `lib/driver-claude.ts`) and reaches the adapter as an argument, beside the inventory and for the same reason: it is one more reading of the dictionary the driver owns, and a copy inside the adapter would go on naming an id nobody points at after a repin — silently, because a scope resolving to a stale id binds no row and prints no complaint. The suite checks the two halves against each other.

Today it maps `Fable` → `claude-fable-5-1`, `claude-fable-5`; `Opus` → `claude-opus-5-5`, `claude-opus-5`; `Sonnet` → `claude-sonnet-5`; `Haiku` → `claude-haiku-4-5`. A scope names a family, not a model, and that is why the `Fable` entry carries two ids: the harness prints one "Fable" row and the weekly window behind it is spent by every model of the family, so a table naming only the id the alias currently points at would leave a tuple on the predecessor bound by no window — which the resolver reads as "no limit known" rather than as the shared limit it is actually spending.

**A name the table does not carry arrives with no `models`**: the window stays in the snapshot, is printed for a person, and binds nothing (ADR-005).

**`is_active` on a row does not become a window field, and that is not an oversight.** It marks the limit that binds right now, which is a question the snapshot does not ask an adapter: every window is carried. ADR-005 takes `remaining` as the largest `usedPercent` over the applicable windows and names the binding window per candidate tuple. A flag saying which row binds the account as a whole would be a second, coarser answer to a question two consumers already answer per tuple.

It is read in one place, and there it is the whole difference: a row at 100 % that the harness marks `is_active: false` does not exhaust the account. The limit is not being enforced, and reading it as `exhausted` would take every Claude tuple out of routing on a number nothing is applying. `locked_reason` is not qualified by the flag — it is a state rather than a moment, and an inactive locked row is still locked.

The verdict, by what was found:

| Found | Verdict |
|---|---|
| no binary | `unavailable` / `binary_missing` |
| `loggedIn: false` | `unavailable` / `not_authenticated` |
| the auth answer cannot be read — an older build with no `auth` subcommand, a moved shape, empty output | `unknown` / `quota_unknown`, and the message says auth could not be verified |
| the auth check was killed by the adapter's own deadline, or `ETIMEDOUT` | `unknown` / `probe_timeout` |
| the auth check was killed by a signal the adapter did not send | `unknown` / `probe_failed`, naming the signal |
| the auth check would not run at all | `unknown` / `probe_failed` |
| logged in, no credential record — the keychain refused, the item is absent, the file is absent | `unknown` / `quota_unknown`, with `version` and `models`, and no tier |
| logged in, the stored token is past `expiresAt` | `unknown` / `quota_unknown`, with the tier; no request is made |
| the usage endpoint answered 401 or 403 | `unavailable` / `not_authenticated` — the binary says logged in and the endpoint refuses the credentials it holds |
| the usage endpoint did not answer inside the budget | `unknown` / `probe_timeout` |
| the usage endpoint could not be reached at all | `unknown` / `probe_failed` |
| the usage endpoint answered any other status, or a body that is not JSON | `unknown` / `quota_unknown`, with the tier |
| the usage endpoint answered 200 and named no row this adapter places | `unknown` / `quota_unknown`, with the tier |
| a `session` or `weekly_all` row at 100 % that is not marked `is_active: false`, or one carrying `locked_reason`, with a `resets_at` | `exhausted` / `subscription_exhausted`, carrying that reset — the entry expires by itself when it comes |
| the same row without a `resets_at` — the likeliest shape of a `locked_reason` | `exhausted` / `subscription_exhausted` with `resetAt: null`, which is sticky: neither time nor a later probe lifts it, and the message says so and names `promptobus models --clear-exhausted claude` |
| 200 with windows | `available`, reason `null`, with `version`, `models`, `tier` and `windows` |

**`available` means auth, model and limit are confirmed.** A usage response that places at least one window returns that state with reason `null` (`lib/model-routing/adapter-claude.js`). An adapter that cannot obtain a limit answers `unknown` rather than modelling a value. The spike of 2026-09-06 showed this harness does expose a remaining limit; every branch above where the limit could not be read is still `unknown` / `quota_unknown` with no `windows`, which the resolver penalises with `unknown-availability` (−10, the limit counted as a neutral 50 %) and reports as the `unknown-remaining` warning — never a block. An unreadable answer is not `not_authenticated`: a guessed logout would take every tuple of the harness out of routing on no evidence.

**A spent model scope does not exhaust the harness.** `exhausted` is a statement about the account — it takes every tuple on it out of routing — and a `weekly_scoped` row at 100 % says one model family is spent while the rest of the account runs. That fact travels as the window's own `usedPercent`, which is where the resolver reads it per tuple as the binding window (ADR-005). Only a `session` or `weekly_all` row spends the harness.

**The two calls that leave the process are parameters, not imports.** `claudeAvailability(inventoryOf, scopeIds, deps)` defaults them to the live keychain read and the live `fetch`, and the driver declares the adapter with its two dictionaries and no `deps` at all; the suite hands in its own, so no test asks a developer's keychain for a token or reaches api.anthropic.com. The seam is the one the harness binaries already use — the Codex adapter takes its launch context the same way. A live run may show the system's keychain-permission dialog once, the first time a process that is not Claude Code asks for that item; the answer is the person's to give and this package cannot pre-empt it.

`timeoutMs` is what is left of the preflight budget once the binaries are resolved, and the adapter takes its deadline from it on its first line. The resolve itself is no longer this adapter's: the workspace host runs `--version` inside `resolveToolBin` with a ceiling of its own, and that call is synchronous, so it is made once by the preflight, outside the race.

**The auth check is spawned asynchronously**, and that is a requirement rather than a style — the contract's "a probe must not block the event loop", from this adapter's side. The adapter kills its own child when its deadline passes, and only that kill is `probe_timeout`: a signal it did not send is `probe_failed` naming the signal, because a harness that dies on every probe must not hide behind a code that reads as "the machine was busy".

**The late-start hook.** A lift that fails on a spent limit is classified by the driver's own `LIMIT_DETAIL` pattern — the same one that reads a live session's stall, because a limit refusal reads alike whether the session wrote it after a turn or the binary wrote it instead of starting. The reset phrase is checked independently of that limit gate: when the refusal says the limit resets, the exhaustion is the subscription's, `subscription_exhausted`, even if an earlier `hit your ... limit` phrase also appears; a refusal that explains nothing is `manual_exhaustion`.

**Both are written with `resetAt: null`, and both are therefore sticky.** No reset time is parsed out of that text — the harness names one in a person's words and a person's timezone ("resets 3pm"), and a timestamp read out of that would be invented rather than measured. An exhaustion that expires at a made-up moment is worse than one that waits for a person: it lifts itself, and nobody learns the account was out. So `--clear-exhausted` is the only door for both, which is what the reason codes above mean by it, and `subscription_exhausted` here names the limit's owner rather than a known reset.

The mark goes through `markExhausted` with its reason stated rather than derived: the helper's own derivation reads `resetAt` alone and could not say "the subscription named a reset this driver refuses to parse". One fact, one door into the cache.

**The lift refusal names the mark.** A mark nothing announced would leave a person with a state they never saw: the file is not one anybody opens by habit, and neither time nor a later probe lifts this entry. The hook returns a line, and the lift appends it: the harness, the cache file it was written to, that the mark does not lift itself, and the two ways out — `promptobus models --clear-exhausted claude`, or deleting the entry by hand. The hook is handed down to the launcher rather than called by a caller catching the refusal: the lift ends the process, and past that line there is nobody left to classify anything. A cache write that fails adds no line and is otherwise swallowed — the person is about to read why their participant did not start, and that diagnosis must not be lost to it.

The driver-supplied inventory function follows the same rule:

<!-- quote:../guides/model-routing.md -->
`inventoryOf` returns the driver's static dictionary when the account is logged
in: full ids, aliases and the default model, independent of the binary's version
label. The adapter passes the resolved version as an argument, but the shipped
dictionary does not filter on it. Actual CLI/API unavailable-model errors remain
authoritative. The driver supplies the function so the lift and probe read one
dictionary.
<!-- /quote -->

### Codex availability

The Codex adapter (`lib/model-routing/adapter-codex.ts`, carried by the driver as `availability`). It opens a fresh `codex app-server --stdio` under the same isolated environment a lift uses (`sessionEnv`, which drops `CODEX_HOME`), sends `initialize`, asks two questions, and kills the process. **It never sends `thread/start` and never starts a turn** — a preflight that cost a thread would cost what it exists to save, and the suite asserts the stub's thread directory is still empty after every probe.

Codex gates a lift on the limit twice, and the two gates are meant to stay two. This one asks about the ACCOUNT before a harness is chosen; the refusal in `lib/codex-session.ts` still stands where it always did, inside the lift. The `initialize` handshake is shared: the holder and this probe use one request builder, unlike the separate rate-limit requests each path sends for its own gate. What they share there is the reading of the protocol — `rateLimitReached` and `listedModels` — not a copy of it.

**Where the limit comes from.** `account/rateLimits/read` is a request that answers at once, with no thread. Measured on codex-cli 0.146.0: the `account/rateLimits/updated` notification the lift waits for does not arrive after `initialize` alone — waits of 10 s and 30 s on a live account saw only `remoteControl/status/changed` — so a probe built on the notification alone would report no window, ever. On codex-cli 0.156.1 the lift's own three-second wait saw none either (one worker, 2026-09-25); the notification arrived about nine seconds later, during the turn. The bounded wait for the notification is kept as the path for a binary that does not have the request: an error saying serde's `unknown variant` is a missing method and sends the probe there, and every other refusal of that call is the one a logged-out account gives.

When that fallback notification arrives, the holder's debug journal writes `debug event account/rateLimits/updated payload=<full JSON>` rather than reducing it to one `usedPercent` field. The session record also keeps the latest payload as `rateLimits`; the journal is the readable per-notification evidence and the record is the latest-state view. On codex-cli 0.164.0, a live worker turn produced a notification with nested `rateLimits.primary.windowDurationMins: 10080` and numeric `resetsAt`; [the captured payload](../../test/fixtures/codex-app-server/0.164.0/README.md) records every field. This binary also supports `account/rateLimits/read`, so the missing-method fallback itself remains unmeasured.

**What it never asks.** `getAuthStatus` would be a crisper auth signal and answers `{ authMethod, authToken, requiresOpenaiAuth }` — it hands back a token, and `message` is the one free-text field of this module that reaches disk. `account/read` answers the account e-mail beside the plan. Neither is called, and neither should be added.

That is why the tier is read where it is. `account/read` would name `planType`, and the same field is already inside the answer to `account/rateLimits/read`, which this probe makes anyway. So the tier comes off the call already being made, and the call that would hand over an address is still not made at all: one fewer request, and one fewer thing that could put an identity in front of the module whose job is to keep one off the disk.

**Stderr is not a channel.** app-server writes ``ERROR codex_models_manager::cache: failed to load models cache: missing field `base_instructions` `` on a perfectly healthy start and answers everything correctly afterwards. The child is given no stderr pipe at all, so there is nothing to misread.

What the answers become:

| What app-server said | Verdict |
|---|---|
| the preflight resolved no `codex` binary — the host has no `resolveToolBin`, or its call threw | `unknown` / `probe_failed` |
| the host says there is no such binary | `unavailable` / `binary_missing` |
| the host says there is one and app-server does not start | `unknown` / `probe_failed` — the shipped standalone host answers `{ ok: true }` for any name, so a machine without `codex` arrives here rather than at `binary_missing` |
| the limit read refuses, and not for a missing method | `unavailable` / `not_authenticated` |
| a snapshot with `rateLimitReached` — a named `rateLimitReachedType`, or a window at 100 % | `exhausted` / `subscription_exhausted`, `resetAt` from the window that was reached |
| a snapshot with room left | `available`, with `windows` and `models` |
| no snapshot from the request and none from the notification | `unknown` / `quota_unknown` — "no notification" has never been a refusal, and `unknown` is penalised by the resolver rather than blocking |
| app-server did not answer inside the budget | `unknown` / `probe_timeout` |
| app-server exited, refused `initialize`, lost the channel, or the probe itself broke | `unknown` / `probe_failed`, each with its own wording — a budget that ran out and a pipe that died ask a person for different things |

**Windows** are `primary` and `secondary`, under the names the payload gives them: `usedPercent` as it stands, `lengthSec` from `windowDurationMins` × 60 (or an explicit `lengthSec` when minutes are absent), and `resetAt` from `resetsAt` — unix seconds in the request and the live 0.164.0 notification, an ISO string in the historical notification stand-in, and `null` when it is neither. A snapshot that names no window but carries the numbers at its own top level is ONE window and it is `primary` — `rateLimitReached` counts the snapshot itself among the windows it checks and `rateLimitNote` reads `snap.usedPercent`. A `resetsAt` outside the range a timestamp can have (milliseconds handed over where seconds were meant) is `null` rather than a value divided by a thousand. The range check and the formatting are shared with the other two adapters (`stampAtMs` in `lib/model-routing/cache.js`); the UNIT stays here, because that is where the evidence for it is.

`kind` follows duration: seven days or longer is `weekly`, and a shorter positive duration is `session`, regardless of whether the id is `primary` or `secondary`. The slot name supplies a fallback kind only when duration is absent; the window is then left out because ADR-005 requires a length for pace. Neither kind binds a model, so `scope` is `null` — the account.

**What the account says about itself beside its windows**, all of it informational — nothing scores it and nothing acts on it:

| Field | Where it comes from | What is carried |
|---|---|---|
| `tier` | `planType`, inside the limits answer | `{ name: planType, source: "probe" }` — `source` is one of ADR-005's four, not the name of a method |
| `credits` | `credits { hasCredits, unlimited, balance }` | two booleans, `{ available, unlimited }`. The balance is read and never carried: an account with credits and no flag still has them, and a count is a fact about the account rather than about the plan |
| `resetCredits` | `rateLimitResetCredits.availableCount`, at the top level of the answer rather than inside `rateLimits` | `{ available: <count> }` — the "Full reset (Weekly + 5 hr)" credits a person may spend by hand. The adapter never spends one: ADR-005 puts that among the things not in v1, being money-adjacent and a person's decision |
| `spendControlReached` | the same snapshot | the boolean, and the message names it only when it is true — "the spend control is not at its ceiling" is not news |

The reset-credit count is in the verdict message as well as in the field, and the exhausted branch carries all four: an account with two unused resets beside a spent window is exactly where a person wants to be told.

All four are read from whatever carried the snapshot. The notification stand-in has `planType` but no `credits` or `rateLimitResetCredits`; the live 0.164.0 notification carried `credits` inside `rateLimits` but no reset-credit count. Fields omitted by a particular payload stay absent from that reading. The missing-method fallback is still unmeasured on a binary without `account/rateLimits/read`.

**Models** come from `model/list`, which answers after `initialize` alone. The ones app-server marks `hidden` are kept, with `hidden: true` on them (ADR-005) — they used to be dropped. The reasoning for dropping them is applied one floor down: the resolver's inventory is the rows *without* the mark, so a tuple naming a hidden model still comes out as `model-not-in-inventory` and needs no code of its own. This preserves snapshot fidelity — the cache records what the harness lists while the resolver filters hidden rows before candidate and runtime projections; `promptobus models` does not show the whole model inventory, and `models validate` does not inspect availability snapshots or model rows. Catalog membership is therefore not a promise that every home exposes the model: a tuple absent from a home's inventory, or present but hidden, still renders as `model-not-in-inventory` ([guides/model-routing.md](../guides/model-routing.md#the-catalog-file) § The catalog file).

A separate binary measurement is not the resolver inventory. Three observations
from `env -u CODEX_HOME /opt/homebrew/bin/codex debug models` on codex-cli 0.146.0
were recorded on 2026-09-12: at `2026-09-12T19:01:00.142+03:00`, 8 rows
(list `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`, `gpt-5.5`, `gpt-5.2`;
hide `gpt-5.4`, `gpt-5.4-mini`, `codex-auto-review`); at
`2026-09-12T19:02:26+03:00`, 7 rows (list `gpt-5.6-sol`, `gpt-5.6-terra`,
`gpt-5.6-luna`, `gpt-5.5`, `gpt-5.3-codex-spark`; hide `gpt-reserve`,
`codex-auto-review`); and at `2026-09-12T19:02:51+03:00`, 8 rows (the first
list/hide set). The first time is the recorded observation time; its exact
command timestamp was not captured. Thus `debug models` is unstable between
calls and cannot serve as a stable inventory. On codex-cli 0.156.1 the listing
held still: on 2026-09-23 four calls, two with `CODEX_HOME` unset and two in a
participant home, returned byte-identical nine-row payloads
([guides/model-routing.md](../guides/model-routing.md) § The catalog file), and on
2026-09-25 four more calls in the same two kinds of home returned that payload again,
byte for byte. One build's stable answer does not make the listing an inventory.

The resolver consumes the Codex entry at `host.routingPaths().cacheFile`,
not that debug output. The measured cache path on the host used for this observation was
`~/.agents/model-routing/cache.json`; the package contract is the host-resolved path. The measured snapshot has
`takenAt=2026-09-12T16:02:19.941Z`, five model rows
(`gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`, `gpt-5.5`,
`gpt-5.3-codex-spark`), no `hidden` field, and no `gpt-5.4-mini`. The latter is
therefore excluded as `model-not-in-inventory` because it is absent from the
snapshot, not because it is hidden. On 0.146.0, `model/list` and `debug models` differ in
content, not only format; because this live cache has no hidden row, hidden-row
retention is not live-verified. The side-by-side `model/list` under the owner's and a
participant's `CODEX_HOME` was taken on codex-cli 0.156.1 on 2026-09-25, with no turn: the
two payloads were byte-identical, seven rows (`gpt-6-astra`, marked `isDefault`,
`gpt-6-sol`, `gpt-6-luna`, `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`, `gpt-5.5`),
none of them `hidden`. No model is hidden in one home and visible in the other, so the
holder attempt such a model would call for has no candidate on this build. The two rows
`debug models` marks `hide` — `gpt-reserve` and `codex-auto-review` — come back from
`model/list` only when it is asked with `includeHidden: true`, and then with `hidden: true`.
The adapter's preflight and the holder's start-path check both now ask with `includeHidden: true`, so on this build a hidden row reaches the snapshot and a lift naming
`gpt-reserve` or `codex-auto-review` is no longer refused for being absent from an unhidden
listing; whether a turn then runs on a hidden model is not measured. `models
validate` stays offline because it has no participant home to inspect.


No `flags` are attached — Codex prints no mark on a listed model that means anything to a policy. A `model/list` that refuses costs the inventory and nothing else; the limit verdict still stands. An adapter publishes what the account exposes, and matching that against a named model is the resolver's question and the lift's refusal, not the preflight's — which is why the snapshot vocabulary has no code for it at all.

**What the rows carry and this package does not.** `model/list` also answers `supportedReasoningEfforts` per row — `ultra` above `max` on the sol and terra families — and `additionalSpeedTiers: ["fast"]` beside `serviceTiers`. An earlier pass asked for both to be recorded, and they are not: the snapshot's model object is closed to `model`, `rated`, `hidden` and `flags`, and ADR-005 says in as many words that the service tier "is not an effort and is not modelled in v1 at all". Widening the object is an ADR pass rather than a schema edit. Nothing is blocked meanwhile. The original GPT-5.6 and GPT-5.5 catalog ladders came from the spike document; their five additional rungs and the 17 GPT-6 rows follow `codex debug models` on codex-cli 0.156.1, not a snapshot.

**The budget** is the preflight's whole `timeoutMs`, spent as a deadline rather than divided: each request is capped by the smaller of its own ceiling (`INIT_TIMEOUT_MS`, `LIMIT_READ_TIMEOUT_MS`, `MODEL_LIST_TIMEOUT_MS`) and what is left of it, and the notification fallback by the smaller of `limitWaitMs()` and the same remainder. An app-server that dies is not waited for at all — it answers `probe_failed` at once instead of holding a budget three harnesses are sharing.

### Cursor

Implemented. The adapter is `lib/model-routing/adapter-cursor.js`, declared by `lib/driver-cursor.ts` as its `availability`. It runs two commands on the binary the preflight resolved — `status` for auth, `models` for the inventory — and then makes one call the binary itself does not: `POST <backendUrl>/aiserver.v1.DashboardService/GetCurrentPeriodUsage`, the dashboard's own method, answered with the CLI's token. It starts no session, writes nothing, and never touches the persist/tmux path: an adapter answers about the account, before any session exists.

| What the probe sees | Verdict |
|---|---|
| the preflight resolved nothing — the host has no `resolveToolBin`, or its call threw | `unknown` / `probe_failed` |
| the host says there is no such binary, or the one it named is gone | `unavailable` / `binary_missing` |
| the binary is there and will not run — no permission, an argument the platform cannot carry | `unknown` / `probe_failed` |
| either command outlives what is left of the budget | `unknown` / `probe_timeout` |
| `status` says the account is not logged in | `unavailable` / `not_authenticated` |
| `status` says neither thing, whatever its exit code | `unknown` / `probe_failed` |
| logged in, but the listing refused or came back unreadable | `unknown` / `probe_failed` |
| logged in, and no access token could be read from the keychain or the environment | `unknown` / `quota_unknown`, with `models` and `version` |
| the usage call answered 401 or 403 on the keychain token | `unavailable` / `not_authenticated` — that credential is the measured one, so a refusal is a statement about the account |
| the usage call answered 401 or 403 on a `CURSOR_API_KEY` token | `unknown` / `quota_unknown` — that path is not measured, so a refusal says only that the limit could not be read |
| the usage call did not answer inside the budget | `unknown` / `probe_timeout` |
| the usage call could not be reached at all | `unknown` / `probe_failed` |
| the usage call answered any other status, or a body that is not JSON | `unknown` / `quota_unknown` |
| the usage call answered 200 and named no billing cycle that reads | `unknown` / `quota_unknown`, with the tier |
| both pool windows read and both at or past 100 % | `exhausted` / `subscription_exhausted`, resetting at the end of the cycle |
| logged in, inventory in hand, the cycle read | `available`, with `models`, `version`, `tier` and two `windows` |

**Where the credential is read from, and what is never asked for.** The macOS keychain generic password `cursor-access-token` first, read with `/usr/bin/security find-generic-password -s cursor-access-token -w`, the absolute path for the reason the Claude adapter gives: that is the credential the spike of 2026-09-06 measured `GetCurrentPeriodUsage` answering. `CURSOR_API_KEY` in the environment is the fallback, taken only when the keychain has nothing — the other way the binary authenticates, and nothing measured says DashboardService accepts an API key at all, so it is a fallback rather than a claim. Which of the two was used travels with the token, because it decides what a refusal means. **`cursor-refresh-token` is never asked for**: it is the credential that mints new ones, this adapter has no use for it, and the suite checks the source — comments stripped — for the name. The token reaches one `Authorization` header and no verdict, message or cache file.

The backend URL comes from `~/.cursor/cli-config.json`, field `serverConfigCache.backendUrl`, and only `https:` is accepted — the value is read off disk and a bearer is about to be sent to it, so a `http:` there would be a token in the clear. Anything else falls back to the measured default `https://api2.cursor.sh`. That file also holds `authInfo` — the account's address, its display name and two ids — and one field of it is parsed; the rest is not read, so the cache's promise to hold no address needs no second guard.

**How the answer becomes windows: one cycle, two pools.** `GetCurrentPeriodUsage` carries one window — `billingCycleStart` to `billingCycleEnd`, epoch milliseconds in strings — and two percentages inside it. ADR-005 writes that as two windows of the same length:

| Window | Scope | Used |
|---|---|---|
| `monthly-auto` | `{ pool: "auto", models: [...] }` | `planUsage.autoPercentUsed` |
| `monthly-api` | `{ pool: "api" }` | `planUsage.apiPercentUsed` |

Both are `kind: monthly` with `lengthSec` computed from the cycle the answer states and `resetAt` at its end — `monthly` is a name and is not thirty days, and the number is the harness's. `usedPercent` is capped at 100, because `bonusSpend` can carry a total past the included amount and "spent" is what a value past the end of the range means.

**The `auto` pool names inventory ids, and the family inference happens here.** `autoBucketModels` names families — `composer-2.5`, `cursor-grok-4.6` — while the inventory names ids with the effort level and the speed tier baked in (`cursor-grok-4.6-xhigh-fast`). ADR-005 requires a scope that covers models to name them by id, because the resolver matches exactly and infers no family, so the adapter — the module holding both lists — does the expansion. Two ways an id joins the pool through that list, and this is the rule: **the id is a bucket name, or it starts with a bucket name followed by a hyphen.** The hyphen is the whole of the second half — without it `vega` would claim `vegabond-3`. A bucket name matching no id contributes nothing, and an empty result means no `auto` window at all rather than a pool with no list: the schema requires the list there, the harness publishes it, and its absence is the adapter's fault rather than a limit to report. **The `api` pool carries no list**, being the complement; a list of everything else is not a fact any harness stated, and the schema refuses one there.

**The bucket list lags Cursor's own billing, so the pool is also read per model from the aggregation.** A third Connect method, `POST <backendUrl>/aiserver.v1.DashboardService/GetAggregatedUsageEvents`, answers one row per model with an event in the current billing cycle, and each row states the pool that model was billed to: `tier: 2` is the Auto bucket and `tier: 1` is the api pool. The `auto` scope is the union of the two sources — the ids the bucket list expands to, plus the ids of the `tier: 2` rows. The tier route matches by exact id and infers no family: an aggregation row names a whole id (`cursor-grok-4.6-medium`), which is the id the inventory prints, so ADR-005's rule holds on both routes and no prefix exception is written anywhere. **A model with no row and no bucket entry stays in `api`** — no event this cycle is an absent measurement rather than a statement, and the api pool is the fuller and therefore the conservative one. The union never subtracts either: a model the bucket list names keeps its place with no event of its own.

The measurement, on the owner's account (`cursor-agent` 2026.09.02), 2026-09-06 ~07:35 UTC. One turn — `cursor-agent -p --model cursor-grok-4.6-medium 'Reply with the single word ok'`, 14 950 input / 24 output tokens, 3.222 cents — read before and after through the dashboard methods:

| Field | Before | After |
|---|---|---|
| `GetCurrentPeriodUsage.planUsage.autoPercentUsed` | 86.1025 | 86.105 |
| `…planUsage.apiPercentUsed` | 98.4 | 98.4 |
| `…planUsage.totalSpend` (cents) | 114147 | 114150 |
| `…autoBucketModels` matching `grok-4.6` | none | none |
| `GetAggregatedUsageEvents.aggregations` row for `cursor-grok-4.6-medium` | absent | `{ modelIntent: "cursor-grok-4.6-medium", tier: 2, totalCents: 3.222, inputTokens: "14950", outputTokens: "24" }` |

The auto percentage moved and the api one did not, while the bucket list named `grok-4.5` and `cursor-grok-4.5-*` and no `grok-4.6` before or after — so Cursor bills the `cursor-grok-4.6` family to the Auto pool and the bucket list is behind its own billing. The three `cursor-grok-4.6-*-fast` rows already in that aggregation carry `tier: 2` too. Cursor's own `thirdPartyUsageNudge`, which offers Grok 4.6 as the Cursor-model alternative when the third-party pool runs short, agrees with this — it is corroboration and not the source: a nudge is written for a dialog, and the pool a turn was billed to is what the aggregation states.

That third call is optional in the way the policy call is: it is asked after the usage answer and before the windows are built, and a refusal, a non-200, an unparsable body or an empty budget costs the tier route — the bucket list is then the whole answer, which is the behaviour the adapter had before. A timeout costs more than that, and the budget is why: the call is aborted only when what is left of the preflight runs out, so a hanging endpoint drains the remainder and the policy call after it is not made at all. The windows are still the fact and still reported; what a live hang here costs is the tier route and the near-limit note together. Its body is `{}`, like every other method here: measured 2026-09-06, `{}` answers 200 and the rows it returns cover the current cycle, so no date range is sent.

**One spent pool does not exhaust the harness.** A pool at or past 100 % is spent for the tuples it covers, and the resolver reads that per tuple as the binding window (ADR-005). `exhausted` takes every Cursor tuple out of routing, so it is reserved for both pool windows having been read and both being spent — which is the whole point of publishing two windows rather than one number. A list of one window is not evidence about the pool missing from it: when the harness published no `autoBucketModels` and the aggregation named no `tier: 2` rows either, only the `api` window is reported, and that window at 100 % says the api pool is spent and nothing about the other one.

`displayMessage` travels on that branch and not on the healthy one. It is written for a person who is out of usage, and beside `available` it reads as a contradiction — "available … the harness says: you've hit your usage limit".

**The tier is derived, and the plan's name is the one question the tool cannot answer.** No Cursor method returns it — the spike checked, and `cursor.com/api/auth/stripe` refuses the CLI's token — so the tier is `{ name: "included:<cents>", source: "derived" }` from `planUsage.limit`, the PLAN's included amount and never the account's spend. An answer that names no amount carries no tier: `included:0` would be a plan nobody stated, read as measured. A person who wants the plan's name writes it into the `user` overlay under `account.cursor.plan`, and it is display only; no command writes it (ADR-005).

**A token that could not be read is `quota_unknown`, not `not_authenticated`.** An earlier reading said `not_authenticated` there; this follows ADR-005's reading of the word instead. `status` has already answered the auth question and the binary has just listed 210 models, so the account is fine — what failed is reading the bearer for a second channel, and calling that a logged-out account would take every Cursor tuple out of routing on a keychain dialog somebody dismissed. A 401 or 403 from the usage call is `not_authenticated`, because a refused token is a statement about the account rather than about the request.

**The near-limit nudge is rewritten, never quoted.** `GetUsageLimitStatusAndActiveGrants` is asked last and is optional — a refusal, a timeout or an empty budget costs the note and nothing else, and the windows are the fact. When it carries `thirdPartyUsageNudge`, its `threshold` and its `targetModel` become a sentence this adapter writes; the nudge's own `label` is prose for a dialog and does not travel, and a nudge with no numeric threshold is no nudge — "past 0 %" would be a warning about nothing. `displayMessage` from the usage answer is the one piece of harness prose allowed into a `message` — on the exhausted branch only, per the paragraph above — and it is bounded rather than trusted: control characters out, whitespace collapsed, 120 characters, and a string containing `@` refused outright, the shape of an address being the one thing the cache promises never to hold.

**The keychain read and the three POSTs are parameters, not imports.** `cursorAvailability(tool, deps)` defaults them to the live implementations and the driver declares the adapter with no `deps`; the suite hands in its own, so no test asks a developer's keychain for a token or reaches api2.cursor.sh. A live run may show the macOS keychain-permission dialog once, the first time a process that is not `cursor-agent` asks for that item.

**A slow binary is a timeout, never an unavailable account.** `timeoutMs` is what is left of the preflight budget and every call shares it: what remains is the ceiling of the next one, and a binary still running when it ends is killed. The binary was resolved before the probe started, so the ceiling a host spends inside `resolveToolBin` is already out of this adapter's way. A launch that fails outright is `probe_failed` rather than a timeout: a binary that never started did not fail to answer in time. Calling a slow `cursor-agent` `unavailable` would drop every Cursor tuple out of a run on a machine where the account is perfectly fine.

**The event-loop check uses a fixed stand delay.** In [`test/model-routing-adapter-cursor.test.mjs`](../../test/model-routing-adapter-cursor.test.mjs), `event-loop-probe` makes the stub's `status` and `models` replies each wait 100 ms. The elapsed assertion is only a deterministic validity precondition for the counted `ticks` sample; it is not an adapter latency guarantee, and other fixture modes remain immediate unless they model a fault.

**What the parse relies on**, measured on `cursor-agent` 2026.09.02-c22c1a3 (2026-09-05). Both commands colour their output even when stdout is not a terminal, so ANSI is stripped before anything is looked at. `status` answers `✓ Logged in as <account>` and exits 0 in both the signed-in and the signed-out case, so the text is the answer and the exit code is never consulted — a non-zero code beside a line the adapter can read says nothing about the login. The signed-out line is matched separately, because "not logged in" contains "logged in". Output that says neither thing is a third answer rather than a second: it is `probe_failed`, because calling it a logged-out account would send the person to `cursor-agent login` for a parse fault and cost them the real diagnosis. `models` answers a header line, `<id> - <Display Name>` rows — about 210 of them, `auto` first — and a trailing `Tip:` line, so a row is recognised by the shape of its id next to a literal ` - `, not by being a line with two fields in it. The model id is taken whole, effort suffix included: in Cursor the effort level is a flat suffix of the id (`claude-opus-5-thinking-max`, `cursor-grok-4.6-xhigh-fast`) and not a separate flag, so a stripped suffix would name a model the binary does not have.

A `(NO ZDR)` mark on a row travels as `flags: ['no-zdr']` on that model and is not judged here. The package carries what the harness said; a consumer that must not use a model outside zero-data-retention denies it in an overlay, and it can only do that if the mark arrived.

A listing that refused, or one nothing in it parses, is `probe_failed` rather than an inventory of none. Every account with a subscription lists about 210 models, so an empty result is a parse fault, and reporting it as an empty inventory would exclude every Cursor tuple as `model-not-in-inventory` and send the person to the catalog for a fault that is not there.

`version` is whatever the host read while resolving the binary; nothing is asked for it, because resolve already runs `--version` and the driver reads the same field at option refuse. A host that reports none leaves the field out.

Nothing the binary printed reaches `message`. `status` prints the account address on the one line the adapter reads, and the adapter counts and classifies instead of quoting.

**Late-start classification is not implemented for Cursor, and the gap is deliberate.** The other harnesses hand `markExhausted` a limit their start path named; Cursor's start path names nothing. The only text `spawn` gets back from a failed lift is a string the package itself composes, and the driver says so in its own words next to the `failed` stall route — *a wrong model id and an expired Cursor login look the same*. Hooking a mark to it would fire a sticky `manual_exhaustion` — which only `--clear-exhausted` lifts — on a typo in `--model`. So a Cursor limit hit at start is not marked in the cache today. The two routes that would supply harness text are a `capture-pane` in `liftSession` (`lib/cursor-persist.js`) before the launch pane is killed, and a short `cursor-agent -p` probe on the failure path; neither is hooked, and the generic composed failure stays a plain refusal.

### OpenCode: what its adapter asks

The adapter is `lib/model-routing/adapter-opencode.js`. A successful `opencode --version` still means the binary answered; auth stays with the lift. After that the probe lists `opencode models` and reads two stat calls. The text table truncates model ids, so the probe asks for JSON:

<!-- quote:../../lib/model-routing/adapter-opencode.js -->
```js
export const OPENCODE_WINDOW_SHARES = Object.freeze({ session: 0.2, weekly: 0.5 });
```
<!-- /quote -->

<!-- quote:../../lib/model-routing/adapter-opencode.js -->
```js
  session: Object.freeze(['stats', '--days', '0', '--models', '--json']),
  weekly: Object.freeze(['stats', '--days', '7', '--models', '--json']),
```
<!-- /quote -->

`--days 0` is the binary's today bucket, used as the local stand-in for the 5-hour window because stats has no 5-hour flag. `--days 7` is the week. Token totals are input plus output plus reasoning plus cache read and cache write, which is the tokens column of the text table. A named row whose token parts are missing or not numbers fails the parse; zero is only a model the document does not name. Each model id gets two windows, `5h:<model>` (`session`, 18000 seconds) and `7d:<model>` (`weekly`, 604800 seconds), scoped to that id. Both carry `estimate: "local-estimate"` and `resetAt: null`. These windows are `no-pace`. Under `balance` the tuple can be excluded by a spent window but does not win on pace. With `account.opencode.allowance.monthlyTokens` set, used percent is the period's tokens divided by 20 percent or 50 percent of that monthly number, clamped at 100. That percentage scales `remaining` under the weighted strategies, excludes the tuple when the window is spent, takes no part in pace, and does not raise `near-limit`, because a `no-pace` window is not a pace representative. Without the allowance, `usedPercent` is omitted, the row says `percentage unset`, and remaining stays unknown. The harness stays `available` when one model is spent; the spent model leaves selection on its own window.

Model ids ending in `-free` or `-contributor` get `flags: ["off-allowance"]`. The resolver denies that flag even when no overlay names it, so those models are never chosen automatically, including by an explicit `--model` that reaches the flag check. `account.opencode.denySuffixes` unions extra suffixes onto that list. The shipped catalog tuple is `opencode-minimax-m3`: harness `opencode`, model `opencode-go/minimax-m3`, effort `null`, role `worker`. Its three ratings are a hypothesis at quality 7, below the reviewer floor of 9, so the row does not name reviewer or approver.

A stats call that times out, exits non-zero, or does not parse is `unknown` / `probe_failed`. An `opencode models` call that times out, errors, exits non-zero, or parses to an empty list is the same verdict. The preflight then keeps the previous windows, so a later miss does not drop the last used percentage. The probe does not start a session.

### Resolver

A library, like the two subsections above it: `promptobus models` prints what it answers, and `--strategy` on `spawn` and `review` lifts on it. Two entry points, both in `lib/model-routing/`:

| Call | What it answers |
|---|---|
| `resolve({ role, step, qualityFloor, strategy, constraints, policy, snapshot, liveParticipants, expiredWindows, now })` | one decision, valid against `schemas/model-routing/decision.schema.json`. `role` is the catalog role; `step` is the addressed step, defaulting to `role`; `qualityFloor` overrides the merged catalog-role floor only when explicitly declared. `policy` is the answer of `loadCatalog`, `snapshot` the answer of `preflight`, `constraints` the caller's `--harness`, `--model`, `--effort` and `--allow-payg`, `liveParticipants` the participants already up as `{ harness, model, role }`, `expiredWindows` the moment the cached windows of each `stale_cache` harness ran out, and `now` a clock in milliseconds |
| `render(decision)` | that decision as the text `models` prints. It reads the document and nothing else, so the two outputs of one command cannot drift |

Both are pure — no disk, no harness, no clock of their own — because determinism is the contract: the same inputs give the same tuple whatever order they arrive in.

**Filtering**, in [ADR-005](../adr/adr-005-ten-point-scale-absolute-bands-calibrate.md)'s order, and the first step that matches is the reason reported:

1. the tuples of the merged catalog;
2. the allow and deny lists in force for the step being routed — unscoped, catalog-role and step blocks unioned into the deny and intersected into the allow — then `--harness`, `--model` and `--effort`: `denied-by-policy`, whose `detail` names the rule and every layer that wrote it, then `constraint-mismatch`. Allow lists of different selector kinds hold at once: a tuple must be named by every allow list there is, and the first one that does not name it is the one reported. The `flags` selector is the one that is not applied here — it needs a snapshot row, and it runs at step 4a;
3. tuples not rated for the role — `role-not-allowed`, unless `--model` names the model and `--effort` names its effort, or that model has only one catalog effort on the named harness (across all harnesses when `--harness` is absent). The effort count includes tuples before policy, role, inventory and availability filtering; a denied or unavailable effort does not make the choice unambiguous. Each scored tuple outside its rated roles carries `role-not-rated-named`, naming the requested role and its rated roles. `--harness` or `--effort` alone waives no role filter;
4. tuples whose model the account does not expose — `model-not-in-inventory`. A harness that reported no inventory at all excludes nothing: silence is not absence;
   4a. the `flags` selector, over the marks the snapshot carries on the model row this step just consulted — `denied-by-policy` again, with the flag and its layers in `detail`;
5. `unavailable` and `exhausted` harnesses — `harness-unavailable`, `harness-exhausted`; then a tuple whose binding window is at or past `nearLimit.excludeAtUsedPercent` (90) — `window-nearly-spent`, waived with a `window-nearly-spent-named` warning when `--harness` or `--model` named the tuple;
6. pay-as-you-go without `--allow-payg` — `payg-not-allowed`;
7. scoring;
8. the reviewer rules;
9. the tie-break.

**An explicit role override changes selection, not assessment.** Overlays still cannot widen or patch tuple `roles`: the overlay schema and validator refuse those fields. The catalog keeps its assessed roles and base-row requirements. Unnamed routing offers only tuples rated for the requested role. Allow and deny rules of every layer apply to a named choice except `deny.pools`, which `--model` can waive with `pool-denied-named`. Native inventory, harness availability, subscription exhaustion and PAYG opt-in still apply. A quality-floor warning does not replace the named tuple.

**A harness the snapshot does not carry is filtered out, not excluded.** The preflight is asked about the harnesses the workspace declared, so the snapshot's harness set is that declaration, and ADR-005 says the catalog is filtered by it. On a workspace that declares only `claude`, the Cursor and Codex tuples are absent from `candidates` rather than listed with a reason — they were never considered, and the exclusion list has no code that would be true of them. The cost is that `resolve` alone cannot tell "you named a harness this workspace never declared" from "nothing survived filtering": both end with `chosen: null`. Telling them apart is the command's job and it happens before the call — an explicit `--harness`, `--model` or `--effort` that matches no tuple of the merged catalog is `constraint-unknown` (a lift's unrated `--model` excepted, below), and a `--clear-exhausted` naming an undeclared harness is `harness-unknown`, both from the table above.

**Scoring** is the weight table of the merged policy over four values. `quality` and `speed` are 1–10 ratings normalised as `(r − 1) / 9 × 100`; `quotaCost` is inverted, `(10 − r) / 9 × 100`, so a smaller spend contributes more; `remaining` is not a rating but `100 − max(usedPercent)` over the applicable windows of that tuple — the account-wide ones plus the scope covering it. A tuple's `roleRatings` override its ratings for the role being routed. A component is its weight over 100 times that value, and all four are published, so a reader can divide one back by its weight and recover the input.

For Cursor, an `api` pool model uses cost band 10 in scoring and the balance spend penalty, regardless of its catalog's public price band; an `auto` model keeps its catalog band. The adapter derives membership from its bucket list and billed usage events and carries the resolved ids as `autoPoolModels` in the snapshot, even when `autoPercentUsed` is absent and no auto window can be measured. A known auto model remains eligible under `deny.pools: ["cursor:api"]`; a known api model is denied automatically and keeps cost band 10 if named explicitly. If a refresh changes `autoPoolModels` but gives no usable new pool percentages, last-known windows remain visible with their original ages and `poolWindowsUnbound: true`; neither old pool window binds a tuple until a fresh measurement arrives. The `models --json` decision carries that flag in its Cursor availability row, the text output labels each retained pool window `unbound: membership changed`, and `unknown-remaining` names the changed membership instead of claiming there is no limit source. Without an auto list, membership is unknown even if an api window exists; the catalog band remains in use and the api window binds no tuple by guess.

`remaining` is therefore per tuple rather than per harness, under every strategy: two Cursor tuples on one snapshot differ when their pools do, and one in a spent pool scores below one in a pool with room. [ADR-005](../adr/adr-005-ten-point-scale-absolute-bands-calibrate.md) defines the applicable set per candidate tuple — the account-wide windows plus the scope that covers it. Until the snapshot carried scopes a harness had only account-wide windows.

A harness that is `unknown`, or for which no window applies, has no remaining limit to read: it counts as a neutral 50 % and the candidate loses the `unknown-availability` points. Penalised, never blocked — that is the fourth row of the ADR's decision table.

The `unknown-remaining` warning distinguishes a harness the cache has never checked from
one that answered without a limit source. A never-checked `stale_cache` entry has an epoch
`checkedAt`; its limit source is unknown. Both cases keep the same neutral remaining value
and penalty.

**Hidden rows are not inventory.** A model the harness lists and declines to offer carries `hidden: true`, and the resolver's inventory is the rows without it. So a catalog tuple naming a hidden model is excluded as `model-not-in-inventory` — which is true of it from the resolver's side — and a hidden unrated row is not a `runtime` row either: it is not something a person could pick.

**The extra rules** are the ADR's: `live-participant` costs points for each participant already up on that harness and is capped; `reviewer-diversity` adds points to a reviewer whose harness or model differs from every live worker's — with no live worker there is nothing to differ from and no bonus; and a quality floor is a choice rule, not a filter. The merged policy supplies the kind's floor, defaulting to `qualityFloor: { worker: 5, reviewer: 9, approver: 7 }`; `reviewerQualityFloor` remains an alias for `qualityFloor.reviewer`. A step's explicit declared `qualityFloor` takes precedence over that kind floor. A candidate below its floor keeps its place in the list with its score, and only the pick moves past it; when nothing reaches it the best remaining candidate is taken with a `reviewer-floor-not-met`, `approver-floor-not-met` or `worker-floor-not-met` warning rather than the run refusing. If a scored floor-meeting candidate has no paced window and `balance` takes a below-floor representative, the same warning code names both tuples and harnesses and says that the floor candidate's binding window was not paced.

### An explicit model the catalog does not rate

A vendor releases models faster than this package ships catalog rows, so a lift does not refuse a model it has no rating for. When a strategy is in force — `--strategy` or `defaults.strategy` — and the `--model` of a `spawn`, `spawn --teamlead`, `review`, `review --approver`, `step` or `report` names no tuple of the merged catalog, the lift is not routed. With `--harness`, the test is narrower: no tuple on that harness names the model, so `--harness cursor --model gpt-6-sol` is unrated even though Codex rows rate that id. Two lifts refuse before that test, with or without a strategy: `spawn --teamlead` refuses a `--model` whose tuples are all on another harness than `--harness`, and `report` refuses a `--model` rated only outside the selected harness. A driver alias such as `--model opus` is never a tuple model, so it is unrated too: it lifts unrouted even when the id behind it is rated. So is a model rated on another harness than the named one, which means a mismatch such as `--harness claude --model gpt-6-sol` is refused by the harness binary after the task and worktree are written, as it is with no strategy. `routingContext` in `lib/models.js` then returns no context, and the command runs the path it takes with no strategy at all:

- the model is the id as typed, and the harness binary is what accepts or refuses it. Claude Code 2.1.263 answered an id its build did not carry with a 400 naming the version it needed ([Claude Code: what its adapter asks](#claude-code-what-its-adapter-asks));
- an unrated id does not identify a harness. Pick an eligible harness or enable only one. A named harness that cannot lift the role is `harness-refused`, as on the routed path;
- the effort is `--effort`, or none: the binary's own default, which this package does not know;
- no decision is printed or kept, and the participant carries no `metadata.routing`; its telemetry record has `strategy: null`, like any lift without a routing decision;
- one warning says the strategy routed nothing, which harness the lift runs on, and that `--harness` names another.

**The policy still holds.** The allow and deny lists in force for the step — unscoped, catalog-role and step blocks, exactly as the resolver takes them — are applied to the lift's harness, model and effort before anything is written. A refusal is `candidates-empty` with the rule and the layer that wrote it. Four details follow from the lift having no tuple:

- **Every spelling of the model is checked.** When the lift's driver publishes the typed id as an alias of exactly one id (`options.modelAliases`, `MODEL_ALIAS_IDS` for Claude Code), the check sees both: an allow list admits the lift if it names either, and a deny list refuses it if it names either. So `deny.models: ["claude-opus-5-5"]` refuses `--model opus`, and `allow.models: ["claude-sonnet-5"]` admits `--model sonnet`. The alias table is the one the proven binary was read against; an alias the vendor has moved since is checked under its old target.
- **Flags come from the availability snapshot.** Only when an `allow.flags` or `deny.flags` rule is in force, the preflight is asked about the one harness the lift runs on, with the usual cache, `--refresh` and `--dry-run` rules, and the row naming the model supplies its marks. A flagged row is refused by `deny.flags`. With no row the marks are unknown: `allow.flags` refuses, and `deny.flags` matches nothing — the same reading the resolver gives a harness that lists no models — so a warning says the rule could not be checked and names `promptobus models --refresh`. Claude Code's inventory is the driver's dictionary rather than a listing, so an id newer than the package is never in it.
- **An unnamed effort is none.** An `allow.efforts` list refuses a lift with no `--effort`, and the refusal says an `--effort` the list names admits it. A `deny.efforts` list cannot match the binary's own default.
- **Tuples and money are out of reach.** An `allow.tuples` list refuses the lift, and `deny.tuples` has nothing to match. Pay-as-you-go is not checked: an unrated id carries no billing mode, and `--allow-payg` changes nothing here.

### `balance`: which account to spend from

The fifth strategy, and it answers a different question from the other four — not how to weigh the qualities of a tuple, but which of the person's subscriptions to spend. It has no weight set of its own: inside one harness it orders tuples by the merged `balanced` weights, which is what "the role's ordering" means throughout [ADR-005](../adr/adr-005-ten-point-scale-absolute-bands-calibrate.md). The cost is named rather than hidden — an overlay that re-weights `balanced` re-weights the inside of `balance` with it.

It is a choice layer above the scoring, not a filter. Filtering steps 1–6 run unchanged, every surviving candidate is scored and keeps its place, and each gains a pace block:

| Field | What it is |
|---|---|
| `window` | the binding window: the applicable one with the highest `usedPercent`, by `id`, `kind` and `scope`. Applicable means the account-wide windows plus the scope covering this tuple, so two tuples of one harness can bind different windows |
| `usedShare` | `usedPercent / 100` — a share, 0…1 |
| `elapsedShare` | `(now − (resetAt − lengthSec)) / lengthSec`, clamped to 0…1 against clock skew — a share |
| `underspend` | `(elapsedShare − usedShare) × 100` — percentage points of that window. Positive means the account is behind the pace of its own window and has room |
| `spendPenalty` | `balance.spendUnit × (quotaCost − 1) / 9`, in the same points |
| `effective` | `underspend − spendPenalty` |
| `eligible` | whether this candidate takes part in the comparison, with a `note` when it does not: `no-pace` or `window-spent`. Every other field is `null` when it could not be computed, in both cases |
| `representative` | present and `true` on the one candidate that represents its `(harness, pool)` group — the tuple that would actually be picked in that pool. A pool-less binding window is the account-wide group. Named in the document so the text output marks the same row the pick was made on rather than re-deriving the rule |
| `atCap` | present and `true` when the harness already carries as many live participants as `caps.liveParticipants.<harness>` allows, and is therefore out of the comparison. Absent on every candidate of a harness no layer capped |

**One unit, and it is stated once.** The two inputs are shares of 0…1; everything compared — `underspend`, `spendPenalty`, `effective`, `balance.band`, `balance.spendUnit` — is in percentage points of the window, which is the unit `usedPercent` is already in. The `× 100` is the whole conversion and both shares are published beside the result, so a reader can recompute it. Mixing the two is not a rounding difference but a degenerate strategy: read as shares, every harness would fall inside one band and `balance` would quietly be `balanced`.

A window whose `resetAt` is absent or is not in the future is not paced — the fact has expired, and the sixty-second TTL is what repairs it. A binding window at or past 100 % is `window-spent` — what the pace block reports for any tuple that reached scoring with a fully spent window: a constraint named it, its figure had expired, or its harness is `unknown` and so is never measured by the step-5 exclusion. A harness with no applicable window has no pace, and the decision says so rather than guessing one.

**The pick**, in order:

1. among eligible candidates, each `(harness, pool)` group is represented by its best tuple by the role's ordering that meets the role's quality floor, or by its best remaining tuple when that group has none — the tuple that would actually be picked in that pool, so the pace compared is the pace of the tuple the comparison is about. A pool-less binding window is the account-wide group;
2. when one or more representatives meet the role's quality floor, only those representatives enter the comparison;
3. a harness whose live participants have reached its cap leaves the comparison — see below;
4. the largest `effective` leads, and every `(harness, pool)` group within `balance.band` of it is tied with it. The band is measured from the leader's number, which is what makes the tied set well defined whatever order the candidates arrived in;
5. inside the tied set the `balanced` score of each group's representative decides, then the tie-break ADR-005 names;
6. **no eligible candidate — take each harness's least-used measured pool**, or its best scored candidate when it has no measured pool; then pick the best of those representatives by `balanced` score, with the `balance-fallback` warning.

**The live-participant cap.** `caps.liveParticipants.<harness>` is a ceiling on how many participants of one task may be live on a harness at once, per harness because the three subscriptions have different capacities. It bounds a run, not an account: the count is the task's own participant list — a record that is not dismissed and carries a model — so two tasks running side by side each count their own, and nothing here knows what a third one is doing. And it is counted in participants, where the similarly named `penalties.liveParticipantCap` is counted in score points: that one bounds how expensive a busy harness gets, this one bounds how many participants it carries. It is a ceiling and not a steeper penalty, and the difference is this: `penalties.liveParticipantPerHarness` only ORDERS candidates, and step 4 chooses the harness by pace, so an account whose window is ahead of the others attracts the third and the fourth worker however expensive the `live-participant` adjustment makes it. Measured on the consumer 2026-09-06 — three workers in a row went to one Codex account, its five-hour window was spent in forty minutes and all three stalled mid-turn, with `near-limit` no chance to warn because the window record lives sixty seconds in the cache.

**Where it sits in the order above: it IS step 3** — after the representatives are picked (1–2) and before the pace comparison (4). The ceiling is read before the harness is chosen, so a harness that has reached it is never in the field step 4 compares — it does not win and then get adjusted. What happens at the ceiling is fixed and is not a refusal: the choice moves to the next candidate, the best-paced representative still under its own ceiling, and only when every paced harness is at its ceiling does the pick fall back to the comparison as if none were set, with the same `live-participant-cap` warning saying so. The ceiling is per harness and the key is per harness for the same reason the plans are: one number for all three is a number that is wrong for at least two.

A harness at its cap keeps its candidates, their scores, their pace rows and its representative, and leaves only the comparison: the cap is a choice rule like the quality floor, not a filter, and `models` still prints what that account has room for. A cap of 0 is a person saying "never this harness" and is reached with nothing live on it at all. A harness no layer capped is unbounded, which is the behaviour of every run before this key existed. When the cap moves the pick, the decision carries a `live-participant-cap` warning naming the harness the cap actually held out — read off the removed rows and never off the pick the comparison would otherwise have made, because removing a capped representative lowers the leader and can widen the band onto a harness no cap touched — its count against the ceiling, both tuples, any further harnesses at their ceiling, and the overlay key — and `spawn` and `review` print it on their routing line, which is how they name the cap that bounded them. A cap that held out a harness the comparison would not have taken anyway is silent: a warning about a ceiling that changed nothing is noise a person learns to skip.

When every paced harness is at its cap the pick is made as if none were set, with the same warning code in its other wording. A fallback rather than a refusal, for the reason step 6 gives one: a cap holds a run away from one account, it does not leave the run without a participant. The cap is read under `balance` and under no other strategy — the count of live participants is an input to "which account to spend from", and the other four answer how to weigh the qualities of a tuple.

Two overlay keys carry the numbers and both default to 5 — five percentage points of a window. `balance.band` says "these two accounts are about equally spent, so take the better model"; its job is not to model noise, but the noise floor is about a point, so a band below that would do nothing. `balance.spendUnit` is equal to it by default. At that value, `quotaCost` 1, 5 and 10 give up 0, 2.22 and 5 percentage points of pace, respectively: only the costliest rating gives up a whole band against the cheapest.

**`remaining` and pace are not the same fact counted twice.** `remaining` is a level — how much of the window is gone — and it ranks tuples inside a harness. Pace is a rate — how much is gone against how much of the window has elapsed. A harness at ninety per cent used with ninety-five per cent of its window elapsed is high on level and *ahead* on pace, and the two components say so independently.

`models` prints the pace table under the candidates, one row per `(harness, pool)` representative the document names, the pool when one is named, the binding window, both shares, the underspend, the penalty and the effective number. A harness with separate pool windows therefore has one pace row per pool; an account-wide window has one pool-less row. `--json` carries the same numbers on every scored candidate. Neither appears under the other four strategies: a decision carrying a number no rule of its own strategy used would invite a reader to believe one did. Under `balance`, a floor-meeting representative is considered before a below-floor representative's pace; the below-floor representative remains in the document, and can enter only when no paced representative meets the floor. If the floor-meeting candidate is scored but its binding window is not paced, the below-floor pick remains possible and the `*-floor-not-met` warning names both tuples and harnesses. Nothing in this package pins the reviewer or approver to a harness in routing — a reviewer is routed by pace with the floor of 9 and the diversity bonus; an approver is routed the same way with the floor of 7 and no diversity bonus, but only harnesses that declare `approverLift` enter the approver pool, which today is Claude Code, Cursor and Codex ([ADR-024](../adr/adr-024-approver-acceptance-in-own-worktree.md)).

**The tie-break** is effective score, then confirmed availability, then canonical priority, then the tuple id. It is total, because two tuples cannot share an id — which is why a duplicate id is an error in `models validate` and not a warning.

The decision reports what the caller pinned in `constraints`, and `applied` there is literal: it is true when a named value actually narrowed the list, so `--harness claude` against a claude-only catalog reports `false`. Warnings taken from the merge keep their `code` and `message`. The resolver's `near-limit` warning also carries `harness` and `usedPercent`; `unknown-remaining`, `snapshot-stale`, `probe-incomplete` and `window-nearly-spent-named` are its other warnings, raised once per harness whose candidates were scored.

The JSON and text outputs in [the model routing fixture](../../test/fixtures/model-routing/README.md) are reproduced from its catalog and snapshot twice. `test/model-routing-resolver.test.mjs` calls the pure function with synthetic paths, and `test/model-routing.test.mjs` runs the `models` command against a real host and substitutes the paths that run has. Both compare the JSON after the fixture's documented normalization, and compare the text byte for byte.

### Live-cap admission

Every fresh worker, reviewer, approver and supported teamlead lift checks
`caps.liveParticipants.<harness>` under the task lock before starting its harness.
The refusal names the effective cap and the overlay path that supplied it.
Admission counts live and unknown participants, including attached participants
and teamleads without a model, together with provisional reservations. One address
counts once while its reservation becomes a published participant.

The task's private reservation journal records a unique token, address,
harness, session reference, launcher PID and process birth, and launch phase.
Native creation starts only after the reservation advances from `reserved` to
`launching`. A confirmed native identity advances it to `registered` before
participant publication or child linking. Successful publication replaces the
reservation. A failed launch releases it only after confirmed native cleanup;
a live but unbound session retains its seat.

Automatic recovery requires verified launcher death and a fresh observation that
the session is dead. An unregistered launch remains unresolved after launcher
death: a Claude daemon can register later. Unknown process identity or incomplete
registry data retains the reservation. The task owner stops the recorded launcher,
then runs `promptobus stop ADDRESS --task TASK`. This route also handles a teamlead
reservation whose child link does not exist. It releases the seat only after
verified launcher and session exit. Restore unreadable observations before
repeating recovery. `done` refuses while a reservation remains unresolved.

Recovery holds the seat while Stop runs. A dead launcher that never issued native
creation can leave a startup record: recovery retires that record only when its
exact launch generation and empty native identity/process fields still match.
Known dead holder and app processes can prove an interrupted launch dead even
before it acquired a native ID. Missing process observations remain unknown.
Reclaiming a seat does not create a Stop receipt or replace native accounting.

The resolver's `balance` projection described in the preceding section keeps its
scoring and fallback rules. Real lift admission applies to every strategy and to
explicit model choices. `models` and `--dry-run` reserve no seat; a dry run names
the cap, overlay path and journal occupancy without polling native liveness or
promising later admission. A malformed routing layer retains the existing dry-run
warning; real admission requires readable cap configuration.
Synthetic fixture results establish source behavior, not an installed runtime's
native account limit.

### Participant telemetry

The catalog's ratings come from published benchmarks, and two frontier models a point apart on one leaderboard share a band. `promptobus done` appends one record per harness generation of a participant to `telemetry.jsonl`, JSON Lines, beside the availability cache the host names ([02-host](02-host.md)), mode `0600`. Collection does not score models, calibrate bands or propose routing. The typed public entry `promptobus/telemetry` exposes `telemetryStats` and `telemetrySummary` as descriptive aggregations of persisted rows. A turn-end hook appends numeric throughput evidence to a per-participant sidecar beside the task's guard mark; `done` reads each sidecar once and projects its run totals into the record. A new lift at the same address truncates that sidecar before replacing the participant record; after close it remains with the task until normal task pruning.

**Local, and only local.** Nothing sends the file anywhere. Read paths are `stats`, the text count line of `models`, [`models calibrate`](#commands), and the typed `promptobus/telemetry` entry; the tool never rotates the file. Calibration proposes rating changes; applying them is a separate, confirmed write.

**Who gets a record.** Every harness generation of a routed participant with a recorded model, plus teamleads and the root orchestrator with a recorded session identity or model. An attached root with no recorded model keeps `model: null`; a missing session log keeps token counts null with a reason. A reviewer that was re-bound leaves the closed generation as its own row: its earlier harness, model and routing decision, bus counts from the previous generation's `until` up to its own, and no window readings. The open generation counts from that last `until`. `from` on a closed generation is its last lift, not the start of its bus counts. An explicit `--model` pick gets a row with `strategy: null`. A sessionless address that only wrote to the task gets no row.

**When.** At `done`, and not at `dismiss`. A dismissal is not the end of a participant — a new assignment to the same address puts it back under watch — so a record per dismissal would put several rows on one participant's run with nothing to merge them by, and the file is append-only. `done` is the one moment a run is over for good, and `dismissedBeforeDone` carries the dismissal into that single row.

| Field | What it holds |
|---|---|
| `schemaVersion`, `recordedAt` | the record version, and when `done` wrote it |
| `task` | an opaque local key made from the task id, so records of one run group together. The slug a person typed is not in the file. It is unsalted so the grouping holds across installs of one account, which makes it a key rather than a secret — someone holding this file and the workspace could match one back to an id they already have |
| `participant`, `generation` | an opaque digest of the participant id and the zero-based harness generation, in journal order. Session identities and log paths stay out of telemetry. Older rows may omit both fields |
| `tokens` | `{ input, cacheRead, cacheWrite, output, reason }`. Uncached input excludes the cache subsets: Claude reports it directly; Codex subtracts reported cache-read and cache-write tokens from cumulative input. An unreported kind stays null. `reason` is null for complete evidence or a sanitized reason code such as `session_log_unavailable`, `usage_fields_unavailable` or `cumulative_usage_reset`. These are usage counts, separate from throughput |
| `step`, `role`, `harness`, `model`, `effort` | the step that ran, its catalog role, and the tuple it used. A saved routing role is kept even when the installation later changes that step's kind; an unrouted participant uses the current registry. Older records may omit `step`; their step is their role. For Codex effort is the level sent on `thread/start` as `config.model_reasoning_effort` and on the first `turn/start` |
| `tuple`, `strategy`, `strategySource` | the routed pick, or `null` three times for an unrouted one |
| `spawnedAt`, `lastResultAt`, `endedAt`, `durationSec` | the lift, the latest `result` message timestamp (or `null` when none was sent), the participant's own end — that result, otherwise its dismissal, otherwise the close — and the seconds between the lift and that end |
| `throughput` | `{ outputTokens, generationDurationSec, tokensPerSecond }` when the harness reports output tokens with model-active generation duration or a direct tokens-per-second value; `outputTokens` sums sidecar output counts, while `generationDurationSec` is summed only with output counts from the same per-turn observations. A usable pair takes precedence; otherwise `tokensPerSecond` is a token-weighted mean of direct rates, not the last turn's value. Unavailable components are `null`, never zero. The current Cursor stop payload supplies output tokens only. Claude's `assistant.message.usage` and Codex's `event_msg.token_count.info` are usage records, not throughput-sidecar input: neither carries model-active generation time, and the Codex participant-owned rollout is deliberately refused as a source because it is outside the bus and coupled to the harness layout. A rate inferred from wall-clock gaps is an upper bound, not a measurement, and is not used. |
| `idleSec`, `idleSamples` | close-time mailbox idle seconds and the number of intervals behind that total, derived from warden notification/delivery marks and the open unread interval through close. An open interval is a lower bound; null means no interval is available. This is a mailbox wait measure, not model-active time |
| `deliveryLatencySec`, `deliverySamples` | close-time seconds from canonical message timestamps to mailbox-taken delivery, and the number of messages with a complete interval. Null when no complete delivery is available; message bodies are never projected |
| `turns`, `reviewRounds`, `questions`, `resultCount` | the bus traffic: messages it sent, `review` messages it received, and the `question` and `result` messages among the ones it sent. The legacy field name `turns` means protocol-message count; the run summary exposes it as `busMessages`. It is not model turns or model effort, and no model-turn count is stored. Counted from the canonical message records, not from `history/`, which holds only what a mailbox fetched |
| `windows` | one entry per limit window that applied to the tuple at spawn — `{ id, kind, scope, usedPercentAtSpawn, usedPercentAtEnd }` |
| `concurrentParticipants` | how many other participants of the task were live on the same harness when this one spawned |
| `dismissedBeforeDone` | whether the participant was dismissed from watch before the task closed |

**Run summary by role.** `telemetryStats(host).summary` groups persisted rows by opaque task key and role. Each role entry reports `records`, wall-clock seconds from `durationSec`, close-time mailbox `idleSec` and `deliveryLatencySec`, and bus counts; `bottleneckRole` is the role with the largest measured wall-clock total. A role never receives a `quotaCostPercent`: it stays `null`, with `quotaCostState` `ambiguous` only when validated run-wide window evidence has measured coverage for that role and `unavailable` otherwise. Run-level `quotaEvidence` retains each harness/window delta and its role coverage, marking overlapping or incomplete evidence `ambiguous`/`unavailable` rather than summing percentages; same-harness records without a matching window count as unavailable, malformed windows contribute no quota evidence, absent or invalid scopes never become account-wide, and per-role numeric fields require complete record coverage. `bottleneckRole` is null when wall-clock coverage is incomplete. `turns` contributes only as `busMessages`: no model-turn estimate or attached-session spend is promised.

`status` reads the current participant's routing metadata and names a declared step beside its catalog role on the routing line. `models calibrate` lists counts by step and catalog role inside each tuple key, so an account-scoped telemetry file keeps equal step names from installations with different kinds separate. Older records without `step` use their role as the step. Ratings remain per `(harness, model, effort)`.

The idle and delivery fields are projected at close from `health.json`, `supervisor.log`, the turn marks and canonical message timestamps while the task journal exists. A null means no complete timing source, not zero. The summary reads only persisted rows, so it remains available and unchanged after the task journal is pruned.

**The window delta is the evidence `quotaCost` never had.** A positive `usedPercentAtEnd − usedPercentAtSpawn` on the tuple's binding window is what that run spent, in the account's own unit rather than in money or in a rating. The spawn reading comes from the decision: a routed lift records `windows` on its participant — the applicable windows of the chosen tuple, the account-wide ones plus the scope covering the model, with the `usedPercent` they had at that moment ([Resolver](#resolver)). An unrouted lift records none, and its `windows` is empty rather than filled with something else. The end reading comes from the availability snapshot that `done` refreshes immediately before append (or from the cache for a direct telemetry read), and only while its window-bearing entry was checked within the sixty-second window TTL: past the TTL it is `null`, because a delta measured against an hour-old percentage is not a delta. This freshness check is deliberately separate from routing liveness: an exhausted entry may remain live for routing until its reset, or indefinitely when sticky, while its frozen percentage is still too old to measure.

**`done` refreshes telemetry windows before it writes.** The window TTL is sixty seconds, so the close automatically asks exactly the window-bearing harnesses represented by the records it is about to append, under the existing 15 s preflight budget. No other path (`status`, `dismiss` or the warden) probes for telemetry, and `models calibrate` still only reports how many runs carried no usable window. When a probe refuses or times out, the record carries `null` for that harness's end reading and `done` prints `telemetry: <harness> window not re-read (<reason>) — end reading absent`; for partial coverage it prints one line per missing window, `telemetry: <harness> window <id> not re-read (<reason>) — end reading absent`. The reason is `probe_failed`, a timeout (`probe_timeout`), `stale_cache`, `no_window_reading`, or a held entry's own reason such as `subscription_exhausted`. The close continues, so the missing value is visible at the moment it is created rather than only in a later calibration report.

**The delta belongs to the run, not to one participant.** Several participants of one account overlap in time, and a weekly window that moved four points while three of them worked does not say which of the three spent them. `concurrentParticipants` is that fact stated in the record rather than left to be guessed. `models calibrate` divides it in no way at all: it compares medians of the same shape across keys, so a concurrency that is roughly even across a person's runs cancels out of the ratio, and one that is not is visible in the field.

**What a record never holds.** No prompt text and no message body, no repository path, worktree or branch, no session id, no email, no token contents. Numeric token counts appear in usage and throughput evidence; no generated or credential token travels in the record. The record is assembled from participant and task journals that hold those private values, so it is projected field by field onto a closed schema. Task and participant identifiers are digests.

**Session usage.** At close, the reader opens only the transcript path recorded for the exact session identity, or the Codex rollout path in that participant's registry entry. The registry must match the task, address, session reference and full thread id. A Codex teamlead's root address resolves its child task's `orchestrator` registry entry only when both journals link back to each other and both participant records name the same harness, session reference and full session identity. The telemetry row keeps the root participant's opaque key. The reader uses the host's declared state home; it does not scan provider homes, guess a log path, call a harness or borrow an ambient identity. A closed reviewer generation retains its own validated log identity in the private journal. Older history without that identity stays unavailable.

Same-harness reviewer and teamlead relifts retain distinct recorded sessions in telemetry-only journal metadata before replacement. Teamlead relifts preserve the histories of both linked participant records. A reviewer rebind freezes that list on the closed harness generation and starts an empty active list; it does not change the reviewer result or bus-count boundaries. Each session contributes once. An unavailable earlier identity or log makes the generation's affected totals unknown, rather than reporting only its latest session.

Claude usage sums distinct assistant message IDs from each session. Repeated snapshots of one message contribute the maximum reported value of each kind once, in the generation containing its first occurrence. Foreign-session and non-assistant rows do not contribute. Codex uses the latest cumulative `token_count.info.total_token_usage` before the generation ends, minus the last cumulative reading before it starts. Repeated cumulative events do not add tokens; a reset or missing baseline produces null counts with a reason. Generation intervals share an exclusive end boundary. The first interval begins at the earlier recorded task creation or lift stamp; an attached root starts at task creation. Missing or invalid fields never become zero.

**Run report.** `promptobus stats [--task <id>]` prints one tab-separated row per persisted generation: participant, role, harness, model, wall seconds, each token kind and each bus count. `?` marks an unavailable value; the last column explains missing token evidence. With `--task`, existing journals resolve opaque participant keys to addresses; after pruning, the same counts remain under stable keys. Without `--task`, all persisted runs are shown. Older rows without token fields say `legacy_record_without_token_usage`. The command only reads telemetry and optional journal labels. The typed `telemetryStats(host, { task })` returns the same rows in `participants` and filters its role summary to that task. Neither report assigns money, a savings percentage or a share of a shared quota window to a participant. Cursor keeps its output-token sidecar counts; its input/cache fields and unsupported harness usage remain null with reasons.

The README summarizes the read-only report:

<!-- quote:../../README.md -->
```markdown
`promptobus stats [--task <id>]` prints persisted participant generations with wall time, token kinds, bus counts and reasons for missing measurements. It reads telemetry and optional journal labels without calling a harness.
```
<!-- /quote -->

The installed orchestration guidance states which generations are recorded:

<!-- quote:../../skills/orchestrate/SKILL.md -->
```markdown
`promptobus done` writes one local telemetry record per recorded harness generation of a participant with a model, plus teamleads and the root orchestrator with a recorded session identity or model.
```
<!-- /quote -->

The terms this section introduces — participant telemetry, telemetry record, window delta — are in [the glossary](../GLOSSARY.md), together with the rest of ADR-005's vocabulary.

**Growth and clearing.** One line per harness generation of a participant, a few hundred bytes each: a run of three participants a day is on the order of a megabyte a decade. `promptobus models` prints the count and the size so the number is visible without opening the file. There is no rotation and no expiry in this version — remove the file with `rm` and the tool starts a new one at the next `done`.

<a id="status-done-sweep-dismiss-history-prune"></a>

## Status, done, sweep, dismiss, history

An active root is followed by its children, indented with their own participant,
warden and mail lines. Children already done remain visible while the root is
active. `status --task <root-id>` includes its children; `--task <child-id>`
shows that child and names its parent. `done` on a root exits non-zero and names
each active child or unfinished child link. Close each child explicitly first;
there is no cascade. `done` on a child closes that task alone and keeps the
parent's teamlead record and mail.

A registered peer appears on its root's participant line as `peer:<slug> · peer task <id>`;
the task id names the other root, not a child of the one printed. A teamlead line reads
`teamlead:<slug> · child task <id> · address alias of orchestrator of task <id> · unread <N> here, counted there`:
its root slot holds root and sibling mail, and the child's `orchestrator` line beneath it counts that
slot with its own. An address alias line carries no channel state; the primary line does. The child's `root:<slug>` line reads `stands for the
orchestrator of root task <id>`. The MCP `task` reply prints the same phrases.

Participant lines for each piece follow the declaration: owner step, then gate steps in order. Pieces follow their first participant's journal position; governance participants retain their order relative to one another. A later re-lift may move a participant record in the journal without moving its line out of its piece. Each line still shows that participant's own session state. When a historical participant record lacks an explicit `harness`, proven origin (`sessionRecord` or digest-verified Codex `nativeStop` receipt) is shown as `harness <h> (proven from record)`; unproved records render `harness unknown` and an unknown session alarm without falling back to `claude`, and `stop` and `sweep` refuse unproved/unknown-harness records cleanly before invoking a driver. Participant status lines also distinguish `alarm: runtime stopped`, `alarm: runtime unknown`, and `context delivery: delivered | unknown` (which resets to `unknown` on `thread/compacted` compaction or a new launch generation).

`status` opens with the machine lease — `free`, the holder with address, task, command, since when and pid, or a lock left by a dead process — and one line per live waiter, before any task and also when none is active (§ Lease). Then it lists active roots and their children — each task header ends with the pipeline steps in order, `pipeline worker → reviewer → approver` without a declaration ([02-host § The pipeline declaration](02-host.md#the-pipeline-declaration)) — participants, unread counts, review-round/question/result counts, and warden health. A participant line includes `rounds N · questions N · results N` beside `unread N` whenever at least one of those counts is non-zero; the counts come from canonical message records, so they remain visible before any mailbox is fetched. A re-bound reviewer also names `harness <current>` and, for each closed generation, `prior harness <h> until <stamp>: rounds N · questions N · results N` — or `re-bound from <h> at <stamp>` when that generation sent none of those. The current line's counts start when the previous harness ended; the earlier counts stay on the prior clause, from the previous generation's end back to the one before it, or to the start of the address for the first. A participant lifted with `--strategy` also gets its routing line — the strategy, the tuple, the score, how old the availability snapshot was when the pick was made, and the warnings — read out of `metadata.routing` ([04-protocol](04-protocol.md)) through the accessor. That record also keeps `windows`: the applicable windows of the chosen tuple with the `usedPercent` they had at the lift, which is the starting value a later reader needs to say what the run spent. It is the resolver's own applicable set, and it is empty when the harness reported no window. The strategy envelope agreed before a run is therefore auditable during it, not only at its start.

A Cursor participant's liveness is judged by three signals, and a stall verdict needs all three quiet: the chat transcript growing, an instrumental process under the session's tmux pane, and a write in the participant's own worktree — the newest mtime among `git ls-files -mo --exclude-standard` plus its HEAD commit time (`lib/cursor-persist.js`). The third exists because the agent edits files inside one long call and spawns nothing, so the first two see a session that is working as one that is silent. It is positive only: a recent write lifts the verdict, its absence never raises one, and a session nothing writes for still stalls once the threshold passes. The verdict names each measurement and its span, so a silent transcript can be told from a dead session without opening the panel.

`done` closes the task. The mailbox owner may call it. Sessions on other harnesses are stopped unless `--keep-sessions`; native Codex work must already have confirmed terminal evidence. Journals of tasks closed more than `PRUNE_DEFAULT_DAYS` (14) days ago are removed on that last call. Before it appends telemetry, it probes the window-bearing harnesses represented by those records and may wait up to the 15 s preflight budget; a refusal or timeout leaves that harness's end reading `null` and emits the telemetry warning while the close still succeeds.

Before closing, `done` checks the driver of every managed session. A missing or
conflicting binding leaves the task open, including with `--keep-sessions`.
Cleanup reports unproved managed sessions as unconfirmed and skips inspection
and Stop. A retained Stop receipt by itself cannot identify a driver.

Native Codex close first verifies terminal evidence for every owned launch under
the task lock. Active, unknown, pending or unresolved native work refuses before
the task journal, telemetry or cleanup changes, including with `--keep-sessions`.
Call `stop <address>` first. Stop retains a digest-bound `metadata.nativeStop`
reference to its selected receipt before deleting the disposable session record.
Missing or mismatched proof is unresolved, not an idle session. A managed Codex
orchestrator stopping its own session receives a pending acknowledgement so the
requesting command can finish. Confirmation requires every actual command outcome
and app-server closure; an exact-launch finalizer then retains the proof and removes
the session record. Inspect status and participant proof from another authorized
session; the acknowledgement alone is not confirmation.

`abandon [<address>]` is the route for a session that harness already reports
dead and that has no Stop receipt. The mailbox owner calls it. The owner's
harness and model are whichever one named this session; the participant's
harness is whichever the record says. Neither side is fixed to one tool. With
no address, every participant in that state is retired, and a participant the
harness cannot be asked about is left untouched. A live session is refused and
nothing is written for it. The journal gains `metadata.abandoned`: when, who,
and `unknown` containing `stop-receipt`. It does not gain `metadata.nativeStop`.
`done` then accepts that participant only while a fresh read still says the
session is dead. A registry record whose holder or app process is alive still
refuses. Cleanup keeps a worktree whose work is not in the default branch, and
abandonment does not delete the participant's private home. A task on the BB
lifecycle is refused.

For a native teamlead, Stop retains the child orchestrator's original receipt proof
and a verified reference for the parent teamlead alias before retiring their shared
registry entry. Parent `done` and `sweep` require the current reciprocal link and
matching child proof. Partial proof publication keeps the registry for repeat Stop;
copying a child proof to an unrelated parent does not authorize cleanup.

Native worker and reviewer launches reserve their participant and actual
`metadata.nativeLaunchId` under the task lock before creating resource state.
The assignment watermark remains independent. Close winning first forbids
reservation; reservation winning first blocks close. A stale plan or late callback
from either harness cannot replace a current native launch or a confirmed Stop.
A repeated native `done` keeps
the first close stamps and does not run another Stop, telemetry or worktree cleanup.
`--older-than` on that repeat still previews or applies journal retention and does not
repeat the rest.
Other harnesses retain their existing stop-and-sweep behavior. Raw engine
`closeTask` remains a logical store operation; it has no physical-drain guarantee.

Native reporter recovery uses the same exact-generation terminal guard as worker
and reviewer recovery. Piece `sweep` also refuses unresolved native work before
removing participant files, worktrees or private homes. Artifact records stay. Close scans
task-owned native registry records even if no canonical Codex participant remains.
Piece sweep scans records owned by that task and selected address even if its
canonical seat was replaced by a legacy writer; other participants stay independent.

A synchronous preparation failure caught before the driver is invoked can release
only its current reservation. It records `metadata.nativeUnlaunched` as that exact
launch ID under task then ref lock, preserving current mail, worktree and any newer
generation or Stop. This permits retry or close without inventing a Stop receipt.
Once the driver has been invoked, a crash, missing record or failed launch is
unresolved and needs real terminal proof. The release does not infer non-execution
from registry absence. It does not remove a private home it never created.


The core close mark fences message publication: a send without a committed intent
refuses with `task-closed`, including one admitted before an artifact stream was
held. An earlier committed intent may finish and recover on the done task. Close
does not drain those streams or roll back public artifact records/adapter links;
another committed message or intent may already use them. See
[the fan-out boundary](04-protocol.md#fan-out).

The cleanup pass removes contact points for every address in each closed task, including
sessionless `user`. It removes mcp-configs, settings, Claude Code session records and
participant directories only for slugged addresses whose sessions are known dead. A user question and its answer stay in
the task journal after close.

**`done` sweeps all closed tasks when its cleanup pass runs**, because sessions outlive their `done` and a directory under a live worker does not leave: the next close tidies after the previous one. The order inside that pass is load-bearing. Sessions are stopped BEFORE the worktree walk — `git worktree remove` looks at dirt and at a lock but not at processes, so a directory would leave from under a live session whose `cwd` is inside it — and that also means a merged worktree goes in the same pass rather than on the next `done`. The walk then takes session state ANEW, after the stop: the driver registry remembers a parsed list until it is reset, and a snapshot from before the stop would show just-stopped sessions as live, leaving directories in place with an honest but wrong reason. The reset is conditional on something having been stopped, so a `done` with nothing to stop does not pay for an extra harness poll. Journal cleanup runs last, after both, because the walk reads the journals of every closed task and wiping them earlier would leave a directory an unnamed orphan. `--keep-sessions` is the switch of an irreversible action: the task closes, the sessions live on, and directory cleanup then says for each directory why it stayed. The worktree walk, the participant-secrets walk and journal cleanup used to each call `listTasks` on their own — three parses of every task journal per `done`, and a broken one warned about up to three times in one call. `done` now parses the tree once and hands the same list to all three; the worktree walk's own `worktreesSwept` mark still only skips its per-participant git work, not this shared parse.

A second session snapshot per task is not a second harness poll: the parse of `claude agents --json` is remembered until the cache reset, and `inspect` walks the in-memory list. Measured 2026-09-02 on a home with 20 closed tasks of 3 participants with sessions — 1 start of `claude` for the whole `done`, and 0.06 ms of CPU for the second snapshot over all 20 tasks. That is why each walk takes the snapshot it needs rather than threading one into the other, which would bind two independent cleanups together. A fully tidied task is marked and not walked again, or the cost of cleanup would grow with the run history; the mark is set only when the walk leaves no directory behind.

A worktree the walk leaves because the session state is unknown names why on that same line: the harness binary was not found or does not start, tmux could not be run, the registry could not be read, the registry home is named by nobody, there is nobody to ask, or the record carries no session reference. Those are the reasons `stop` and `sweep` already print, and the directory still stays. A session that is still alive is named as still alive, with no such reason.

**Process cleanup at close depends on the harness.** When cleanup is enabled, `done` dispatches Stop through `stopParticipant` for eligible live managed participants. The observations below describe the measured process shapes, not a guarantee about detached descendants.

Cursor's `stopSession` in `lib/cursor-persist.ts` snapshots the pane's process tree before running `agent persist stop`. Once it confirms the session is absent, it reaps the recorded tool children with `killPids` and the marked `worker-server` with `reapOrphans`. It earned that from a measurement: `agent persist stop` stops the pane in 0.14 s and leaves the turn's tool children alive, and an orphaned `worker-server` outlives even a normally finished turn by 11 minutes.

Codex's (`lib/driver-codex.ts`, `stop`) is not reached by `done` for live work, because a native Codex participant must already have confirmed Stop; that `stop` asks the holder to shut down within one deadline, retires the record only after terminal command accounting and sends no signal fallback ([05-drivers § Codex holder shutdown](05-drivers.md#codex-holder-shutdown)). Claude's (`lib/driver-claude.ts`, `stop`) runs `claude stop <id>` and waits for the record to leave the registry: it reads no process, walks no tree and signals no group. Whether it needs to is open — nothing observed says `claude stop` fails to reap a session's grandchildren, and nothing observed says it does. No reap is added on that silence; Cursor earned its reap from a measurement that showed the harness leaving processes behind.

**Measured, and it moved the question upstream of `stop`** (claude 2.1.263, 2026-09-12). The stand was a background Claude session lifted as a participant, a long-lived process started from inside its turn carrying a mark of the stand's own in its command line, the mark and never a program name as the scope, then `promptobus done` on the task. `done` closed the session — `session of participant worker:stand closed` — and the marked process was there in `ps` both before and after it, one occurrence each time. It is only an answer because the "before" reading exists: "nothing is left" is equally green on a stand that never started anything.

The columns are the result, not the count. `pid=30360 ppid=1 pgid=30358` in both readings — the process was already an orphan in its own process group before the stop, because `nohup … &` detached it and the short-lived tool shell died behind it. So neither shape the card proposed would have reached it: a tree walk from the pid `claude agents --json` names finds nothing, since the process is not in that tree, and `process.kill(-<session pid>)` finds nothing either, since the process group is not the session's. Only the stand's own mark found it, and a mark is not something the mechanism can put on a command a worker writes.

**What that leaves open is not `stop`.** By the time any driver is asked to stop a session, a detached descendant is already outside every handle the record holds, so there is nothing for `stop` to walk. The question is upstream: what the mechanism can use to delimit "the processes of this session" at all when neither the tree nor the group holds them. One candidate — lifting a session into a process group the mechanism creates, and sweeping by it — is a change to the LIFT, with its own cost, and is not made here. **The stand's own boundary, stated rather than left to be assumed:** its process was detached, so the case of a descendant still attached at the moment of the stop is not covered by it. That such descendants exist is likely; that they are the common shape is not measured.

Right after the close it appends telemetry records for recorded harness generations, including eligible teamleads and the root orchestrator ([Participant telemetry](#participant-telemetry)) — before the sweeps, because the run is over at the close and everything after that line may lawfully end in a warning. A telemetry file that cannot be written is itself a warning and never a refusal: the task is already closed and there is no undo.

It also sweeps the worktrees of every closed task, and a directory goes only when the branch's work is proven to be in the repository's default branch. The judgement is about content, not ancestry: a squash merge leaves none of the branch's commits in the base by construction, so the commit count says nothing on its own. Three measurements answer it, in this order (`lib/worktree.js`): whether merging the branch into the base would add anything (`git merge-tree --write-tree`), whether the base holds a commit carrying the branch's own patch (`git patch-id --stable` over `git diff <fork> <branch>`), and whether a commit of the base since the fork point names the branch head in its `Squash-of` trailer ([`namedBySquash`](#namedbysquash--did-an-acceptance-commit-name-the-branch-head)). The second exists because the first stops answering once the base moves over the same lines — which is exactly what the next worker landing on the same file does. The third exists because an approver who edits the content while squashing — a conflict resolved by hand, a card the acceptance archived — leaves the first two without a proof: `merge-tree` conflicts or finds the base without what the squash left out, and no commit of the base carries the branch's patch. It is asked wherever those two did not prove the work in, including where `merge-tree` proved it out, so a tree they recognise goes with the same words, and a named head takes with it whatever of that head the squash left behind. On a `remove` disposition, `done` removes both the worktree directory and the mechanism-created `worktree-` branch, using `git branch -D` because a proven squash is not ancestry-merged; its output names the measurement that proved it and both removals. Everything else keeps both, and the report names the state it measured: `merged as a squash`, `is entirely in <base>`, or `is not merged`. A squash whose content was edited while merging and whose acceptance commit names no head, and work taken as a series of cherry-picks, are not recognised and keep the directory and branch: it is cheap to delete and impossible to return.

**A contact point outlives its session, and neither of the two obvious ways to read it is right.** `tasks/<id>/wake/<address>.json` is `{address, socket, token, pid, session, at}`, one per address, and nothing in it distinguishes "this session is reachable" from "this session was reachable once" — the file's own name invites the first reading, and a reader counting files counts a killed participant as live. **The `pid` in the file is not a liveness handle.** `writeWake` stores `process.pid` of whatever process wrote the file, which for a Claude participant is the Stop hook that exits immediately after; measured 2026-09-12 over a live store of nine contact points, eight named a pid that was already `ESRCH`, and five of those eight belonged to sessions that were demonstrably alive. Checking that pid would report almost every live participant dead. **The socket is the handle, and it must be read as a path.** A Codex address carries a `#<n>` thread suffix on one socket file, so `existsSync` over the whole address is false for a live Codex point: in the same measurement the raw check called both live Codex reviewers gone, while the path before the `#` separated all nine correctly — eight live, one gone, and the one it called gone was exactly the participant whose process had been killed. `status` therefore reads the socket path, not the address and not the pid, and marks a line it cannot vouch for: `alarm: socket handed over <at> — STALE: the socket it names is gone`. The same reading now backs the orchestrator's own line, which had been checking the raw address and was right only because that participant is never Codex.

**A Claude Code relift drops the dead session's contact point, so a fresh lift is not read as deaf.** In the step that binds the new session — `bindBeforeLaunch` with the chosen session id, or the rebind a teamlead relift applies — the lift removes `wake/<address>.json` when it names another session. For a teamlead that is its child task's `orchestrator` point, the one point of its mailbox, and the relift also removes the root `wake/teamlead-<slug>.json` an earlier release wrote, since an address alias keeps no point of its own. The warden then finds no contact point rather than one held by a foreign session, which it would neither knock nor stop reporting as a deaf channel. A Codex or Cursor lift binds a session-record pointer and no session id, so it drops nothing: a failed lift leaves the old point in place, and the new session's own writer replaces it — the Codex lift and holder after the thread binds, the Cursor turn-end hook. Until the new session hands its point over, within the spawn grace, the participant's line reads `alarm: awaiting the handover of the session lifted <started>`; a self-wake refusal the warden has recorded still prints its reason instead. A handshake the session record refused prints `HANDSHAKE REFUSED: session <id> presented this participant's session record at <time>, bound to <id>` on the same line ([02-host § Session identity](02-host.md#session-identity)).

When a rebind replaces the **child** `orchestrator`, the journal records the accepted generation with the new owner. The warden starts a fresh health entry for that generation. `status` ignores predecessor marks, including an untagged mark from an older warden or a late result from a round already in progress. A failed knock for the accepted generation still prints its reason. The [teamlead fixture](../../test/promptobus-teamlead.test.mjs) reads the child line between rebind and the first knock, then checks a refusal for the new session. Neither reading is evidence of native Stop.

Claiming the child mailbox from another session also starts a fresh health generation; a claim by its current owner keeps the existing verdict. This changes neither the native launch ID nor its Stop receipt. The first new-generation warden round can replace the previous address entry in `health.json`, including timestamps used as a telemetry fallback. That file is not a history of earlier generations.

`dismiss <address>` drops a finished participant from watch. The task mailbox owner does it, or an approver of this task holding its own recorded session — the proof `sweep` and `stop` share.

`stop <address>` closes ONE participant's session and leaves the task open. The task mailbox owner stops it, or an approver of this task holding its own recorded session — the same proof `dismiss` and `sweep` use; `done` stays the owner's alone. It refuses an address that is not a participant of this task and a participant lifted `attached`, whose session is a person's own window the mechanism never owned. A managed root orchestrator is stopped through its driver. An absent session is ordinarily a no-op; Codex retains a stale record whose final command accounting is unknown rather than treating process absence as confirmed cleanup. A session whose state could not be read is not that, and `stop` refuses it with exit 1, on any harness, and says why: the harness binary was not found or does not start (the line names what was looked for), tmux could not be run for a Cursor participant (named the same way), the harness registry could not be read, the harness's registry home is named by nobody (the Cursor and Codex refusal), or there is nobody to ask. A record with no session reference never gets this far — it was not started by this mechanism, and the command refuses it earlier. The line says nothing was stopped and the session may still be running; exit 0 there used to report success over a state nobody read. A managed Codex root requesting its own Stop can receive exit 0 while completion is pending. Another authorized session must check the retained Stop proof. Unconfirmed synchronous Stop returns exit 1 and retains the record. Confirmed Stop retires the disposable session record through the driver.

Across harnesses, requesting Stop is not evidence that the disposable session
record was retired. A refusal or unresolved attempt leaves that evidence intact;
it also does not dismiss the participant from watch.

For Codex, Stop closes new model dispatch and waits under one bounded deadline for in-flight starts, terminal turns/command items, durable selected output and app-server exit/output closure. An interrupt ACK, empty background-terminal list or missing holder PID is insufficient. Unknown exits, refusal, broken streams or persistence failure return exit 1 and retain the launch record/private home. Selected lifecycle receipts are retained outside `CODEX_HOME`; they do not reconstruct an unavailable original tool result or complete original streams. A genuine nonzero command exit remains nonzero even when its termination is accounted. See [Codex holder shutdown](05-drivers.md#codex-holder-shutdown).

`sweep <address>` cleans up after ONE accepted piece and leaves the task active. It is the verb [ADR-017](../adr/adr-017-the-owner-gate-is-a-positive-proof.md) chose over a flag on `done`, for the reason [ADR-012](../adr/adr-012-stopping-one-participant-is-a-verb-of-its-own.md) gave: `done` promises the whole task, and a subset flag makes every one of its promises conditional on a flag the reader has to notice.

**Its gate is not the owner gate of `done`, and `dismiss` and `stop` now stand on this side of that line.** Acceptance runs in the approver's session, not the orchestrator's ([ADR-024](../adr/adr-024-approver-acceptance-in-own-worktree.md)), so the command admits the task mailbox owner or a participant of this task with role `approver` whose recorded session is the calling one — proven the same way direct worker↔approver traffic is proven, by the session on the participant record, and read from the one home the three cleanup commands share (`approverHere` in `lib/store.js`). Nobody else. It refuses the orchestrator, which owns the task rather than a piece of it, and an address that is not a participant, naming who is. A session that is not dead refuses too, before anything is touched: `git worktree remove` does not look at processes, and the directory would leave from under a running `cwd`. The refusal names `promptobus stop <address>` as the step before it. A state that could not be read refuses too, on a line of its own that says why: the harness binary was not found or does not start, naming what was looked for — the host's own reason, `claude on this process's PATH`, or the path with its error code; tmux could not be run for a Cursor participant, naming where it was looked for ([05-drivers § Cursor: tmux by absolute path](05-drivers.md#cursor-tmux-by-absolute-path)); the harness registry could not be read (`claude agents --json is unreadable`); the harness's registry home is named by nobody; there is nobody to ask; or the record carries no session reference. All but the last are about the observer, not the session, and the line says to repeat the sweep once `status` reads it. A record with no reference will never read, so that line names the way out instead: close the session from the harness and remove the tree by hand, or lift the participant again so its record carries one. One "session is unknown" used to cover all three, and sent a reader after a dead or mis-addressed participant when `claude` was simply not on a lifted session's `PATH` — which the state query no longer depends on: it runs the binary the host names, the lift's own door ([05-drivers § The harness binary after a lift](05-drivers.md#the-harness-binary-after-a-lift-the-lifts-door-not-path)). `status` prints the same reason on the participant's line.

**What it removes.** The participant's worktree and the `worktree-` branch the mechanism created, on the same measurements `done` uses and no other. Its files in `workers/` — the mcp-config, the settings file, the Claude Code session record and the temporary stands — and its contact point under `wake/`. Artifact records, `files/` entries and blobs stay with the task journal until `done` removes that journal.

**What it never removes, and this is a check rather than a comment.** The journal, the canonical messages, the mailboxes, the warden log, `health.json`, `stalls.json` and the `waits/` sidecars. Those are exactly what `recordTelemetry` reads at `done` to write the rows a strategy is built from ([Participant telemetry](#participant-telemetry)), so a sweep that took one of them would blank that piece's telemetry row silently. `keptPaths` names them and `keptBy` refuses a removal aimed inside any of them; the suite runs the guard on both answers and then closes the swept task and reads the row back.

**A piece whose merge is not provable keeps its tree and its branch.** One proof gates those two. Artifact records, `files/` entries and blobs stay whether or not the merge is proven: they are the journal's, and `done` is what removes the journal. The secrets in `workers/` still go: they are gated on the session being dead, not on the merge, exactly as in `done`.

**The `brief-<slug>.md` and `review-<slug>.diff` of the piece stay.** They are evidence, not product: the brief says what the participant was asked to do and the diff says what the reviewer read, and together they are why the piece was accepted. A sweep that took them would leave the acceptance without its grounds. Gate and handover records in `files/` stay for the same reason.

`history` prints read mail, oldest first. Default limit 50. `--all` drops the limit. It does not mark mail read. Its unit is an ENTRY, not a message: one message sitting with two people yields two entries, and the limit counts entries, so a page boundary may legally split the entries of one message — the cursor is opaque and carries the full order key.

The timestamp at the start of an entry is the stored UTC message recording time, including milliseconds. It does not come from the task ID or the time the journal was opened.

Journal retention runs at the end of `done`. Tasks closed more than `PRUNE_DEFAULT_DAYS` (14) days ago are removed, together with their attachments and participant mailboxes. Telemetry stays: it is written outside the task journal. `--older-than <days>` previews that removal at the given age and deletes nothing; `--yes` applies the preview and is refused without `--older-than`. The threshold comes from a measurement and from why the journal is kept at all: a live workspace held 54 tasks and 18 MB on 2026-08-30, against 40 tasks and 11 MB on 2026-08-28 — about 3 MB a day of dense orchestration — and people return to a finished run's mail in days, not weeks. The dry run names each task, its size and its artifact count, and its delete line is `done --task <id> --older-than <days> --yes`. Artifacts leave with the journal, not at `sweep`.

## Message-order rebuild

```sh
promptobus message-order rebuild
```

This explicitly reconstructs the host-selected store's durable message-order
head. Stop using older writers against that store before upgrading its writers;
they do not honor the new commit lock or logical head. The operation starts no
harness, consumes no mail and rewrites no retained message or history cursor.

Ordinary new message/fence allocation reads a valid head in constant space. A
missing head initializes only when a strict scan proves no retained messages,
intents or assignment boundaries. A populated missing head or malformed state
requires this explicit rebuild. It reads raw canonical records, open intents and
all retained `metadata.assignmentAfterId` boundaries, preserving a higher valid
head. An unreadable/partial scan or unsupported head format refuses; a tolerant
task listing is not proof of an empty store.

Rebuild preserves deterministic legacy ID order; it cannot recover historical
commit order that earlier IDs/timestamps lost under clock rollback. A coherent
external restore of an older valid head is not detected by the normal bounded
read. These are process-crash semantics, not fsync or power-loss guarantees. See
[message ordering](04-protocol.md#messages-names-order-and-what-a-read-marks).

## Report

`promptobus report --task <root> [routing flags] [--dry-run]` lifts one `reporter`
at the install root. Explicit `--harness` accepts `claude`, `codex` or `opencode`. It refuses a child task, a closed task,
or a second live reporter. Cursor is refused because its project layer would
mutate the install root. Codex uses a private home, a read-only sandbox,
and a thread override disabling project hooks; no project file is written. `--dry-run` prints
the session, MCP, deny list and prompt plan without writing a participant
or starting a harness. When `--model` has entries in the merged catalog, at least one must match the selected harness. An unrated model does not trigger that check.
OpenCode requires 2.3.2 and a provider/model. Its private configuration denies tools by default.
Without a strategy, name the harness if more than one can start the role. Automatic routing
starts with the host's declared harnesses except Cursor, then filters for the reviewer
role. The shipped catalog admits Claude and Codex reporters. Its OpenCode tuple
is worker-only. An overlay can adjust ratings and priority but cannot add a role.

Before writing launch files, `report` records a pending reporter under the
task journal lock. A second command refuses if the reporter changed while it
planned or the first launcher is still alive. A pending record can be retried
after its launcher exits and the harness confirms that its session is gone.
The lock is released before the harness starts, so messages to the task continue
during the lift. Each reporter `promptobus_status` call refreshes the harness
session list before printing it. A Codex reporter is bound to its native thread
before its first model turn. A Claude lift matches the session id printed by
its own `claude --bg` against the harness list, even when another reporter
session has the same name. If the launch prints no id, `report` refuses and
warns that an orphaned session may remain; it stops no session by name. If
the pending reservation changes during launch, cleanup stops only that
launch's matched id.

The Claude Code reporter's settings deny the reviewer's Edit, Write, NotebookEdit, Bash,
WebFetch and WebSearch tools, plus `mcp__promptobus__promptobus_send` and
host-classified external MCP writes. Its MCP entry names the root task. For Codex, the read-only sandbox and server `disabled_tools` replace Claude-specific tool denials. File mutation approval requests are denied too. A 0.158.0 live reporter completed digest, status and task reads, listed five bus tools with send absent, and left the install-root snapshot unchanged. [Live evidence](../../test/fixtures/codex-app-server/0.158.0/Reporter-0.158.0-2026-10-01.json).
The reporter reads `promptobus_digest` for the same JSON page as
`digest --json` and `promptobus_status` for live session state, then answers
the person in its own window with the source message id. A `result` in that
page is a participant report, not acceptance.
If the journal does not answer, `promptobus_ask` sends a question as
`user` to the root orchestrator. The tool returns the question id; a later
`promptobus_ask` call with `answers: true` and `after: <id>` reads later
answers without taking them from the user mailbox. It never forwards or
filters worker status for the orchestrator.

`report --task <root> --question <text>` sends a human follow-up to
the bound reporter and prints only the matching completed reply. It refuses launch flags
and never starts another reporter. It is an on-demand answer, not delivery into the human's
Desktop conversation. [Observe](#observe) reads activity only for the already bound mailbox owner.
See [Reporter question channel](reporter-channel.md).

`status` lists the reporter beneath its root. `done` of that root stops
a Claude Code reporter with the other managed sessions, unless `--keep-sessions`
was chosen. A Codex reporter needs confirmed Stop before that `done`, as every
native Codex participant does. The reporter owes no bus answer: its answer is spoken in its
window, so the Stop guard does not wait for a `promptobus_send` it cannot
make. These instructions are the lift's copy of the reporter rules in
[`skills/orchestrate/SKILL.md` § Reporter for the person](../../skills/orchestrate/SKILL.md#reporter-for-the-person).
The same prompt carries the wording rule, because a Claude reporter is denied the shell and cannot open the skill (`lib/prompts/roles.ts`, `reporterAnswerStyle`):

<!-- quote:../../lib/prompts/roles.ts -->
```typescript
export const reporterAnswerStyle = `Word that answer so the person can read it with the queue closed. Name a task by its number and its title, never by the number alone: the title goes with the first mention in a message, in every heading and in every table row; later mentions in the same paragraph may use the number alone. Use no term or abbreviation you introduced yourself (a worker slug, "piece", a review code). A participant address and a review code never reach the person without a plain description of the work. A definition new to the person is used only after they confirm it.`;
```
<!-- /quote -->

## Digest

```
promptobus digest [--task <id>] [--json]
```

`digest` reads active root tasks and their children in tree order. `--task` selects the named task's root and all its children, including when the named task is a child. The command reads the task journal and the status machinery's persisted health and stall marks; it does not inspect or start a harness. A reported stall is the last mark written by the warden, not a fresh session poll.

Each task block lists participants with the first non-empty line of their latest `status` and its age. It lists every open `question` with its addressee, text and age, placing questions from `user` first. An `answer` from the addressee to the sender closes that pair's earlier questions; a `status` does not. A root orchestrator and its teamlead write both directions in the root journal: root mail to `teamlead:<slug>` stays there, and the child's sends to `root:<root slug>` are written there as `teamlead:<slug>`, so the pair closes within one journal. In a child journal an earlier version wrote, the pair spans two journals: a root question delivered into the child as `root:<root slug>` is closed by a newer `answer` from the bound `teamlead:<slug>` to the root's `orchestrator`, and a teamlead question in the root is closed by a newer `answer` from `root:<root slug>` to the child's `orchestrator`. A primary address's `unread` counts its whole participant mailbox; an address alias's counts its own slot. A peer question arrives in the other root's journal with its `originTask` id. Its routed answer arrives back in that origin task's journal and records the answering root as its own `originTask`. The digest closes the question only when the answer is newer, its destination `task` equals the question's `originTask`, and its own `originTask` equals the question's destination task. A later peer link to a root with the same slug cannot close the earlier root's question. A legacy peer question without `originTask`, or a possible legacy answer without it, is shown as `UNRESOLVED PROVENANCE` rather than claimed open or answered. JSON carries `state: "open"` or `state: "unresolved-provenance"` and includes `originTask` when recorded. The person may ask a child task's orchestrator, so the question stays in that child's block. `SILENT` starts at the warden's first actionable unread mail, falling back to the unread start for older escalation marks. `UNANSWERED` comes from the same debt predicate as `status`; the orchestrator's user debt is visible before it reads the question. Status bodies do not enter the digest beyond the first-line accessor.

Pieces are grouped by the current pipeline step. The shared slug of the step participants names one piece. The first recorded participant sets its starting step, so a standalone review starts at its reviewer. A result committed after the current causal assignment boundary and any later task assignment advances it to the next declared step, even if that step has not yet been lifted; a newer assignment makes that participant current again. A fresh reviewer launch reserves a new boundary without sending a synthetic assignment message, so its earlier result does not advance the piece. Missing legacy causal evidence cannot be replaced by timestamp comparison. Strict committed facts refuse unresolved intents or broken records rather than selecting an older visible result. If every step has reported, the text says `all steps reported`. `--json` prints the same page as one document with `schemaVersion: 1`, `generatedAt`, task blocks, participant states, questions, and pieces; [digest.schema.json](../../schemas/bus/digest.schema.json) is its shape. Wall-clock ages remain measurements; `ageSeconds` is measured at page creation and is never negative.

## Observe

```sh
promptobus observe --task <id> [--after <cursor>] [--wait <seconds>]
```

The command requires the selected task's bound orchestrator, verified by the existing
[command-path session identity](02-host.md#session-identity) and the selected task's
recorded harness and owner. `--task` selects one journal; it does not authorize access.
Any declared task, role or store scope must agree. A child task's owner may instead declare its parent task and its `teamlead:<slug>` address, as a teamlead's own environment does: the parent's teamlead record at that address must name this child and hold the calling session. The owner check above still applies. A root owner cannot see child mail
through the root, and a child owner cannot see its root or siblings. An unbound, ambiguous
or foreign caller is refused. A cursor grants no access.

The JSON page includes canonical `status`, `question`, `answer`, `result` and `review`
messages sent by or addressed to that orchestrator in that journal. Observation does not
take mail, claim an address, recover the store, answer mail, or start a participant. The
reader accepts only owned directories and regular files within the store: no symlinks,
at most 16,384 entries per scanned directory, and at most 1 MiB per task or message record,
256 KiB for stall marks, 4 KiB for the message-order head and 32 MiB per poll. Each poll
rescans the selected journal from its start, not from the cursor, so paging does not lower
these totals. Past one of these
limits observation of that task is refused on every poll. Platforms without the required
owner and no-follow checks are refused.

Without `--after`, the feed starts at the oldest retained matching message. After showing
a successful page, use its exact `nextCursor` with the same task, store and owner; only save the new
cursor after showing that page. A page contains up to ten messages in commit-id order, not
wall-clock order, with `id`, `task`, `at`, `type`, `from`, `to`, `body` and `originTask` when
recorded. `truncated: true` means only the first 2,000 code units of the body are shown.
Fetch another page immediately if `more` is true. The final page also returns `changes`:
new or changed persisted stall marks, cleared stalls, and observed task closures. These are
samples, not ordered bus messages; they have no canonical message id and can miss a state
that changes between samples. A cleared stall time is unknown. A `result` remains that
sender's report; a worker result and a reviewer pass do not prove acceptance.

`--wait` takes 0–20 whole seconds (default 0). It bounds retry scheduling, not total command
time: a poll already started must finish scanning the selected journal. The command returns
early on activity or closure, and prints `status: "idle"` when the last verified snapshot
has no changes at the deadline. `closed: true` means the selected task is done and no further
page is queued. An unreadable or stale snapshot exits 1 with no page or new cursor. A busy
store-wide order fence can reflect any writer; an unresolved fan-out in the selected journal
instead reports that journal incomplete. Both conditions can be retried within the wait;
keep the last successful cursor on refusal. A task or stall record that a writer
replaced atomically while it is read is re-read up to three
times at once, then retried within the wait the same way; every re-read repeats the owner
check. A closure is reported once, on the final page that follows it. There is no model turn or wake request.

### Desktop observation and idle wake

An ordinary Codex Desktop conversation does not hold the managed orchestrator's identity,
so `observe` refuses it. Direct active-turn delivery of journal bodies to that conversation
is blocked until a supported, scoped authorization route is established. Do not copy session
variables or claim the mailbox to work around the refusal. Use the existing [Digest](#digest)
projection for a progress snapshot or [Report](#report) for an on-demand reporter answer.
Neither is automatic chat delivery. A `status` from the orchestrator to `user` can name a
decision; the person can relay their answer with `ask "<text>" --task <root>` from a plain terminal.

Promptobus does not wake an idle Desktop conversation. No supported call targeting that
existing conversation is established here: `turn/start` in the holder addresses the managed
thread, and a reporter question addresses the reporter thread. Neither proves a Desktop
notification. Both active-turn visibility and idle-chat wake remain unmeasured in Desktop.

For a live check, use a disposable workspace and conversation on an authorized Desktop
stand. Record the Desktop build, `codex --version`, `promptobus --version`, the implementation
revision and the managed and human thread ids. Send fixture mail without an observer to
reproduce the baseline, then verify the unbound Desktop attempt at `observe --task <root> --wait 20`
returns no page. If a scoped Desktop route becomes available, repeat in an active turn and
capture which two worker statuses, decision question, result, review and stall or state change
appeared, matched to canonical ids (or the stall address and time); verify acceptance separately.
Compare the owner and unread message ids before and after with delivery held constant, and
verify mail on an unrelated active root stays out. For idle wake, end the Desktop turn, send a new
uniquely identifiable status using the managed participant's normal send tool, and watch the
same Desktop chat for 60 seconds without prompting it. Record the action, its outcome,
canonical id, whether the managed thread received the wake, and whether Desktop showed the
status or began a new turn. If there is a documented Desktop-specific wake action, test it
separately and record the exact action and result; an idle negative control cannot rule out
an untested mechanism. A CLI result is not evidence that the person saw the update.

## Lease

```
promptobus lease [--as <address>] [--task <id>] [--key <clone-root>] [--wait <seconds>] -- <command…>
```

Optionally runs one explicitly controlled measuring command under the machine lease ([01-overview](01-overview.md) § Machine lease, [ADR-018](../adr/adr-018-the-bus-leases-the-machine-for-measurements.md)). It needs no store and no task: `--as` and `--task` are what `status` and a waiter print about the lease holder, and they are not checked against the journal. The preambles name the optional command with both display fields filled in. Independent ordinary suites and gates need no machine lease after worktree, output, tmp and writable-cache isolation. The lease coordinates cooperating callers; it is not command authorization or a host scheduler.

With `--key <clone-root>`, the same wait bound applies to a separate named-directory lease, including publication. The path must name an existing directory; `realpath` supplies the canonical key, so a symlink to one clone shares its lock. Different clone roots and the machine measurement lease do not block one another. Approvers retain this form around the final `git merge --ff-only` into the clone root. Other callers may name an existing directory for an actual shared mutable resource or a controlled measurement scope; all relevant competitors must use that same key. Intentional parallel children belong inside one outer scope, without reacquiring its lease. `status` lists the machine lease; a keyed waiter names its holder in stderr. Keyed publication needs a POSIX shell and refuses before the command on Windows.

- **The directory.** The lease directory is created with mode `0700` when absent, then checked with `lstat`: a symbolic link, something that is not a directory, or a directory owned by another uid is refused with exit 1 and `your command was not run`, naming the directory and the remedy — remove it, or point `PROMPTOBUS_LEASE_DIR` at a directory of your own. Nothing is created inside it first. Windows has no uid to compare, so there only the first two refusals apply.
- **Taking.** The lease is the directory lock `machine.lock/` under the lease directory, with the wrapper's own pid in its owner file. A lock whose pid is gone is dropped by the next taker. Callers register before trying the lock. Under the lock, only the oldest live waiter by `since` may run; equal timestamps are ordered by pid. A later caller yields even if it retries first. Keyed leases use the same waiting order within their own key.
- **Waiting.** While another process holds the lease, the command polls every 250 ms and prints to stderr `machine lease is held by <address> (task <id>) · <command> · since <time> (<age>) · pid <n> — waiting, up to <bound>`, once, and again only when the lease holder changes. The line waits for the holder's record: a holder caught between creating the lock and writing `holder.json` would be named by nobody, and that pid would not be announced again. Its `waiters/` record keeps the original `since` across retries and is removed when it stops waiting. Reading the lease removes a dead process's own regular `<pid>.json` file, including an empty or truncated registration. A parsed record must match the filename pid; live incomplete writers, unrecognized names, foreign files and symlink entries are preserved.
- **Reading.** `status` and lease reads validate the root and waiter directories with the same type, symlink and uid checks before cleanup, including `key-waiters/` for a keyed lease. A rejected directory produces an explicit refusal; a missing directory is not created.
- **The bound.** `--wait` in whole seconds, default 1800. Past it the command fails, exit 1, with the same line ending `— waited <span>, the bound; your command was not run`. `--wait 0` refuses at once if the lease is held.
- **Running.** The command runs with inherited stdio, in the caller's directory and environment, without a shell: pipes and `&&` go inside `sh -c '…'`. `lease` exits with the command's own exit code, or `128 + signal` when a signal ended it. SIGINT, SIGTERM and SIGHUP sent to the wrapper are forwarded to the command, and the lease is released only after the command has exited.
- **What it does not cover.** A wrapper killed with SIGKILL leaves its command running, and the lease is dropped by liveness while that command may still load the machine. A `lease` nested inside a leased command waits for the outer one until its bound.
- **Keyed recovery.** A keyed command starts through a POSIX shell that writes its own pid into `child.pid` before replacing itself with the command; the command arguments remain literal. A keyed lock is reclaimed only after both the wrapper and command pids are dead. A killed wrapper with a live command keeps the next publisher waiting. If the wrapper is dead and the child pid was never recorded, the next publisher refuses with the lock path and an explicit recovery instruction: verify that both processes are dead before removing the lock directory. The machine lease retains its wrapper-pid recovery rule.

The lease bound refuses before the command runs. This differs from a failed command launch, and from a `git merge --ff-only` refusal after the publisher has started.

## Link

```
promptobus link <task-a> <task-b>
promptobus unlink <task-a> <task-b>
```

`link` joins two active root tasks. Each task needs a valid `adapter.slug` and a recorded
owner session. Task A gains `peer:<slug-of-b>` bound to B's owner session; B gains
`peer:<slug-of-a>` bound to A's. `unlink` removes those two participant records and leaves
canonical messages, inboxes and history in their task journals. Both commands require the
calling session to pass the positive [owner gate](#ownership--the-owner-gate-of-done-stop-and-dismiss)
for at least one named task. A stranger, a child task, a self-link or a conflicting peer
address is refused before either journal changes. With both journals present, repeating
either command is safe.
If one root's journal has been pruned, its former owner cannot be checked there. The
surviving root's owner may `unlink` the pair only while its peer record names that exact
missing task id. This removes the surviving record and lets a new root use the same slug;
mail still held by the surviving root stays in its journal.

After linking, `send peer:<slug-of-b> --task <task-a> --type question --body "…"` writes
into B's orchestrator mailbox as `peer:<slug-of-a>`. The reply names B's task and the
destination message id. The reverse direction uses B as the source. The same destination
rule applies to `promptobus_send`, with the destination task's normal actionable-mail wake rules.
`question`, `answer`, `status` and `artifact` are the allowed types; an artifact goes into
the destination task's files. `task`, `result` and `review` are refused. An owner can also
name the other task directly with `--task` and send from the peer address it holds there.
Each delivered message is canonical in the destination task's journal. A link that has only
one of its two records after an interrupted write admits no peer route; repeat `link` or
`unlink` to finish that pair.

## Send

```
promptobus send <address> (--body <text> | --file <path>) [--type <type>] [--task <id>] [--artifact <file>]
```

Writes one bus message (`lib/send.js`). `--file` reads the body from a file; naming both `--body` and `--file` is refused with both flags named. `--type` defaults to `status`; `--artifact` attaches a file as `artifactPath` does on the tool. The task comes from `--task`, then `PROMPTOBUS_TASK`, then the session's binding, then the only active task — the same order as every other command. A send that a child's `root:<root slug>` or a peer address delivers into another task prints that task, the address it landed as, and `via <address> of task <id>`; the MCP reply carries the same three. A send to an address alias, such as `teamlead:<slug>` in the root, lands in that task and also starts the warden of the participant's primary task, which knocks for it.

**There is no `--from`.** The sender is the participant of the named task whose recorded session this process provably holds ([04-protocol § Addresses](04-protocol.md#addresses), [ADR-019](../adr/adr-019-session-address-per-task-lands.md)): the `orchestrator` by the task's recorded owner, any other address by the `sessionId` its lift wrote, or the short `session` by prefix when no full id is on record. The MCP tool `promptobus_send` resolves its sender with the same function (`senderFor`, `lib/store.js`), so the two doors cannot disagree. Each refusal says what could not be proven:

| case | refusal |
|---|---|
| the process names no session — no harness identity at all, or two of them contested ([02-host § Session identity](02-host.md#session-identity)) | `this process cannot name its own session — <the resolver's reason>` |
| `PROMPTOBUS_ROLE` names an address the task does not have | `… which is not a participant of task <id>` — nothing is registered |
| `PROMPTOBUS_ROLE` names a record bound to no session | `«<address>» of task <id> carries no session binding — its record is legal to read and illegal to send as`: a new lift binds before launch; an older or failed lift may leave an unbound record that must be repeated |
| `PROMPTOBUS_ROLE` names a record held by another session — on its declared task or any other | names the declared address, the session on its record and this one |
| the session holds two records in the task and no declared role names one of them | names both and asks for `PROMPTOBUS_ROLE` |
| the session holds no record in the task | names the owner the task belongs to; writing as `orchestrator` would borrow it |
| the task records no owner | nobody can prove to be its `orchestrator`; a participant bound by its lift still sends |

**`PROMPTOBUS_ROLE` is a hint.** When it names a record the session holds, it picks that record on any task — it grants nothing, it chooses among what is already proven. It binds only on its declared task: when the call's task is `PROMPTOBUS_TASK`, or when no task is declared, the sender must be the declared address. On any other task a hint the session does not hold is ignored and the record alone decides. That is what lets one session hold two addresses — `orchestrator` in its own task and `teamlead:<slug>` in its parent's — and send as each in its own task.

**A task with no recorded owner has no provable orchestrator, and no claim route either.** The owner is written when a session that names itself opens the task; `promptobus_mailbox {claim: true}` refuses an ownerless task on purpose, because a claim there would switch the owner gate on for every other session after the fact ([ADR-017](../adr/adr-017-the-owner-gate-is-a-positive-proof.md) § 2C). Such a task still takes mail from participants its lifts bound.

**A lift binds its record before launch.** Claude Code gets a chosen UUID through `--session-id` and a session-record pointer its MCP handshake binds the session's own id through; Codex and Cursor bind the exact session-record pointer, which their MCP children can prove while the harness id is still null. The post-launch persist adds the harness id without removing that pointer. A failed lift clears its prelaunch binding; a record with none is legal to read and cannot send. If a Claude lift has no chosen UUID and neither `claude agents --json` nor the `--bg` output names its live session, the lift is refused with a route to stop and repeat it. The stands send on turn 0 without a binding wait.

**A refused route says where the message may go.** A send the routing policy refuses, and a send to an address the task does not list, end with ` · you may write: <list>`: every address the sender's mailbox may write, with its types and the task to name, two routes to one participant joined by `or` ([04-protocol § Addresses](04-protocol.md#addresses)). `promptobus_task` prints the same list on its `you may write:` line.

A successful send starts the task warden, as every other write path does; a refused one writes nothing and starts none.

## Ask

```
promptobus ask "<text>" --task <id> [--to orchestrator | teamlead:<slug>]
promptobus ask --answers --task <id>
```

`ask` is the person's terminal command. It registers `user` without a session on first use in the addressed task, then sends a `question` from `user` to that task's `orchestrator`. `--to orchestrator` is the default. `--to teamlead:<slug>` looks up the linked child of the named root task and asks that child's `orchestrator`; read its answers with the child task id. The caller must name `--task` even when one task is active.

The command refuses a process carrying `PROMPTOBUS_ROLE` or a harness session identity according to the [ADR-019 resolver](../adr/adr-019-session-address-per-task-lands.md). This includes the reporter and any Codex or Cursor MCP session record that proves the process's home, task and address; both sending a question and `--answers` refuse before touching the `user` mailbox. The refusal names every identity candidate and warns that a participant shell can inherit its parent's session identity. A plain terminal may use `PROMPTOBUS_HOME` to select the store. `ask --answers` consumes the `user` mailbox in the named task, prints each body, and prints an empty mailbox on the next read. The reporter's separate MCP ask tool is the sole participant exception; the CLI rule still holds.

## Guard and warden

Readable `status` alone in an orchestrator mailbox does not knock, retry a knock, or escalate to `SILENT`.
The messages remain unread and visible in `status` and mailbox reads. Any other
message type wakes normally and carries retained progress in send order; a
damaged ref still follows the existing diagnostic route.
Progress does not advance an outstanding actionable knock to the coalescing
window or reset its retry threshold.
The native orchestrator's silence budget starts when actionable unread mail
first arrives, independently of retained progress. `health.since` keeps the
total unread start; `health.actionableSince` supplies the busy retry bound and
the `SILENT since` time. Additional mail preserves that time until a mailbox
take or no actionable mail remains.

An explicitly stamped wake endpoint for a different owner is ignored before any endpoint check or probe.
A missing or refused matching-owner contact does not prove the owner session is dead.
An unbound session at the workspace root receives an informational contact hint at Stop or
SessionStart, with explicit user direction required before mailbox takeover. Sharing the
workspace alone grants no authority, and the hint contains no ready-to-run claim instruction.
Unstamped legacy wake endpoints keep their existing probe behavior. Explicitly authorized
manual recovery through the mailbox claim API remains available.

`guard` is the Stop-hook helper. Clean mailbox and no user answer owed in any task this session orchestrates: exit 0, no output. Unread mail: exit 2, return the turn. A turn ending while an answer is owed: exit 2 as well. Same state twice, then it warns and lets the turn end.

**Two states, not one, and their repairs are opposite.** `SILENT` is mail that was not read: the warden escalates after `SILENCE_SEC` when unread work qualifies, including actionable owner mail. Readable progress-only owner mail is not a `SILENT` trigger, but unreadable inboxes are conservatively actionable. `UNANSWERED` is an answer that was not SENT. For ordinary participants, it appears when the mailbox is empty and a turn ended without a send since the debt began. For the orchestrator, the person's question is named as soon as it arrives and stays until an `answer` to `user`. `promptobus status` prints each under its own word. Unread mail is the guard's first repair; for ordinary participants, `status` prints the count instead of the debt while mail remains. Neither is a stall: a stall is a session that never yielded the turn at all, and the guard cannot see one — it is the end-of-turn hook, so it never runs.

For ordinary participants, that is also how a clean-and-silent turn is told from a session that died mid-turn, and the two need telling apart because the first wants a nudge and the second a respawn. The signal is the end-of-turn mark `waits/<address>.turn.json`, written by the guard on a clean end and by nothing else. No mark after the debt began means no turn ended: `status` then stays quiet rather than guessing. The orchestrator's user-question debt is an exception: the question itself is enough evidence to print it.

**The `UNANSWERED` line names the debt and claims nothing about the session.** For an ordinary participant, the mark proves that a turn ended in the past, not that the session is still there — it may have gone since, and the mark would not change. For an orchestrator, the user question proves only that the debt exists. Whether the session is alive is the session part of the same printed line, taken from the harness snapshot, and that is the part to read before choosing between a nudge and a respawn. Where the snapshot was not parsed, that part says the state is unknown, and unknown is the honest answer.

For ordinary participants, the debt is anchored on the later of two hand-overs: the last message that asks for an answer ([04-protocol.md](04-protocol.md) § Message types), and the participant's spawn. The last that ASKS for one, not the last that arrived — the search walks history back past every type that expects none, so a `status` read after a `question` leaves the question owed. The spawn is in the list because an assignment arrives as the session's opening prompt, not as a bus message — three of nine participants in one measured run have no inbound bus message in their whole life, and without that anchor the state would not cover them. Nothing is stored for this: it is computed from the canon and the journal on each call, and `health.json` keeps the shape it had.

**Who owes: every participant except the reporter and orchestrator, and the orchestrator only for a `user` question.** The ordinary door is that one address, not a list of roles — a role list would have to learn each role the bus gains, and the one it had not learned would drop out of the state in silence rather than into it. A role added later is covered the day it exists. For an orchestrator, `unansweredUserQuestions` reads canonical messages so an unread question is already a debt; the latest question after the last `answer` to `user` anchors it. A `status` to `user`, a message to another participant, or a question from a teamlead or peer does not create or settle that debt. While mail is unread, the guard names the person's question in its mailbox verdict; after it is read, the debt verdict still names it.

One list does have to learn every role, and it is not this one: the guard's participant prefixes in `lib/guard.js` (`declaredParticipant`), which answer "is this session already a participant" for the root's successor detector. A role missing from them is not merely unguarded — its session is taken for a stranger in the workspace root and receives a contact hint about another task. They are the shipped role registry's steps ([04-protocol § The role registry](04-protocol.md#the-role-registry)) — `worker:`, `reviewer:` and `approver:`. A step a host declares and the governance roles are not among them until rights are keyed by step kind and something lifts them.

**The dead-warden advice goes to every session in the workspace root that is not already on the bus, and the turn comes back only to the owner** ([01-overview](01-overview.md) § Warden). A session bound to no task, owning none and named on no participant record gets the `NO WARDEN` line with the raise route and exit 0; a `guard` that returned the turn to it would take a person's move away in their own work over somebody else's unread mailbox. The owner is not skipped — it reaches the same line through the loop guard at its own end of turn, which is the branch that also returns its turn.

**The orchestrator's exception is only the person's question.** Questions from teamleads and peers create no orchestrator debt. `status` names `UNANSWERED` from the user question's arrival, even while it is unread; an `answer` to `user` clears it. The ordinary participant rule still anchors on spawn or the last read message whose type expects an answer, and is even after any send.

**The guard reads its `Stop` payload from stdin, and that is required rather than preferred.** `CLAUDE_CODE_SESSION_ID` is not promised to a hook process, so without the payload the guard would silently not work — a state indistinguishable from a clean pass. Measured with a live hook on 2026-08-29 against claude 2.1.251: both paths carry the session, and only one of them is promised, so the environment stays a fallback for a hand launch that has no payload at all.

`GUARD_HOOK_EVENT` and `GUARD_START_EVENT` in `src/hooks.ts` declare the Claude `Stop` and `SessionStart` events, and `install` generates settings from those two alone. `BUS_HOOK_EVENT` declares `PostToolUse` and is generated from by nothing: it is only how `install` finds and removes a feed hook an earlier version wrote, and a pass that deletes it as unused removes the cleanup with it. `lib/driver-claude.ts` imports the compiled guard declaration and `lib/install.js` imports all three, so those doors cannot rename the events independently. Cursor's own `stop` event vocabulary remains separate.

**A second task lifted from a bound session gets the session's own contact point, and it gets it at creation.** One binding per session stays, so a task `review` or `spawn` opens while the session is already bound to another has no binding of its own. The socket therefore follows the SESSION: `handOverContactPoints` (`lib/warden.js`) walks every ACTIVE task whose `orchestrator` address this session provably owns — `ownership(...).right === 'owner'`, so an ownerless or a foreign task is given nothing — and hands each one this session's contact point through that record's own driver. For an attached owner whose harness was unknown at creation, the current environment must identify exactly one driver and the same session. The writer checks that proof against the current owner under the task lock. Only the resulting wake file carries `deliveryHarness`. A raw `writeWake` cannot set it. The warden checks the attached owner and session again before routing each notification. This gives no driver to observation, Stop or authorization, and a managed record cannot gain a driver from the caller's environment. The guard still checks an authenticated owner's mailbox and answer debt when no driver is known. Three doors call it: `review` and `spawn` right after the task is created, so the FIRST report in the new task has somewhere to knock, and the loop guard at every end of turn, so a session that came back on a new socket replaces the stale one wherever it is the orchestrator. Before this the point was written only by `joinBus` on the first bus call FOR THAT TASK (`lib/server.js`), and for a task the session never called a bus tool on none ever came: its warden knocked zero and `status` printed `self-wake (no contact point)` for the whole life of the task, so the first result of any review lifted from a bound session was missed.

**The guard holds the turn for those tasks too, and the guarded task itself does not move.** `identity.declaredTask ?? boundTaskId(...)` still picks the ONE task whose guard mark, end-of-turn mark and warden revival this hook owns. Beside that verdict it walks OTHER active tasks this session owns as `orchestrator`. Unread mail is keyed `lifted:<id>:<n>` and names each task by id and title, because fetching it takes `promptobus_mailbox` with that task named. Once a user question there is read, its debt remains keyed `lifted-user:<id>:<since>`; `status` cannot settle it, and the guard names the task that needs an `answer` to `user`. This is the LAST branch of the verdict, below this address's own unread, its `UNANSWERED` debt and its pending hand-off. The return ceiling `GUARD_BLOCK_LIMIT` is shared, so an unattended lifted task cannot hold a session past two turns either.

`warden [--task <id>]` requests the task's listener in the shared workspace
service and returns after that demand is accepted. Bus writes request the same
listener, including when the service already runs for another task.
`PROMPTOBUS_WARDEN=off` disables auto-start. A knock carries one stub per message
and never a body, in a block of at most `KNOCK_TEXT_MAX` (2000) characters
(`lib/contract.js`). Only `promptobus_mailbox` marks mail read.

The CLI help names the shared owner explicitly:

<!-- quote:../../lib/cli.js -->
```text
                              ensure this task's listener in the shared workspace service.
```
<!-- /quote -->

One physical service owns the task loops in one package-owned Worker thread.
Departure-note persistence, watcher closure and owned seat cleanup are attempted
independently. A failure preserves its original cause and any cleanup errors;
it is not a successful stopped task and cannot consume a later recovery demand.
The service closes its own Worker and waits for actual exit before releasing its
owner lock. A failed task cleanup can therefore close the shared owner; retained
required demands resume through owner preflight after the failure is corrected.
An unconfirmed Worker exit retains the lock rather than claiming shutdown.

Each task retains its own journal seat, heartbeat and cleanup. The macOS loop
waits 1000 ms between inbox polling rounds to avoid blocking in directory
watcher closure. Each round takes its own time. Other platforms also use
filesystem notifications. An abort wakes an idle loop immediately. An activation
already in progress must settle before its seat is cleared or a requested
successor starts. Demands arriving after a loop's
start coalesce into one successor, including across its natural completion;
explicit abort cancels demand unless a later request renews it. When `wardenRound` /
`supervisorRound` receives runtime `sessions` inspection state (`sessions !== undefined`),
delivery wakes gate strictly on confirmed liveness: participants whose managed runtime or
Stop receipt is `'dead'`/`'stopped'` or `'unknown'` receive `health.channel = 'stopped'` or
`'unknown'` and leave mail waiting in the mailbox without calling `activate` or setting
`selfWake`, while confirmed live runtimes continue receiving knocks even after their harness
is disabled in workspace config. A physically live legacy warden
is reported as `legacy-busy`, even with a stale heartbeat; it is neither stolen
nor killed. A consumed demand is not restarted merely because the task's journal
still says `active`. A new bus write or `warden` command supplies a new demand.

**One participant, one contact point, one knocking warden.** A participant mailbox can span tasks ([ADR-028](../adr/adr-028-participant-mailbox.md)): a teamlead's is its child `orchestrator` slot and its root `teamlead:<slug>` slot. The warden of the primary task counts every slot, watches their directories, keeps `health` under the primary address and knocks once for the sum, with one coalescing window and one take across the slots. Another task's warden skips an address alias record: no knock, no `SILENT`, no stall line about its channel, and its slot does not keep that warden alive. A handover through an address alias, such as a Codex teamlead's root entry, writes the primary address's `wake/` file. The Stop guard and the `send` reply's unread tail count the whole participant mailbox (`countMailbox`, `lib/store.js`).

**The postcard never carries a body.** The recipient opens the mailbox anyway — only that read marks mail read — so a body on the postcard arrived twice: in three orchestrator sessions of 2026-09-17 to 2026-09-21, 145 postcards carried a short body in full and 122k characters came in twice (measured from the transcripts). A message is one stub line, `— <type> from <address> · <time>: text <N> characters — fetch the mailbox`, and an artifact names its file instead of the size; the mailbox then lists the headers and returns a body by id ([04-protocol](04-protocol.md) § Messages: names, order and what a read marks). Two lines are not messages and ride whole when they fit: the bus's own `mailbox-broken` line naming an unreadable ref and the `unreachable` report below. They carry `bus: true` on the preview, and a preview without that mark — even one with no message id — is a stub. A bus line too long to ride whole names its size instead, `— <type> from promptobus · <time>: <N> characters, not in the mailbox — the bus status command shows it`: it has no body in the mailbox to fetch. The 2000 is the budget for the ENTIRE block of those lines, not a per-line threshold: lines that do not fit become the tail rather than vanishing — `— and N more: fetch the mailbox`, with bus lines counted apart as `M bus lines more, not in the mailbox …`. It is policy, not a channel limit — the channel was measured live at 16 MB character for character; the limit sits in the cost, because a notification rides into a foreign context and is paid for in tokens there while the truth is still in the mailbox.

**`status` reads and never probes**, so what it prints about a dead contact point comes off `health` rather than off a connect: the command may not hang on one. `knockError` is sticky — it resets only on a successful knock, and a knock happens only on unread mail — so an old `ENOENT` is trusted only while `wake` is still about the current owner and the attempt is no older than the contact point. After a claim into an empty mailbox it is about the former owner and says nothing about this one.

**The loop guard does not migrate the store.** It uses the resolved home and lets the turn through when the current reader cannot open it. Ordinary commands do not convert former stores either: use the isolated v0.28.0 converter described in [Overview](01-overview.md#upgrading-a-former-store).

The warden fingerprints a contact point by its socket address; a changed pid or hand-over time does not mean a session restart. Cursor and Codex encode an ended-turn counter in that socket to request an immediate knock, while the full mailbox is repeated only when the contact point's session differs from the session behind the last successful knock.

When liveness is unknown, the warden withholds delivery and remembers the last socket it tried. On recovery, the same socket keeps the 120-second retry deadline after success or refusal. Mail arriving under a successful knock still shares its 90-second window, including mail received while liveness was unknown. A different socket gets a knock as soon as the session is known to be live. On the same socket and session, `status` shows the last successful handover or refusal again. The warden checks which arrivals are still unread and actionable. Outside the shared window it sends them on the first eligible round, even when a busy turn or open question would delay a retry. A new session receives the full unread preview.

If a knock is refused and that contact point then disappears, the next round replaces the old refusal with `no contact point — the participant did not hand over a socket`, clears the stale fingerprint, and `status` prints that current reason.

No driver call on the warden beat path may block without a ceiling. Every launch through `run` carries the shared 60-second timeout and 32 MiB output budget; a call site may override either value.

**A burst of mail is one knock.** A knock is outstanding from its success until the mailbox is taken, and mail that lands under it adds to `unread` and to the `coalesced` mark in `health` without knocking again: the take returns all of it. The next knock goes out when the take ends the outstanding one — the first message after the take knocks at once — or when `KNOCK_COALESCE_SEC` (90 s, `src/supervisor.ts`, beside `KNOCK_RETRY_SEC`) has passed since the knock; that knock names what it carried, `notification <address>: unread N, knock K (C coalesced under the previous knock)`, and previews every message the previous postcard did not show, within the same `KNOCK_TEXT_MAX` budget. The take is one line with the count: `delivered <address>: mailbox was taken (had N, knocks K, coalesced C)`. The warden sees a take by the oldest knocked message leaving the inbox or by an empty inbox, not by the count falling: a message landing in the same round as the take knocks at once instead of waiting out the window under a knock already answered, and a peek that sets a broken ref aside lowers the count without being a take. A knock refused at the window's end keeps the carried count for the knock that does get through, and is retried at the `KNOCK_RETRY_SEC` pace, not every round. Why a window and why 90 s: a successful knock does not prove delivery — a queue limit drops a postcard silently — so mail may not wait under it for ever, while a hand-off is a burst. Measured on a run of 2026-09-16: one worker's hand-off was four sends in eighteen seconds and got four postcards, `unread 1, knock 1` to `unread 4, knock 4`, each one more paid orchestrator turn; across another measured run's 287 postcards the median gap was 89 s and half came within 90 s of the previous one. The window stays shorter than `KNOCK_RETRY_SEC`, which still retries unchanged mail on an idle session. Nothing else waits for it: not the first knock on a fresh mailbox, not a rewritten contact point (Cursor's and Codex's turn-end counter included), not the retry. A hold is a different state from an outstanding knock: a held address stays held, and mail landing on it is not counted as coalesced. `promptobus status` counts `unread` off the inbox, so it stays true under a coalesced knock.

**Wake coverage follows unread identities, not a greatest message ID.** Health
keeps `coveredUnread` from successful sampled hints and `observedUnread` from
complete identity listings, scoped to `wakeSession`. A late lower-ID ref or an
equal-count replacement is new mail even when the unread count did not grow.
The hint previews the membership delta, including the existing overflow tail;
successful activation is not delivery acknowledgement. Mailbox take remains the
only acknowledgement.

Only a complete slot listing prunes its absent keys. A failed listing keeps that
slot's last verified state, and a broken-ref diagnostic does not cover an unread
message that could later become readable. Coverage records the actual sampled
successful attempt, not mail discovered after the activation call. Failed
activation leaves coverage unchanged; observed identities keep its persistent
delta from looking like a fresh arrival on every beat. Retry/coalescing, named
holds and status-only filtering retain their existing rules. Empty verified
slots release their coverage. State grows with current unread identities, plus
last verified slot state while its listing is unavailable, not retained history.
A new session or legacy health without membership gets a conservative first
snapshot, which may repeat a previously shown stub.

**A refusal that names a reset holds the knocks.** When a session's stall carries a named reset that is still ahead ([05-drivers § A refusal that names a reset](05-drivers.md#a-refusal-that-names-a-reset)), the round does not knock that address — not on a new message, not on a rewritten contact point, not on the retry threshold — until the named time. Measured on 2026-09-17 on another consumer's run: a Codex participant whose harness answered every turn with `You've hit your usage limit. … try again at Sep 19th, 2026 12:15 PM.` was knocked 102 times (knocks 54 to 155) in about six minutes, because each failed turn rewrote the contact point and so asked for the next knock, while `status` printed `the turn is running` for the turn that was about to fail. Now the journal says `knocks held <address>: … unreachable until <time>` once per sighting, `health` keeps the reset as `hold`, and `status` prints the session as `UNREACHABLE until <time>` with `knocks held` beside its alarm. Claude's wall time in a named zone parses to its next occurrence after the line was written. A time that did not parse is still a named reset: the lines say so and quote the harness's words, and since there is no time to wait for, the warden probes that address — at once when it has never been knocked on this mail, then at the ordinary `KNOCK_RETRY_SEC` pace, one knock per 120 s on an idle session, never on a rewritten point. A polling participant is never knocked, so nothing is held for it. A failure with no named reset is untouched and retried as before.

**A turn waiting on its user holds the retry, not the first knock.** Past `SILENCE_SEC` the retry goes out whatever the end-of-turn mark says, because an activation newer than the last turn end cannot tell a running turn from a postcard a queue limit dropped. An open question to the user is positive evidence of the first. When the address's driver reads one in the session's transcript ([hooks-and-trust § `awaitingUser`](../guides/hooks-and-trust.md#awaitinguser--whether-the-turn-waits-on-its-user)), the round withholds the `KNOCK_RETRY_SEC` retry, says `knocks held <address>: the turn waits on its user — a question is open, no re-knock until it is answered` once per wait, and keeps `asking` in `health` with the time the hold began; `promptobus status` prints `knocks held: the turn waits on its user since <time>` beside the address while mail is unread, and a take of the mailbox clears the mark. New mail still knocks, `SILENT` is still written once, and the mail stays in the mailbox. Once the question is answered or declined, the ordinary retry goes out at the next round, and the ordinary pace runs from it. Measured on 2026-09-25 on this repository's own run: an orchestrator's question stayed open from 17:46Z to 18:20Z with 13 messages unread, and from the silence bound at 18:01Z to the answer the warden knocked ten times, `unread 13` each time, every postcard landing in the waiting session's transcript.

**New bindings get one early check.** When a watch round encounters a new session or a changed binding at the same address, it discards any previous view for that address. A change to `driverLaunchId`, `nativeLaunchId`, `reviewLaunchId`, `launchToken` or `healthGeneration` invalidates the cached view even if the session ID and start time match. The loop checks the new bindings together after the round. The next round can knock a live push participant under the usual delivery rules. An unavailable or unknown result leaves the message pending until a fresh observation. The loop can inspect a new binding even if the previous full snapshot failed. Other unresolved sessions stay unknown. Confirming a short session ID with its full ID on the same launch does not restart delivery or shorten the retry delay. The heartbeat still checks all sessions on its original schedule.

**The loop rechecks each session it just knocked.** `reinspectKnocked` in `lib/warden.js` bypasses the heartbeat cache. For Claude, the loop runs `claude agents --json` once per round with knocks. A recorded refusal can hold the next knock before `WARDEN_BEAT_SEC` elapses. A participant gets at most one more knock after the refusal appears in its record.

**The orchestrator gets one postcard per sighting.** Stall reports stay journal lines with no postcard, except this one: the warden knocks the orchestrator once, with a preview of type `unreachable` from `promptobus` naming the address and the time, so the run decides — replace the participant, split the work, or stop — instead of finding the state in the journal. The sighting is the stall report's own mark (`stalls.json`): the same refusal is not reported twice, while a different one, or the same one after the participant recovered, is. An orchestrator with no contact point, one held by a foreign session, or one on a polling driver gets no postcard, and neither does an orchestrator whose own harness refused with a named reset — there is nobody to tell; the journal line names why, and the stall line still stands in its `mailbox` reply and in `status`.

**The Stop path's registration and turn-end mark, and the SessionStart transcript mark, treat a
no-identity session as a proved-foreign one, not as the owner** ([01-overview](01-overview.md) §
Warden) — the same owner gate `join()` reads for the `orchestrator` contact point.

### Cursor hook events

Source: `lib/driver-cursor.ts`, `KNOWN_HOOK_EVENTS`, `PROVEN_HOOK_EVENTS`, `HOOK_EVENTS_SOURCE_VERSION`,
`lib/install.js`, `cursorUnprovenHookEvents`.

`KNOWN_HOOK_EVENTS` is the vocabulary of `.cursor/hooks.json`, and it is a gate list rather than a
menu: an unknown event name in that file silently disables every hook in it, taking the loop guard
and the wake channel with it and printing nothing anywhere. `install` refuses a name outside the
list before it writes, over the MERGED event map and not over what it was about to add
(`assertCursorHookEvents`). `lib/install.js` keeps its own copy under `CURSOR_HOOK_EVENTS`, held
equal to the driver's by the suite instead of imported from it — the installer would otherwise pull
the whole Cursor driver graph in for a list of strings.

**The list is a bundle inventory, and an inventory is not a measurement.** The twenty-one names are
the `_E` table of the `cursor-agent` `index.js` bundle, read on 2026-09-17 from the installed
`2026.09.10-fd3934a` (`~/.local/share/cursor-agent/versions/<version>/index.js`) with no live
session. `HOOK_EVENTS_SOURCE_VERSION` records that build beside the list, and it is deliberately a
different number from `PROVEN_CURSOR_VERSION`: that one dates a lift, this one dates a read. The
inventory is exact about which names the binary of that build parses and says nothing about which
of them ever fire.

**It is one build's dictionary, and it promises nothing about any other build.** The gate never
reads a version — `assertCursorHookEvents` compares names and nothing else, and the binary updates
itself with nothing here controlling that. So on a build where one of the sixteen unproven names is
absent, a `.cursor/hooks.json` carrying it passes the gate and disables every hook in the file in
silence: exactly the failure the list exists against, moved one build along. Raising
`PROVEN_CURSOR_VERSION` (2026.09.02, older than the build the inventory came from) would not
close it either — it would refuse builds that work today for a name nobody asked for. What stands
instead is a warning and never a refusal: `install` reads the merged event map for names inside
the inventory but outside `PROVEN_HOOK_EVENTS` (`cursorUnprovenHookEvents`) and, for each one it
finds, says the name, the build the inventory was read from, and that another build would kill the
whole file without a word. The group is written, and the person decides.

**Five names are proven live**, and they are `PROVEN_HOOK_EVENTS`: `sessionStart`,
`beforeSubmitPrompt`, `stop`, `sessionEnd`, `afterFileEdit` — the set the spike drove. Two
qualifications travel with those five. `sessionEnd` is *accepted* rather than firing: it does not
fire in a live session at all, not at end of turn and not on teardown, which is why the loop guard
sits on `stop`. And being outside the five is not evidence either — `afterMCPExecution` is
inventory only here while a consumer outside this package hangs a tracker on it and measured it
firing on 2026-08-24.

**Sixteen names are inventory only**: `beforeShellExecution`, `beforeMCPExecution`,
`afterShellExecution`, `afterMCPExecution`, `beforeReadFile`, `beforeTabFileRead`,
`afterTabFileEdit`, `afterAgentResponse`, `afterAgentThought`, `preCompact`, `subagentStart`,
`subagentStop`, `preToolUse`, `postToolUse`, `postToolUseFailure`, `workspaceOpen`. Nothing here has
seen one of them fire, in `agent -p` or in the IDE, and nothing here asks one to: the list admits
them to the file, it does not promise them.

**What the twenty-one changed, and what they did not.** The driver writes one event and writes it
from a constant, so what promptobus itself puts in the file has not moved. What moved is the answer
to a foreign name already sitting in a project's `.cursor/hooks.json`: a `postToolUse` group there
used to make `install` refuse, and now installs, because the binary of the recorded build knows that
name. A misspelling still does not — `postToolUseFailed` for `postToolUseFailure` is refused by
name, before any write, and that is the whole job of the list.

## The Codex holder

The [fixture schedule guide](../../test/fixture-order/README.md) distinguishes acceptance of a turn from its started notification, and a Stop confirmation from the holder's actual exit. The ordinary reservation test observes B in the holder's active turn set before starting B. The ordinary Stop test confirms exit before retrying retirement. These local fixtures do not qualify native behavior.

The holder delivers wakes to its own managed thread, not to an arbitrary Desktop
conversation. [Observe](#observe) is a local read for the bound orchestrator, not an
authorization route from the holder to Desktop or a native notification card.

The [glossary](../GLOSSARY.md) defines the harness terms used here — holder, contact point, persist session, thread, and session record — and keeps a Codex thread distinct from a Cursor persist session.

The holder is measured on macOS, and CI exercises it on Linux with stubs; Windows is outside the participant contract ([§ Spawn](#spawn)). Each measurement below names the binary it was taken on. The [protocol gate](../guides/contributing.md) checks consumed operations offline and against temporary local schemas. Warden status identifies Codex delivery without claiming a measured injection version. Historical 0.156.1 measurements date from 2026-09-25, and a fact stamped 0.146.0 alone was not re-taken on that binary.

A Codex participant is a thread inside a `codex app-server --stdio` process, and stdio is held by whoever opened it. `promptobus spawn` returns when app-server has supplied the thread id and emitted `turn/started` for the first turn; it does not wait for that turn to end. It therefore starts a detached holder (`lib/codex-hold.js`, compiled from `lib/codex-hold.ts`) and leaves; the holder answers approvals and listens on the unix socket that is the participant's contact point, where the driver writes turns. The registry is `alive` and `busy` throughout that first turn, with `firstTurnStartedAt`; its eventual `turn/completed` adds `firstTurnEndedAt`, but that timestamp is history, not a lift condition. `status` consequently prints the participant as alive while the first turn runs, never as absent or `GONE`.

The holder socket normally lives under the registry's `sessions` directory. When that path exceeds 103 bytes, `socketPath` uses `/tmp/pb-cdx-<hash>.sock` independently of `TMPDIR`; the fallback is 29 bytes. Both names hash the ref and existing launch identity; the fallback also hashes the registry `sessions` directory. A managed resume allocates a new launch identity and publishes its new contact through `rpcSocket`, so an abandoned previous launch path does not block recovery. That old path may remain after a hard kill; it is not swept without ownership proof. A collision at the current launch contact is refused, including an unknown stale socket. Its owner must verify and remove it before retrying that same contact. Omitted launch identities retain the legacy calculation; reused or caller-forged identities do not establish distinct contacts. The holder removes its socket only while its launch is still current and the path still has the device and inode recorded after listen; dropping a session does not remove the socket. The inode check preserves a replacement present at the check; it does not protect against a same-UID process replacing the path between the check and unlink.

Socket reads are stream reads, not message boundaries. The admission fixture reads
the whole foreign echo token and the newline-terminated Stop response. It sends Stop
over the connection opened before replacing the socket path, so the reply comes
from the old holder and the replacement remains untouched.

The session record carries the launch metadata and holder state, but it does not persist a `childEnv` copy of the caller's environment. The detached holder inherits the sanitized launch environment directly: an inherited `CODEX_HOME` is dropped and replaced by the participant's own home ([§ Spawn](#spawn)), which the record names in `codexHome`, and `PROMPTOBUS_CODEX_HOME` remains available for registry resolution. The record does not keep a copy of the MCP set either — the participant home's `config.toml` is that set, and a second copy nobody reads would be free to drift from the file app-server loads. `codex-session.js` creates the `sessions` directory with mode `0700`; that mode applies only when the directory is newly created, so an existing directory is not re-chmodded.

Launch planning, including `--dry-run`, checks an existing registry `sessions` directory without writing to it. The directory must belong to the current user, have no group or other permission bits, and use its canonical path without a symbolic link at the leaf. The driver repeats the check before staging a session record or starting the holder. A refusal names the directory. If a directory you own has mode `0755`, change that directory to `0700` before retrying; the driver does not change existing permissions or records. A missing directory stays absent during planning and is created at launch. These checks do not retire an earlier unresolved native launch or replace its required Stop proof.

`thread/start` carries no `config.mcp_servers` override. It did until the isolated home, to namespace the mechanism's entries away from the owner's personal set, which app-server merged into every thread by field — one name with two transports killed the whole config load. With no personal set in the home there is nothing to merge with, so the entries have one source. The override key prefix stays: the tool name the model sees is derived from the config key, and moving the key would rename every bus tool a participant was told about.

`ThreadStartParams.config` always carries `bypass_hook_trust = true`, the hook-trust override for app-server threads. It adds `model_reasoning_effort` when the lift names an effort; the first `turn/start` also carries that effort. A Codex install-root role (teamlead, reporter or orchestrator) also carries `features.hooks = false`, which disables project hook discovery even if project config enables it; admission itself depends on the registered driver’s role and managed HTTP operations independently of this branch ([Spawn](#spawn)). The values come from `threadStartConfig` in `lib/codex-session.ts`.

The operator-facing Codex `participant threads` phrase resolves this same `sessions` directory from the host-selected home; if neither the environment nor the host names a home, it names that source rather than printing a guessed default.

This boundary was measured on codex-cli 0.146.0. After `thread/start` no file under `~/.codex/sessions/` carried the returned thread id, and it still did not 0.5, 2 and 5 seconds later — the absence is the rule, not a lag. On 0.156.1, on 2026-09-25, three no-turn threads in disposable homes left no file under `sessions/` at all after eight seconds or more, and a one-turn `exec` left its dated rollout. Once the turn started, the dated `rollout-…-<thread-id>.jsonl` existed and kept growing while the turn ran. `turn/started` is emitted before the model is reached: a turn that fails on its very first request emits it and then `turn/completed` carrying the error. So the lift says the thread exists and can take turns, not that the first turn will succeed; the turn's outcome reaches the record as `lastTurn`, which is what it said before this change as well. The live wake path does not resume from that file: the holder owns the same app-server process and thread in memory for the participant's lifetime. If that process is lost, `thread/resume` is the path that needs the rollout, and by the lift boundary it is present. A `turn/start` sent while the first turn is busy was accepted rather than refused, and answered with a second turn id; the driver uses that path for mail arriving during any running turn, and the second turn is the one the mail belongs to. It does not use `turn/steer`, because a bus message belongs to the next turn, not to the work already in progress.

**A Codex reviewer is lifted with `turn/start`, not `review/start`.** `review/start` was an observed stall of the bus mailbox on the participant thread; that is a measured failure of that RPC for this holder, not a proven claim about parent-versus-subagent routing inside Codex. Both roles send `turn/start` with the participant prompt as text input so bus tools stay on the participant thread. Read-only is the sandbox. `review/start` remains on the binary and is unused by the holder.

A bus `result` from a live Codex reviewer is a later event on that turn, not a lift condition. Fixture waits that run across host sleep are not acceptance evidence. The personal MCP set is no longer in reach to isolate: the participant's app-server runs in its own home, and nothing — the holder included — writes `~/.codex/config.toml`.

This boundary was re-measured on codex-cli 0.146.0 over a worker, a reviewer and a stop, section by section rather than by file hash: the owner's `config.toml` held 89 sections before and 89 after, 20 of them `[projects]` both times, with identical section lists and no `sessions/` directory created. The hash is not the gate because the marketplace snapshot rewrites that file on its own schedule with no turn and no `exec` involved, so a changed hash says nothing about the mechanism.

The current approval contract keeps `command` and `writeStdin` under the same containment, network and role restrictions; omitted `kind` retains the legacy `command` default. The new `humanCommand` requires a fresh human decision. The holder does not advertise `requiredHumanApproval` and refuses `humanCommand` and unknown or malformed explicit kinds before containment or role dispatch, returning `decline`. The [tagged upstream contract](https://github.com/openai/codex/blob/ce21072c90d32c40af7a55b60b2fb35c84a43a6a/codex-rs/app-server/README.md#managed-human-command-checkpoints-experimental) requires both `experimentalApi` and `requiredHumanApproval` capabilities, and permits only one-time `accept`, `decline` or `cancel` decisions. Schema shape alone grants no authorization.

Historical approval measurements on codex-cli 0.156.1 used schemas taken on 2026-09-25 ([fixtures](../../test/fixtures/codex-app-server/0.156.1/README.md)), which replaced the 0.146.0 set of 2026-09-10: there was no `item` wrapper around approval params. Four changes between those sets touched the holder. `ReviewDecision` gained an `approved_mcp_policy_amendment` arm; the holder answered by value and never sent it. A command approval gained `kind`, `command` or `writeStdin`, and both kinds got the same decision — containment by `cwd`, the network check, the reviewer refusal; `writeStdin` also needed the `write_stdin_approval` feature, which `codex features list` printed as `under development` and `false`. An elicitation gained an `openaiForm` mode, which the tool-call whitelist below did not name, so it was declined. `ToolRequestUserInputParams` gained a required `isBlocking`, and the holder did not read those params. A live participant measurement on 2026-09-12 captured its own `apply_patch` call as:

`2026-09-12T16:14:27.787Z approval deny item/fileChange/requestApproval
item/fileChange/requestApproval carries no path to contain`

The router then surfaced `patch rejected by user`, although no person rejected it. The current
`item/fileChange/requestApproval` shape therefore fails closed when the holder cannot establish a
path. This is method-specific, not a claim that every historical `apply_patch` request is
pathless. The legacy `applyPatchApproval` shape carries a `fileChanges` map whose keys
`pathsOfApproval` can inspect, but this reference has no live capture proving that the current
binary emits or accepts that legacy method.

On codex-cli 0.156.1 the request is still pathless, captured whole from the JSON-RPC stream of a
worker lifted by this mechanism on 2026-09-25. An `apply_patch` into the worktree's parent raised
`item/fileChange/requestApproval` with `threadId`, `turnId`, `itemId`, `startedAtMs`,
`reason: null` and `grantRoot: null`. The holder refused it as `carries no path to contain`, and
the file was not written. The path was in the stream all the same, one message earlier: an
`item/started` notification of type `fileChange` with the same `itemId`, whose `changes[].path`
named the target. The holder does not read it; containment still fails closed on the approval
alone. An `apply_patch` inside the worktree raised no approval at all and was applied. The legacy
`applyPatchApproval` did not appear.

Two independent Codex participants on codex-cli 0.146.0 had no successful apply_patch
call: the current pathless file-change request was refused for one, and the other wrapper returned
patch rejected by user without applying a file. Their ordinary shell worktree writes were also
refused, and the ordinary git commit --allow-empty probe returned rc=128 at index.lock. Successful
worktree and Git metadata writes used the escalated exec_command route; an independent generated
git apply through that route exited 0, and the reversible empty-commit/reset probe returned rc=0
for both operations. These are the measured routes for those participants, not a universal claim
about every binary or approval shape. On codex-cli 0.156.1 one worker's plain
shell wrote its worktree and committed with no escalation ([05-drivers](05-drivers.md#codex--codex-harness-driver--the-third-production-bus-driver)).

The holder also denies `config/read` by method, named dangerous modes where present, `grantRoot` on `applyPatchApproval` and `item/fileChange/requestApproval`, and mutation targets outside `cwd`/`addDirs`; `grantRoot` is refused for every participant role. The `item/permissions/requestApproval` shape carries `permissions.fileSystem` and `permissions.network`, and its reply's `scope` enum is `turn | session`; the holder always answers `turn`, refuses every such request from every participant role, never grants a permission, and emits `{ permissions: {}, scope: "turn" }`, naming the requested `permissions.fileSystem` and `permissions.network.enabled` in the refusal, each rendered value bounded to 400 characters, and a `permissions` value that is not the measured profile object named raw. That refusal text goes to the holder log and the warden log, whose tail `status` prints. For `item/commandExecution/requestApproval`, `cwd` is nullable and a null value is denied as `action target is unreadable`; command actions are not separately contained because the sandbox bounds what a command writes. **A command approval that asks to leave the network sandbox is refused for every participant role.** The measured shape carries `networkApprovalContext` — a host and a protocol — and `proposedNetworkPolicyAmendments`, allow/deny host rules proposed for later requests. A command whose `cwd` is inside the roots would otherwise be approved like any other, so the check runs before containment and before the role split: `networkApprovalContext` gives `network egress denied: <protocol> to <host>`, a non-empty `proposedNetworkPolicyAmendments` gives `network policy amendment denied: <hosts>`, and the reply is the plain `decline`. The holder never sends the `acceptWithExecpolicyAmendment` or `applyNetworkPolicyAmendment` arms of that enum, so no policy is widened for later commands either way. The check is by field and scoped to command approvals — the legacy `execCommandApproval` is read the same way, and a file-change approval, which does not carry these fields in the measured shape, is not searched for them. Containment resolves roots and targets one segment at a time, applying `.`/`..` to the resolved prefix and following symlink targets before deciding where they lead, then resolves the nearest existing parent for a missing tail, so symlinked roots are accepted and symlink escapes are denied even for targets not created yet, while resolution failures are denied. A dangling target is allowed only when this resolution still leaves it inside a root. The comparison is case-exact after resolution: on a case-insensitive volume, spell targets with the root's casing or they are refused. An outside denial in the holder and warden logs lists the resolved allowed roots and names any unresolved roots. It shows `requested → resolved` only when resolution changed the target; otherwise it prints the target once. The participant receives the plain `decline` reply, with no separate refusal-reason channel. This check cannot close the TOCTOU window before a later write because the holder does not perform that write. A value equal to the session's recorded mode is treated as an echo except `danger-full-access`, which is always denied.

**A Codex reviewer's effort is honoured on `thread/start`.** Measured on codex-cli 0.146.0 with no paid turn: `thread/start` `config.model_reasoning_effort` is echoed as `ThreadStartResponse.reasoningEffort` (`low` and `xhigh` both held). The holder puts the record's effort on that config key for every participant role, and also as `effort` on the first `turn/start` — that value persists across later wakes. Catalog tuples that name a Codex reviewer keep the role. Without `--effort` the key is omitted and the thread takes the account default.

**The participant argv is `--dangerously-bypass-hook-trust app-server --stdio`, and the order in it is the whole of it.** That flag is a GLOBAL option of codex-cli 0.146.0: measured 2026-09-12, `codex --dangerously-bypass-hook-trust app-server --help` exits 0, `codex app-server --dangerously-bypass-hook-trust --help` exits 2 with `error: unexpected argument`, and `app-server --help` does not list it at all. Re-measured on 0.156.1 on 2026-09-25: the same 0 and 2, and the same absence from the list. Reading that option list is how the lift came to print «app-server has no bypass flag» — true about the list, wrong about the invocation — and for two days a Codex participant ran with no memory hook and no turn guard. One constant, `PARTICIPANT_ARGV`, now carries it for the holder's `spawn` and the driver's plan alike, so the two cannot drift. The flag's own help asks for exactly this case — «Intended only for automation that already vets hook sources» — and what a participant may read a hook from is settled for a worker and a reviewer in [hooks and trust](../guides/hooks-and-trust.md). An approver now uses the same participant-home hook copy as a worker, and Stop was not in those journals. A person's own Codex sessions are untouched and still approve hooks through `/hooks`; that is a boundary, not an omission, which is why the flag lives on the participant constant and not on every `codex` the mechanism runs. The stand refuses the flag after the subcommand the way the real binary does, so a check blind to position cannot pass. **The flag is inert for app-server.** Measured 2026-09-12 on a live Codex reviewer of a standalone-host stand: `grep -c "hook/started"` over the holder log is `0` — a participant that lifts with the flag did not run a hook on that stand. A second one on codex-cli 0.156.1, 2026-09-25, says the same of the flag alone: a worker lifted with the flag and with `.codex/hooks.json` in its trusted worktree produced no `hook/*` notification in its whole JSON-RPC stream. Trust for the thread is `bypass_hook_trust` on the `thread/start` config. SessionStart runs for a worker and a reviewer; the measurement is in [hooks and trust](../guides/hooks-and-trust.md). An approver now uses the same participant-home hook copy as a worker. Stop was not in those journals.

JSON-RPC over that stdio stream uses independent request-id spaces in each direction (`RequestId` is a string or a number). A server-to-client request (an approval, an elicitation) may therefore carry the same integer id as an outstanding `turn/start`. The holder classifies a message with `method` as a request or notification first; only an id without `method` is the client reply. An unmatched response is handed to the RPC `onLog('orphan', msg)` callback rather than dropped in silence. The holder log records that callback as `orphan id=<id>` and does not write the payload.

`mcpServer/elicitation/request` carries TWO different questions, and the holder answers by which one it is rather than by the method name. A server's own elicitation is declined with `{ action: "decline" }`: the participant has no person to fill a form. Codex-cli 0.146.0 raises the same method for its OWN per-call MCP tool approval — «Approve app tool call?», attributed to the server whose tool is being called, marked in `_meta` with `codex_approval_kind` and offering a decline option whose const is `__codex_mcp_decline__` (all three read out of the binary the stand runs, `core/src/mcp_tool_call.rs`). Declining THAT does not leave a form unanswered: it ends the tool call with `user rejected MCP tool call`, which is how a live reviewer lost every bus call it made and its report with them. A request whose kind is exactly `mcp_tool_call` is accepted, for every participant role, only for a thread-wide registration (`environmentId` absent or null) whose `serverName` is a `[mcp_servers]` key of that participant's own home — the set the lift wrote, read once at holder start ([ADR-008](../adr/adr-008-codex-reviewer-working-directory.md)). On codex-cli 0.156.1 the elicitation carries that name as `serverName` on `McpServerElicitationRequestParams`. A name the home does not configure is declined, and the reason is journaled with the other refusals ([05-drivers](05-drivers.md#the-built-in-codex_apps-server-stays-off-in-the-participant-home)). The kind is matched as a string, not tested for truth, because it is a discriminator with more than one value: `tool_suggestion` on the same key asks to install or enable a tool, which IS a question to a person, and a truthiness test would have let it through with nobody there. The accept is `{ action: "accept", content: {} }` and nothing more: the request carries an empty object schema — `{type: "object", properties: {}}`, no `required`, no option field — and an empty content under `accept` is Accept by design (read from codex-rs at tag `rust-v0.146.0`, `core/src/mcp_tool_call.rs` and the v2 MCP protocol module). There is nothing to fill, so the holder fills nothing. **Measured live, 2026-09-12, one paid turn on this tree.** A Codex reviewer in an isolated home made three bus calls and each one raised `mcpServer/elicitation/request` first — `server=promptobus-promptobus mode=form kind=mcp_tool_call schema=true` — so codex-cli asks once per call, and the isolated home is where it asks. Each was allowed, each call then read `item/completed mcp …/… completed` rather than `failed {"message":"user rejected MCP tool call"}`, and the reviewer's `promptobus_send` landed in the task journal as a `result`. On codex-cli 0.156.1, 2026-09-25, a worker's three bus calls each raised the same request — `mode=form kind=mcp_tool_call schema=true` — and each was allowed and completed. Its `_meta` also carried `persist`, `tool_description` and `tool_params`, which the holder does not read. The payload itself stays unlogged by design, so the request's shape is read from codex-cli's own source rather than off a captured message — which is why the shape is cited by file and tag above rather than called a capture. The two legacy approval denials (`execCommandApproval` and `applyPatchApproval`) are `{ decision: { denied: { rejection: "approval denied" } } }`; the two `item/*` approval denials are `{ decision: "decline" }`; and a permissions denial is `{ permissions: {}, scope: "turn" }`. A server request with no approval row — `item/tool/call`, `account/chatgptAuthTokens/refresh`, `attestation/generate`, and `config/read` if a server ever sent it — is answered with the JSON-RPC error `-32601 no handler for server request <method>`, not with an approval-shaped object. Those three are the whole non-approval set of the measured `ServerRequest` list, and the suite derives them from that fixture rather than from a typed list, so a re-capture that adds a fourth fails instead of having it answered by a fallback nobody decided on. Two of them cannot arise here: `item/tool/call` fires only for client-declared dynamic tools, and the holder declares none; `attestation/generate` is upstream attestation and is not on the turn path. The third can. `account/chatgptAuthTokens/refresh` is how app-server asks the client to refresh a ChatGPT token that expired mid-turn, and the holder keeps refusing it because it has no token to hand back — the mechanism client has never held one. **The consequence is worth knowing before it is seen:** a turn whose token expires ends with an authentication failure rather than a policy refusal, and that failure is expected, not a bug in the holder. The credentials in a participant home are a copy taken at lift, so a very long session is the case where this shows. The holder log names the method plus allowlisted `server` / `mode` / `kind` and, for an elicitation, whether a `requestedSchema` was present at all, with the JSON-RPC `id`; it does not write the prompt, schema, URL, or params blob. Those last two are shape rather than message, and they are there because their absence left the next live turn unsettleable: a log that says only «an elicitation was declined» cannot tell a server's question from codex-cli's own, and the next live turn would have been as unsettleable as the one that filed the card. `item/tool/requestUserInput` stays allowed, and `currentTime/read` is answered with the current time.

The holder records activity on the session: every app-server notification's method, and every server-to-client request as `pendingRequest` (method, server, mode, id, time). `lastEvent` / `lastEventAt` move on those notifications, on the request itself (`srv:<method>`), on the holder's JSON-RPC reply (`holder-reply:<method>`), and on `serverRequest/resolved` — which is the only event that clears `pendingRequest`. The two replies are not the same thing: a holder answer without `serverRequest/resolved` leaves the request pending.

The request and holder reply are separate session-record writes. A reader can
observe `pendingRequest` with `lastEvent: srv:<method>` before the reply is
published. To check the state after the reply, wait for `holder-reply:<method>`
while the request remains pending.

`inspect` / `status` for a running turn print the last event and its age (`the turn is running · last event item/commandExecution/outputDelta 4 s ago`). A pending server request is named immediately as a waiting note (`waiting on <method> from <server> since <time>`) and becomes a `pending-request` stall only after `PROMPTOBUS_CODEX_IDLE_MS` (default 180 s, the Cursor watchdog's budget; Cursor's analog is `PROMPTOBUS_CURSOR_IDLE_MS`). Silence past that budget with no pending request is a `watchdog` stall, not "the turn is running". Overlapping server requests are tracked by exact id (number `1` and string `"1"` are distinct); `serverRequest/resolved` clears only the matching `requestId`, and `pendingRequest` on the record is the oldest still outstanding. A `turn/completed` whose status is `failed` (or `error`) is a `failed` stall that keeps the error message; a later successful `turn/completed` overwrites `lastTurn` and the failure does not stick. `failed` stands as a stall even after a prior bus `status` — `stallStands` only treats `unknown` as an ordinary end of turn. `status` prints `LISTED` when `inspect` answers `state: 'stale'` (a record with no live holder), including a nameless `starting` record past the ready window.

The Codex timing overrides bound separate waits. `PROMPTOBUS_CODEX_READY_MS` bounds the whole lift as observed by `spawn`; without it the budget is the holder preamble plus 15 seconds for `turn/started` (133 seconds with the default 3-second limit wait). `PROMPTOBUS_CODEX_LIMIT_MS` is only the preamble wait for the account-limit notification. `PROMPTOBUS_CODEX_TURN_MS` no longer covers the first turn or contributes to readiness; it bounds the acknowledgement of later `turn/start` requests used to deliver wakes. No override limits how long the participant may work in a turn. If the app-server binary cannot be spawned, the holder writes `state: failed` and the spawn error onto the record immediately — `waitReady` returns that reason, and `spawn` does not sit out the ready budget blaming a timeout.

If the holder process is already gone while the record is still `starting` and has no thread id, `inspect` calls that rising only inside `startedAt + readyMs`. An `error` on the record, or a start older than that budget, is `stale` — the lock refusal or a lift killed mid-preamble — not an indefinitely rising participant.

**A holder outlives the command that started it. It does not outlive its session.** Its session record is its identity — the file it was handed and reads on every decision — and it watches for that file every five seconds. Gone means there is nothing left to hold: the holder kills its app-server and exits, without writing to its log, because a log write would recreate the directory tree that was just removed. The record disappears in two ways, and both mean the same thing: `promptobus done` and a confirmed driver Stop remove it (Codex Stop first requires terminal command accounting and output closure, so its watch usually has nothing to do), and so does anyone who removes the tree it lives in.

That last case is the one this exists for. A cleanup hook reaps a holder only where a hook can run, and the take-down that leaks reaches none: measured 2026-09-05, a suite file taken down with SIGKILL leaves its holder and app-server alive, while SIGTERM and a clean finish leave nothing — and SIGKILL is what the suite runner itself uses, at the file timeout and on Ctrl-C alike. One 2026-09-04 run left twelve such processes alive into the next day, each holding a session file under a directory that had since been removed. Nothing but the holder itself was in a position to notice.

## Shared service

For installed workflow, recovery and process measurements, use the [qualification worksheet](../guides/shared-service-qualification.md).

| Command | Behavior |
| --- | --- |
| `service ensure [--json]` | Reuse the compatible workspace owner or start it through the consumer entry point and wait for readiness. |
| `service status [--json]` | Read discovery and query the existing owner; it does not start a listener. |
| `service stop [--json]` | Refuse live clients, startup reservations, in-flight requests or attached work; otherwise request shutdown and confirm physical process exit. |
| `service close-task --task <id> [--json]` | The private service owner closes one confirmed stopped native Codex task and waits for its task watch to drain. Close children before their parent. |
| `service run` | Internal detached entry, requiring the consumer-owned Host factory in `runPromptobus` options. |
| `service profile --standalone --id <id> --harness codex\|claude --native-store <path> --executable <absolute-file>` | Approve a separate process-owned native profile and return credential-free HTTP/start-hook descriptors. |
| `service exec-plan --profile <id> [--service-home <path>] [--dry-run] -- <native-command> [args...]` | Private wrapper transport: ensure the approved owner and return a one-shot POSIX plan. Standalone admission stays pending until actual native proof; dry-run only prints a pure summary. |
| `service preflight --standalone --profile <id> --native-id <actual-id> [--service-home <path>]` | Explicit owner recovery for the same proved native PID/birth/nonce/store. A trusted owner hook receipt is required; the old client stays revoked. Pending recovery can be repeated explicitly. In-flight or uncertain mutations refuse. Prints only the scoped result, then the native MCP server must reconnect. |

The service prepares its lock directory and owner record inside the startup gate, then renames the complete directory into place. A failed write or rename discards the staging area when the gate releases. A directory found at the destination before publication is retained for inspection. Acquisition and release assume all writers hold the same gate; direct filesystem changes during publication are outside that guarantee.

Pending lifetime observations remain active work after client revocation.
The owner refuses shutdown until those observations settle.

The standalone hook contention fixture starts its second hook only after the
first reports native-image observation while holding the generation lock. The
first stays paused until contention names its exact PID. A missing receipt fails
the fixture and both hook children are reaped; publication alone is not evidence
that the hooks contended.

The deferred startup fixture releases transcript publication only after its
owned launcher publishes a complete pending receipt that matches the durable
launch, transcript and scoped file revisions, and the parent applies the case's
expiry or revision control. Missing or invalid readiness fails setup without
publishing. Cleanup stops the fixture launcher through its child handle; its
guard exits when the private pipe to that launcher closes. A separate deadline
bounds the wait after release and cleanup does not renew a timed-out close.
A terminal startup refusal does not
require or receive a publication release.

The suite's abandoned-fixture sweep is separate from `service stop`. It only
handles private, unpublished staging directories marked by the suite allocator.
It never moves published service homes or signals a service process. See
[suite isolation](../guides/contributing.md#suite-isolation) for the removal checks.

### When an upgrade refuses a historical client

Match the runtime fingerprint in the refusal to the original consumer launcher.
`promptobus service status --json` does not start an owner. When it reports
`running: false`, `discovery.runtime` and `discovery.version`, if present, describe
the last listener, not necessarily the refused grant. An absent service PID says
nothing about the native client. The version alone cannot identify the launcher:
the runtime fingerprint also depends on the entry point, install and Node runtime.

A startup with a different fingerprint checks the grant lifetime first. If it
cannot establish expiry, it refuses **before** checking retained Stop receipts.
With the matching runtime, a managed Codex grant with an absent launch record
is eligible for the exact receipt-backed check described below. A receipt from
another thread or launch is not a substitute. A matching launcher identifies
the runtime; it grants no authority to stop a participant. For a live managed
participant, the task mailbox owner or an approver of that task calls
`promptobus stop <address> --task <id>` from their own registered session.
For an attached session, its actual owner closes it through the harness;
the participant Stop command refuses it. If the harness
independently confirms death without a Stop receipt, the mailbox owner's targeted
`abandon <address>` route concerns **task closure**; it neither creates a receipt
nor revokes a historical service grant.

**Retained case (private workspace consumer, 2026-11-13): unresolved.**
Promptobus 0.32.9 via Host 0.107.0 refused startup (exit 1); retained discovery
named Host 0.106.0. Neither the missing launch record (`ENOENT`) nor the missing
listener established native death. The retained account establishes neither a
matching confirmed receipt nor authority over that exact client. It records a
successful smoke in a separate service home only. Both 0.32.9 and current source
restrict receipt retirement to the matching runtime; the old refusal did not
report a fingerprint. Do not infer one from the Host version.

**Qualification procedure.** Keep two records:

1. **Controlled fixture.** After building the candidate, run
   `node --test test/shared-service-stop-retirement.test.mjs` in the batch test
   environment. With the same runtime, expect only clients with exact confirmed
   proof and absent processes to retire; missing, mismatched and live controls
   must remain. With a different runtime and the same otherwise valid Stop,
   expect startup refusal naming the old fingerprint, with the grant and journal
   participant unchanged. This exercises a disposable service home only.
2. **Original default home.** Request the original owner's scoped evidence for
   the exact task, address, session reference, native thread and launch, retained
   receipt and process observations, and identification of the matching launcher.
   Prefer the owner's retained outputs: status on a *running* owner can perform
   normal lifetime maintenance. `promptobus status --task <id>` reports task
   state, not authority. If identity, proof or authority is unavailable, leave
   the case unresolved. For the receipt-backed route, keep two distinct proofs:

   - **Native Stop confirmed.** Match the retained Stop receipt to that task,
     address, reference, thread and launch, and confirm holder and app absence.
     A request or acknowledgement alone does not establish Stop.
   - **Exact service grant retired.** Before any approved `promptobus service
     ensure --json`, match the launcher and runtime fingerprint, canonical
     workspace root, canonical Promptobus store, service home and effective Codex
     state home to the original client. Startup performs namespace-wide maintenance;
     approval must cover that home and its affected clients. Compare owner-provided
     before/after evidence for the exact grant's nonsecret client ID. A successful
     `ensure` or a lower aggregate count does not identify the grant removed.
     Retry the upgrade only after both proofs are recorded. If grant-specific
     evidence is unavailable, retirement remains unverified.

For each record keep the source revision, Host and Node versions, launcher argv,
service-home selection, command exits, and before/after counts tied to the same
nonsecret client identities. A stopped service's status provides no such count;
record it as unavailable, not zero. Omit credentials. Historical default-home
recovery and post-change controlled checks: **notRun**.

The service's active-work predicate includes running task loops and pending
observations, plus any work supplied by the Host. Active task metadata alone is
not that predicate. `stop orchestrator` leaves its task and watch open, including
after a confirmed self-Stop. `done` still requires the mailbox owner's own session;
the private service owner does not acquire that identity or mailbox.

For a finite native Codex root with two teamleads, finish participant work. The
root stops its owned `teamlead:<slug>` sessions first and retains their results
and Stop proofs, then requests its own `stop orchestrator`. A pending self-Stop
acknowledgement is not confirmation. An authorized observer inspects retained
proof: matching Stop hashes, complete terminal command accounting,
`app-server/close` code 0 and actual holder/app absence for each session.
`done --keep-sessions` is not a bypass before confirmed Stop. Then, from the workspace
service owner's shell, using the same workspace, service home and harness homes:

```bash
promptobus service close-task --task <first-child-task> --json
promptobus service close-task --task <second-child-task> --json
promptobus service close-task --task <root-task> --json
promptobus service stop --json
```

The CLI describes the scoped closure:

<!-- quote:../../lib/cli.js -->
```text
                              service owner closes one confirmed native Codex task
                              and drains its watch; close child tasks before their parent
```
<!-- /quote -->

`close-task` uses the existing private owner control credential and matching
runtime/harness context. Registry homes come from the caller's environment; an
explicit common poll snapshot remains separate. Missing caller context refuses
closure. It requires the root's retained native Stop proof,
existing native terminal checks for participants, no live or unresolved lift
reservations, and settled service requests. Unknown participants, invalid or
unresolved receipts and an unclosed child refuse before changing task status.
A missing PID, inactive metadata or `abandon` alone cannot authorize this route.
Only native Codex tasks are supported; BB lifecycle and other harness sessions
are refused. A sessionless user mailbox may remain in the journal.

The sessionless `root:<slug>` record created by a teamlead lift is a route to
the parent. Its harness must be `unknown` for both CLI and service closure. Service closure
accepts only that canonical record, under parent-then-child locks, with a unique
matching managed teamlead and attached child owner, their exact native Stop
alias, and confirmed terminal proof from the parent's current native Codex owner.
Parent reservations, changed bindings and malformed or session-bearing routes
refuse without changing task metadata or watch demand. All three native Stops
must therefore precede child closure; an arbitrary root record grants no authority.

Closure changes only the named task through the existing child-close fence and
drains only its task loop, including any activation already in progress. It
preserves journals, receipts, worktrees and unrelated tasks/clients. It does not
run `done` cleanup, retention or telemetry. Repeating it rechecks terminal proof
and drains the same task without repeating task closure. Remaining clients,
unrelated task loops, pending observations or Host work still refuse `service stop`;
only that final command confirms the physical service process exit.

`promptobus-root` is the package's POSIX handoff wrapper for `service exec-plan`.
It takes the same flags and command separator, sources the private plan and
replaces itself with the native command. An approved profile, a matching runtime
and the native headers-helper/ordered-hook path are still required. When the
Host enables `strictLaunchPolicy`, `service exec-plan` binds the Host owner
root, physical `cwd`, and approved profile before `resolveHarnesses` and final
`authorizeLaunch` (before `ensureWorkspaceService`, dead-launch cleanup, grant
registration, or plan output); already-running `headers` and `SessionStart`
callbacks keep checking their saved process binding. See
[BB Codex root profiles](02-host.md#bb-codex-root-profiles) for the consumer's
configuration responsibilities, and [standalone root profiles](02-host.md#standalone-root-profiles)
for explicit process-owned native routes and recovery boundaries. The private
plan path is captured by the launcher; it is not a diagnostic to print or log.

The separate installed `promptobus-bb-root` command validates an owner profile
and its owned project files, then exits 2 with `ready: false`,
`reason: "provider-context-unavailable"` and `creation: "notAttempted"`.
It cannot prove the selected BB provider's effective Codex home before creation,
so it makes no native probe or public BB spawn and gives no probe-home approval
instruction. This is a blocked shipping entry, not ordinary BB readiness. Saved
library creation operations and trusted consumer callbacks are unchanged; see
[Shipped BB root invocation](02-host.md#shipped-bb-root-invocation).

New owner/profile initialization selects version-2 state without importing old
history. Fresh standalone admission requires the approved exact NEW dispatch
and actual native proof described in the host reference; a descriptor/exec plan
is not a readiness claim. Concrete resume accepts only a known current-version binding. Old or unknown
IDs, missing initialized state and incomparable death proof refuse without reset.

The service key contains the canonical Host workspace and store; the store may
be outside the workspace. The retained discovery contains root/home, runtime
identity, version, base URL and PID/birth identity, without credentials. `--json`
prints one JSON value; the other display is formatted JSON. An incompatible
runtime owner or foreign listener on the retained port refuses instead of
creating another owner.

Actual participant launches reserve scoped HTTP credentials before the harness
starts; a preview keeps its pure prepared configuration. Credential values stay
in the launch environment, while generated configs carry native environment
references. The [driver contract](05-drivers.md#shared-http-native-binding)
describes native publication and deferred owner creation.

The MCP listener serves `/mcp/bus` and `/mcp/reviewer_files` on loopback in the
same physical process. Clients retain separate credentials and connection state;
each logical route enforces its grant and file ceiling.

The [Codex reviewer contract](05-drivers.md#execution-free-codex-review) describes
how its prepared entry becomes the managed route:

<!-- quote:05-drivers.md -->
Managed Codex reviewer launches use the shared service's authenticated HTTP
`/mcp/reviewer_files` route. Pure driver preparation retains the stdio descriptor;
the launch coordinator replaces it before starting the native process.
<!-- /quote -->

For the stdio descriptor, pass Node the filesystem path to the server script, not the percent-encoded pathname of a file URL. Spaces and Unicode remain part of the path.

Owner control uses a private local socket, so its credentials are never sent to
an unrelated process that acquired the retained TCP port after a crash. A client
bearer cannot register or rebind another client. Reviewer grants that contain the
private credential tree are refused, including a broad ancestor such as `/`.

An owner-created grant may carry `nativeBinding: { kind: 'codex', state:
'pending' }`. This credential can initialize, negotiate, ping and list the existing
tools without constructing a client Host, resolving an actor, joining a task,
handing over contact, requesting a warden or reading reviewer files. Tool calls
refuse until the private owner control operation `realize` supplies its actual
native `threadId`. Repeating the same ID succeeds; another ID refuses. A grant
without `nativeBinding` retains its existing behavior.

Realization keeps the initialized MCP sessions and their protocol state. Each bus
and reviewer-file `tools/call` must then carry that exact ID in
`params._meta.threadId`, including a retry with a saved mutation response.
Missing, malformed or foreign metadata refuses before Host construction, file
reads, journal writes or receipt replay. The service rechecks the authoritative
grant after asynchronous Host construction; revocation or replacement cannot
restore an earlier actor. The [Codex identity contract](05-drivers.md#shared-http-native-binding)
states the owner's obligations and effective environment.

The default idle interval is 30 seconds without clients, reservations, requests
or attached work. A live client with no current HTTP request keeps its service;
optional SSE/DELETE behavior is not the lifetime proof. Unknown managed liveness
is retained and reported by status. A managed Codex client whose launch record is gone
can retire after its retained Stop receipt proves the same task, address, reference,
thread and launch, and its holder and app process are no longer alive. The service
holds the task and session locks while rechecking the grant and removing that client.
Missing or mismatched proof and live processes retain the client. For a teamlead alias it also locks the linked child before the session and verifies both participants against the original receipt. Status observations do not authorize operations.
Each managed HTTP admission awaits a fresh native observation for the exact launch
record revision; pending or unknown proof permits no mutation or saved-response replay.
An unavailable observation returns HTTP 503 while retaining the credential, session
and prior receipts. Grant, participant and record revision are checked again after
asynchronous preparation and at synchronous lock acquisition.

Each service owner constructs one internal request handler for `/mcp/bus` and
`/mcp/reviewer_files`. HTTP checks the origin and target and supplies headers,
method and a lazy JSON body reader. The request handler authenticates the bearer,
validates the session, prepares the client Host and enters managed dispatch. GET
and DELETE do not read a body. For an ordinary pending native POST the handler
recognizes the bearer before reading the body. If the lifetime is a reservation,
expiry returns 401 before MCP header validation or body reading. Full proof follows body reading:
catalog discovery can follow owner realization, but a pending binding cannot
call tools. Neither the transport nor the client receives a reusable grant fence.

If a session record changes during native process proof or the later managed
observation, admission makes at most three complete attempts for the same grant,
participant and native launch. Each attempt obtains fresh process and session
proof and waits 25 ms before a retry so pending record publications can finish;
a stable attempt is required before dispatch. A changed identity or grant
is refused, and unavailable proof is not retried. Persistent record drift returns
HTTP 409. Only authorization is retried; tool effects are never repeated.

After a stable full proof, the synchronous Codex checks tolerate an actual
publication changing only `lastEvent`, `lastEventAt` or `rateLimits`, provided
the current private record is stable and all other fields match that proof.
Byte-identical rewrites and other record changes remain refusals. This exception
does not retry a request or replay an effect; saved-response rules stay intact.

Managed synchronous dispatch takes its own task lock before creating a request
receipt and refuses contention immediately. Its nested target, alias and message
commit locks also do not wait on earlier native proof. A refusal before dispatch
returns HTTP 503 without a new receipt. A later refusal may follow a partial effect:
the existing request receipt remains authoritative, and replay returns its saved
outcome instead of silently rerunning the tool. Inspect the journal before issuing
a new request. Other clients, stdio and asynchronous lock policies are unchanged.
Native observation and filesystem writes are not an atomic OS-liveness transaction.

After a listener crash, run `service ensure`
or repeat consumer preflight before the existing harness reconnects/reinitializes.

Task demand changes become visible to the coordinator only after their durable
write returns normally. Any owner ensure/abort, settlement or recovery write error
enters the common fatal path and closes the owned Worker before releasing the
service lock. Closing does not rewrite the demand file. HTTP500 does not prove a
write was uncommitted: inspect the retained file and receipts before issuing a new
action. Preflight recovers the actual persisted demand UUID; it does not invent a
replacement generation from the failed response. Late callbacks cannot schedule
work after the fatal transition.
The launcher ensures readiness at launch; it does not continuously supervise the
process afterward. A successful stop confirms this process's exit, not a native
participant Stop receipt. See the [service decision](../adr/adr-040-shared-workspace-service.md).

Status includes `warden.tasks` with task, state and PID, and
`warden.observations` for pending provider reads. Task states are `starting`,
`running`, `stopping` and `legacy-busy`. Active task loops and pending observations
keep the service alive. Owner control alone can request or abort a task loop;
client bearer tokens cannot use that control channel. Native BB delivery keeps
its existing owner, pause and epoch checks.

Background provider reads run on the single warden Worker. Root process birth
checks run asynchronously in main, independently of that Worker's queue. A slow
provider can delay other background reads, but it does not run its synchronous
subprocess on the HTTP event loop. Explicit user operations such as `status` or
mailbox stall inspection can still run synchronous driver calls and delay other
requests up to the call's timeout; this is not a general HTTP latency guarantee.

The service fixes the common poll environment, harness homes and actual driver
binaries at startup. It checks these during native client registration, before a
participant starts, without creating an actor Host for the pending grant.
The first authenticated tool call still checks the actual actor Host. Internal owner registration
uses `ServiceCallOptions.pollEnv` for cold startup as the full common owner
environment, retaining root consumer/account settings and removing actor
task/role, native identity, record and contact fields. The owner cwd is the
canonical Host workspace; `ServiceCallOptions.cwd` retains only caller/preflight
context, while `ServiceClientInput.cwd` remains client-specific. A managed cold
caller with no common snapshot is refused before spawn and must run owner
preflight. An unbound ordinary root can use its own environment as the default.
A launcher that creates private native configs must capture the full root/common
snapshot before that preparation. Background polling uses its finite projection;
client identity variables never become the Worker's identity.
`ServiceClientInput.pollEnv` separately supplies the common context for client
compatibility checks; client `env` and `cwd` retain that client's own identity.
The exact environment projection and late contact handover boundary are specified
in [ADR-040](../adr/adr-040-shared-workspace-service.md#common-poll-context).

## MCP

`promptobus mcp` serves stdio JSON-RPC. It must not write logs to stdout. The bus server name is `promptobus`: `src/contract.ts` owns that literal, `src/hooks.ts` exposes it as `BUS_SERVER` for the hook matcher, and `lib/contract.js` re-exports its compiled value as `PROMPTOBUS_SERVER` for adapter consumers.

### Stall parsing

Source: `lib/stalls.ts`.

Words about a stalled participant — the ones shared by every harness. "Stalled",
"UNREACHABLE", "LISTED", "GONE", and "DEAF" describe a state, not a tool, and therefore live here;
the ROUTE after a stall — a command of a specific harness — arrives here as a ready
string from that harness's driver.

For reviewers, approvers and reporters the retry command includes the recorded
`--harness`. An approver returns to the original review subject. A reporter
returns to its root task. An unknown driver supplies no retry command.

The module is a leaf on purpose: adapter builds the string when it prints
`promptobus status` or answers `promptobus_mailbox`, and the warden journal uses the
same words. If it lived on a driver, adapter would import the driver directly; if it
lived on adapter, a driver would import adapter. A shared leaf removes both
dependencies, and the channels cannot drift: there is one function.

### `squashedInto` — was the branch's work taken into the base as ONE commit?

Source: `lib/worktree.ts`, `squashedInto`.

`branchAdds` asks "would merging change the base", and that question has an answer
only while nothing else has touched the same lines. After a squash merge the base
already holds the branch's content, and the very next commit over the same file makes
the re-merge conflict: git stops being able to say whether the work is in, and the
directory of a branch that WAS accepted stays behind. Live shape, and the one
the fixture reproduces: the orchestrator squashes worker A, worker B lands on the same
file, `done` runs.

Patch identity answers it without merging anything. A squash merge writes one commit
whose diff is exactly the branch's own diff from the fork point, and `git patch-id
--stable` reduces a diff to an id that line numbers and blob hashes do not move. So:
the id of `git diff <fork> <branch>`, looked for among the ids of the commits the base
gained since that fork. Found — the work is in.

`true` — found; `false` — the base has no commit carrying this branch's patch;
`null` — git did not answer at all.

What it deliberately does not recognise: a squash whose content was edited while it
was merged, and work taken as a series of cherry-picks. Both keep the directory, and
that is the safe direction — a directory is cheap to delete and impossible to return.
The first goes only when its acceptance commit names the branch head, which is the
next measurement's question, not this one's.

### `namedBySquash` — did an acceptance commit name the branch head?

Source: `lib/worktree.ts`, `namedBySquash`.

`squashedInto` finds the branch only while the squash carries the branch's own
patch. An approver who resolves a conflict while squashing, or whose
acceptance archives and folds the task card, writes a commit whose diff is not
the branch's, and both content measurements then keep the directory of work
that was taken. So the acceptance commit says what it took, in a git trailer —
the acceptance trailer: `Squash-of: <full sha of the worker head that was
squashed>`, written by `git commit -F <draft> --trailer "Squash-of: <sha>"`,
which appends to the fold draft and leaves it whole ([contributing § Approver
path](../guides/contributing.md#approver-path)).

The trailers are read by git, not by a pattern over the message: `git log
<fork>..<base>` with `%(trailers:key=Squash-of,valueonly)` in its format, each
value compared with the branch head, `git rev-parse <branch>^{commit}`.
Equality is the whole test: a branch that moved past the named head holds work
the base does not, and it stays. The range starts at the fork point, so no
commit older than the branch can name it.

The short sha of the naming commit — found, and `worktreeDisposition` answers
`remove` with `merged as a squash — named by the acceptance commit <short sha>
(Squash-of)`; `false` — no commit since the fork names the head; `null` — git
did not answer at all.

It is asked last, wherever `branchAdds` did not answer `false` and
`squashedInto` did not answer `true`: every tree those two recognise goes the
way, and with the words, it went before. That includes `branchAdds` answering
`true` — the archived card, which the squash left out and a merge would bring
back. **Naming a head discards whatever of that head the squash left behind:**
`merge-tree`'s "the base lacks this" no longer holds the directory, and the
fold draft in the acceptance commit is the record of what was left out and
why.

What it still does not recognise is an edited squash whose acceptance commit
carries no trailer, and every acceptance made before the procedure asked for
one is such a commit. Those keep the directory and branch, for the reason
`squashedInto` gives.

### `recordTelemetry` — records for eligible participant generations

Source: `lib/done.ts`, `recordTelemetry`.

Records for harness generations of participants with a model, plus teamleads and
the root orchestrator with a recorded session identity or model
([model-routing/telemetry.ts](../../lib/model-routing/telemetry.ts)).

It runs right after the close and BEFORE the sweeps, for two reasons. The run
is over at the close, so that is the moment `endedAt` names; and everything
below this line may leave through a warning — a live session, a busy lock, a
directory nobody may remove — while the record is the one thing this command
cannot write later.

**Only when THIS call closed the task.** `closeTask` is idempotent and a second
`promptobus done` on the same task is not a mistake — the reference asks for
one, after the sessions holding a worktree have been closed by hand — so the
caller reads the status before closing and passes it here. Without that, every
repeat would append the whole set again, and the telemetry file, one row
per participant run, would carry a run twice for no reason a reader could see.

A failure here is a warning and never a refusal, the same rule the journal
sweep below keeps: `done` has already closed the task and has no undo, and a
read-only routing directory is not a reason to leave the run half-closed.

### `ownership` — the owner gate of `done`, `stop` and `dismiss`

Source: `lib/store.ts`, `ownership`, `unprovenOwnerLine`, `ownerRoute`, `approverHere`,
`unprovenApproverLine`.

The answer carries two fields, and they are not each other's negation. **`allowed` is the
right**, and it is granted only by evidence: the call names a session and that session is
the recorded owner of the `orchestrator` address. **`gated` is the narrower "proved
foreign"** — the call names a session, the task names an owner, and the two differ. The
advisory readers that decide "this is somebody else's" take `gated` and only `gated`: the
foreign-mailbox heading of `promptobus_mailbox`, the unread tail, the `status` warning, the
attach gate of `spawn` and `review`, the restamp door of `retitleTask`, and the guard's
successor hint. None of them may call a mailbox somebody else's on an absence of evidence.

**The fetch is the exception, and only on the `orchestrator` address.** `promptobus_mailbox`
without `claim`, when `right` is `no-identity`, does not fetch. It peeks (`peekInbox`), the
originals stay, and the reply is `unprovenOwnerLine` — the sentence this gate
already says, including the contested reason from `sessionIdentityReport` (`identitySaid`) —
then the same copy sentence the foreign heading uses, then `ownerRoute` for repeating
the mailbox tool. It is not the foreign-mailbox heading: nothing was proved foreign, and `claim` from a call
that names no session is refused as before. The unread tail (`unreadNote`) makes the same exception on
`no-identity`, with the same `unprovenOwnerLine` head; it has no copy printed below it to point at, so
it names the count and says what a `promptobus_mailbox` call from this session will do instead, then the
same `ownerRoute` — not the owner's "fetch it" line. An address this gate does not judge (`other-address`:
`worker:…`, `reviewer:…`, `approver:…`) keeps fetching, whether or not the call names a
session. That address's mailbox is the participant's, and this gate has nothing to say about it.

The [MCP child measurement](02-host.md#session-identity) exercised this branch with the environments
Codex 0.156.1 `thread/start` and `cursor-agent` 2026.09.26-dd393fe `mcp list-tools` built for
configured servers without a session-record pointer. Each call returned a copy of the one
unread orchestrator message with the no-identity and original-stayed lines; the unread
count was one before and after. The earlier 0.146.0 child-variable list is historical
evidence, not the environment asserted for 0.156.1.

`right` names which of five answers it is, so a refusal can say what could not be proven
rather than what was missing:

| `right` | `allowed` | `gated` | when |
|---|---|---|---|
| `owner` | yes | no | the call names a session and it is the recorded owner |
| `ownerless` | yes | no | the call names a session and the task records no owner |
| `no-identity` | no | no | the call names no session at all |
| `foreign` | no | yes | the call names a session and the owner is another one |
| `other-address` | no | no | the address asked about is not `orchestrator` |

**A second consumer reads `right`, not `gated`: `join`.** Handing over the `orchestrator`
contact point ([01-overview § join](01-overview.md#join--entering-a-task-hand-over-the-contact-point-and-lift-a-listener))
is allowed for `owner`, `ownerless` and `other-address`, refused for `foreign` and
`no-identity` alike. `gated` alone would have let the second one through: it answers "proved
foreign", and a call that names no session proves nothing either way.

**`done`, `stop` and `dismiss` read `!allowed` and never `gated`, and for `done` that is the
whole gate.** Each of the three ends or edits somebody's run — the close sweeps worktree
directories of closed tasks, the stop takes a worker off work another session is watching, the
dismiss stops reports addressed to another owner — and a call that
carries no session identity is refused, over any task in the store including a live foreign one. The gate is
the same direction as `requireSweeper`: proven, never assumed. For `stop` and `dismiss`,
`!allowed` is where the refusal STARTS rather than where it ends: both read the
second door below before refusing, so a call this gate does not admit may still be admitted as an
approver of the task. `done` reads this gate and nothing else.

**`stop` and `dismiss` have a second door, and `done` has not.** Cleaning up after one accepted
piece is three commands — `sweep`, `dismiss`, `stop`. A `mailbox` claim is not that proof: it would take the mailbox off a live orchestrator mid-run. The three
share ONE proof, `approverHere` in `lib/store.js`: a participant of THIS task with role
`approver` whose recorded session is the calling one, taken from the record's own session the way
direct worker↔approver traffic is proven (`requireDirectSender`) — the full id by equality, the
short prefix only where no full id was recorded, and a record carrying no session at all is not a
way in. `sweep` reads it through [`requireSweeper`](#requiresweeper--who-may-sweep-a-piece); `stop`
and `dismiss` read it beside `ownership`, so the owner passes on `allowed` and the approver on
this. Nobody else moved: a stranger and a call that names no session are refused as before, with
the same head and the same route. **`done` is deliberately outside the three** — closing the run is
the owner's, and a verdict holds it there.

**A refusal to an approver-shaped caller says which of the two proofs failed**
(`unprovenApproverLine`): the approver record of this task carries no session of its own, or it is
on record under a session that is not this one — both ids printed, so the reader is not left
hunting for a foreign session where there is none. It is said only where the task HAS an approver
record and the call named a session: told to a call that can name neither, it would be advice about
a door that caller cannot open either way.

**A task with no recorded owner belongs to nobody, and the exception is named.** The owner
is written only when the environment supplied identity at `createTask`, so a run opened
from a shell that names no session has no owner by construction — nothing about it can be
proven beyond the caller naming itself, and that is exactly what is asked of it. Such a
task is not migrated and is not locked away: a session that names itself may close it. A
call that names nothing is refused there too, because "nobody owns it" is not "anybody may".

**The cost is named as well: a shell with no harness identity can no longer run these three
commands.** A harness names its own session, so the route out is a session that does.
`ownerRoute` has a branch per story, and each has to be walkable by whoever gets it:
`mailbox {claim: true}` goes to the owner whose daemon died; a task with no recorded owner
has no owning session to send anyone to, so its route is "any session that names itself";
and an environment where two harnesses name themselves is repaired by removing a variable,
not by finding a session. That last case is the one [Session identity](02-host.md#session-identity)
separates as `contested`: the head then carries the resolver's own reason, which lists the
variables found — a refusal that said "no session identity" there would send its reader
hunting for what was present twice over. **`other-address` has no branch and throws**: its
`owner` is `null` because the gate never looked the owner up, so both texts would read
"records no mailbox owner" about a task that has one. Nothing true is available to print
there, and a wrong line is worse than a stack.

A successor already registered as a peer on the root can use `promptobus_mailbox {claim: true, task: <root id>}` from its exact registered session on a server declaring `orchestrator`. Peer registration is not consent to displace a live owner. See [Claim](04-protocol.md#claim) for the takeover precondition and effects.

**The same gate is what a process hits when its environment carries only its own variable.**
That process is a shell command, or `promptobus mcp` started from one.
`CLAUDE_CODE_SESSION_ID`, `CURSOR_CONVERSATION_ID` and `CODEX_THREAD_ID` are the three
answers. `status` prints the lone id as `owner`. `done`, `stop` and `dismiss` from a
different id in that variable take the `foreign` branch above. The mailbox tool in that
same process, asked without `claim`, gives that session a copy and leaves the originals.
`claim` is the rebind [Claim](04-protocol.md#claim) describes: the foreign route of this
gate tells the session to claim and then repeat the command, and the claim call writes
the calling session as the owner. A harness MCP server that does not receive the
variable is not this process — [02-host § Session identity](02-host.md#session-identity).

### `dismiss` — stop watching a finished participant

Source: `lib/dismiss.ts`, `dismiss`.

The subject is its own, not a branch of `done` or `status`: closing a task sweeps the
whole run, and printing state only reads — dismiss changes one participant's journal
and is done mid-run, on every slice acceptance.

What dismiss does and does not do:

- **stops future warden reports** about this address — one filter, in
  `blockedParticipants` ([status.ts](../../lib/status.ts)), and all three channels go through it:
  the warden postcard and the line in tool replies. Postcards already sent are not
  recalled;
- **does not touch the mailbox.** Writing to a dismissed address is legal: the address
  stays a participant, and the message waits for either a live session `mailbox` or a
  participant raised again. Refusing a `result` would be a lost message where the
  mechanism promises delivery;
- **does not stop the session or close the task** — both commands stay with the person
  and `promptobus done`.

### `stopManaged` — stop managed sessions of a closed task

Source: `lib/done.ts`, `stopManaged`.

Stop managed sessions of a closed task. A session the mechanism started, it
also closes: before this task a person stopped it by hand (`claude stop <id>`
on acceptance), and the cost of delay was double — live sessions piled up on
the machine, and worktree cleanup after a live session does not run at all,
because the directory would leave from under its `cwd`.

Only `managed` with a live session are stopped: the task owner has no session
behind them at all, and `attached` the driver did not start and has no right
to dispose of. A refusal of one participant does not break the walk — named
out loud and we go on: this is the same walk after the task is closed, and
you cannot throw from it.

`registry` is a set seam: a stand-in driver counts calls without touching
live `claude`. `snapshot` is a second seam, a function over participants:
`done` supplies it so the whole command is hermetic in one argument; without
it the snapshot is built with the same `registry`.

### `sweep` — clean up after one accepted piece

Source: `lib/sweep.ts`, `sweep`.

Clean up after one accepted piece; the task stays active. The order is fixed and every step
before the lock is a refusal point, in this order: resolve the task, refuse a closed one,
prove the right, the address, the liveness of the session. Only then is the journal lock
taken, and the destructive stretch runs inside it.

The target of `sweep`, `stop` and `dismiss` may be any participant address admitted by the declared registry, including a gate step such as `security:<slug>`. They act on the named participant's record. The owner step's files and tree are outside a gate step's cleanup.

The OpenCode cleanup hook matches both task and participant address and preserves live peers.
`done` awaits that hook for each dead participant in its existing closed-task walk.
Live or unknown participants with a cleanup hook keep the sweep pending, even without a worktree.
After their sessions are gone, a later `done` removes their remaining harness state.

The list of what is going is named BEFORE the first removal, the same move `done` and
`stop` make with theirs: the command is irreversible, and a person reading the output
should see what is leaving rather than what left.

**A closed task is refused, and an explicit `--task` is not a way in.** The command promises
the task stays active and prints that line at the end; on a closed task the line would be a
lie, and what is left of one goes with `done` instead.

The exit code is 0 for every lawful outcome, a kept tree included — "not provably merged"
is a verdict, not a failure, and the line carrying it is a warning. It is 1 when git refused
a removal the disposition had already approved, and 1 for every refusal.

### `keptPaths` — what the piece sweep must never take

Source: `lib/sweep.ts`, `keptPaths`.

The run's telemetry and its mailboxes, as absolute paths: `task.json`, `messages/`,
`waits/`, `inbox/`, `history/`, `health.json`, `supervisor.log` and `stalls.json`.

It is derived rather than chosen. `recordTelemetry` reads exactly these to write a run's
rows — the journal for the participant records and their windows, the canonical messages
for idle time, the warden log and `health.json` for delivery latency, and the `waits/`
sidecar for throughput. A path dropped from this list is a path the sweep becomes free to
take, and the cost of taking one is a telemetry row that silently reads zero.

`keptBy` is the check: it answers which kept path a removal would land inside, and the
remover throws on a non-null answer instead of running.

### `requireSweeper` — who may sweep a piece

Source: `lib/sweep.ts`, `requireSweeper`.

The task mailbox owner, or a participant of this task with role `approver` whose recorded
session is the calling one. Nobody else, and the right is a positive proof: the caller
must be shown to be one of the two, and everything else refuses.

**`stop` and `dismiss` now admit the same two callers, and the set of three cleanup commands is
one recipe again** — the shape
[ADR-017](../adr/adr-017-the-owner-gate-is-a-positive-proof.md) named without
being able to execute it. All three read `allowed` from
[`ownership`](#ownership--the-owner-gate-of-done-stop-and-dismiss) and refuse every absence
([ADR-017](../adr/adr-017-the-owner-gate-is-a-positive-proof.md)), and all three take the approver
from the one home the proof lives in, `approverHere` in `lib/store.js` — this function calls it,
`stop` and `dismiss` call it beside their owner gate, and there is no second copy to drift.

**Two things still part the sweep from the owner gate.** `done` is not lifted with the cleanup
pair: closing the run is the owner's. And a task with no recorded owner parts them the other way —
the owner gate lets a session that names itself through such a task (`ownerless`), while the sweep
refuses it unless an approver proves the session, because what it deletes is a worktree and a branch
of a participant in a task where the others are still working.

The approver's proof is the one direct worker↔approver traffic uses (`requireDirectSender`):
the record must carry a session of its own, and `foreignSessionOf` must not call the caller
foreign to it. A record with no session proves nothing and is not a way in.

### `artifactRecords` — every record proven before a path is built from it

Source: `lib/sweep.ts`, `artifactRecords`.

Every artifact record of the task, each parsed, validated against the `artifact` schema, and
turned into two absolute paths — the blob and the `files/` entry — only if both stay direct
children of the task's own directories.

The reason is that a removal target is built from record fields. A record naming a
`sha256` that climbs out of the task directory would aim `rm` at a neighbour's journal, and a
record with no `filename` would throw while joining a path — after the worktree was already
gone. Both are met here, before the first side effect. A record this walk cannot read stops
the whole sweep and is named in the refusal: a piece does not leave on a guess about what the
rest of the task holds.

### `artifactPlan` — the blobs and files of one piece

Source: `lib/sweep.ts`, `artifactPlan`.

The records of the artifacts one participant sent.

The sender lives on the message, not on the artifact record, so the canonical messages
are the only place that binds an artifact to whoever sent it. The `files/` entry is
addressed by the name the record carries — `sendSync` writes it from `placeFile` after the
digest, so a second send of the same payload is recorded under the numbered name that
actually landed — and identity is then proven by the inode the entry shares with its blob.
Both halves are needed: the name alone could name a foreign file, and the inode alone
cannot tell two entries of one deduplicated blob apart. An entry whose inode does not match
is left in place.

### `sweepArtifacts` — the removals of one piece, under the publication lock

Source: `lib/sweep.ts`, `sweepArtifacts`.

`sweep` does not call this. The function prints nothing: it returns counts. Artifact
records, `files/` entries and blobs stay with the task journal. Retention removes the
whole journal directory once the task is past the age threshold. `removeJournals` and
`engine.prune` delete that directory and do not call `blobNamed`. The function still
removes those three, in that order, under the publication lock, when a caller invokes it.

**A blob leaves only when nothing names it, and the question has one answer.** That answer
is `blobNamed` in the package ([04-protocol](04-protocol.md#store-layout)) — a metadata
record of the task, or a hard link beyond the blob file itself. Two separate readings
of the records and the link count could disagree: one could call a payload nobody's
while the other still held it.

**The reading happens under the publication lock.** A send that carries an artifact writes
the payload, names it and writes the record inside that same lock, so this function either has
not started or sees a finished publication — never the window between a payload and its
record, where nothing names it at all. The lock is the publication one and not the
journal's: the journal lock is held here across a worktree removal, and an artifact send
must not wait on git. The records are read ONCE, and only after the lock is in hand: a set
read before the wait would miss what landed during it, and re-reading them per blob is
quadratic in the task's artifacts. Under the lock nothing else can publish, so the only
later change to that set is this function's own removals, tracked as they are made.

A blob something still names stays in place. An entry whose inode does not match its
blob stays in place. The function prints neither case.

### `childOf` — a path built from a record field stays a direct child

Source: `lib/sweep.ts`, `childOf`.

The path under `dir` for `name`, or `null` when `name` is empty, absolute, or walks out of
`dir` — including through a separator of its own. The schema already refuses those shapes on
a well-formed record; this is the second reading, on the path rather than on the field, so a
future record shape cannot widen a removal by widening a pattern.

### `sweepTree` — the tree and branch of one piece

Source: `lib/sweep.ts`, `sweepTree`.

The worktree directory of one participant and the `worktree-` branch behind it, decided by
`inspectWorktree` and `worktreeDisposition` — the same pair `done` uses, so there is no
second opinion about what "merged" means. Both `done` and `sweep` verify proven continuity
before Git removal: matching task and participant records, repository path, absolute worktree
path, recorded branch, current Git registration, and the `promptobus-owner.json` generation
marker in the worktree's Git administrative directory. Legacy trees without a recorded
generation and trees recreated at the same path and branch with a missing or different
generation stay in place with a diagnosis.

The role registry decides which tree can be taken. An `edits-tree` step may sweep its own worktree; a `writes-main-tree` step may sweep its own accepted worktree but never a path the owner step names, including an alias of the same physical directory. In that case the gate's session files can still go. A `reads-diff` step and governance participants have no worktree to remove, even if a stale record carries one. Their session files can still go. Artifact records stay on every step.

It answers one of four states. Artifact records, `files/` entries and blobs stay on
every state. `removed` and `none` are the states that take the tree when there is one;
`kept` and `vanished` hold the tree.

**`vanished` is not `none`, and the difference is the whole point of having both.** `none`
means the record names no worktree at all — a reviewer, say — so there is nothing to prove
and nothing to hold back. `vanished` means the journal names a directory that is not on
disk: neither measurement can run, so nothing of that piece is judged taken, and its blobs
and files stay with the branch that may still be the only copy. The orphaned registration in
`.git/worktrees` is pruned either way.

### `takePiece` — the destructive stretch, under the journal lock

Source: `lib/sweep.ts`, `takePiece`.

Everything that removes anything runs inside `withTaskLockAsync`, which uses the existing
asynchronous directory lock. The journal lock and both registered journal-cache suspensions
remain held until the participant cleanup hook settles. Same-process synchronous re-lift
refuses while that asynchronous lock is held; another process waits for it and times out
with the journal-busy refusal if cleanup has not finished. The destructive stretch returns
a Promise, so callers await `sweep` before reporting completion.

A synchronous or asynchronous hook failure refuses the sweep with
`could not clear the harness state of participant <address>: <error>; participant files retained`.
The worktree and participant files stay in place, the lock is released, and the command
fails. A later confirmed cleanup can retry. The installed OpenCode hook borrows only this
exact home/task lock for its record retirement; custom hooks keep their public arguments,
and unrelated callers still acquire their own lock. `done` passes the same private scope
without permission to borrow a lock. If the registry scan is empty, the installed hook
checks both the exact selected entry and the owned primary path, including the legacy
worker path without `metadata.sessionRecord`. Only confirmed absence returns zero;
a present, unreadable or mismatched record refuses and stays in place.
The deterministic delayed/rejected
hook and concurrent re-lift checks are `node test/promptobus-sweep-async.test.mjs`.

The lock is there for one race: `spawn` writes a participant record through that same lock,
so a re-lift of the swept address between the liveness check and the removals would put a
new worktree and new sidecars under a walk already taking the old ones away. Under the lock
the record is read again and compared with the mark taken before it — the session reference,
the worktree, the clone and the lift stamp — and a changed mark refuses with nothing removed.
Liveness is asked a second time there for the same reason.

It returns its refusals instead of calling `fail`: an exit from under the lock would leave
the lock directory behind for the next command to wait on.

### Participant live checks

The source checkout owns the Cursor, Codex, mixed and Claude E2E live scripts.
Importing one throws `LIVE_SCRIPT_IMPORT` and starts nothing; `node --check` is the syntax check. A stand sets `PROMPTOBUS_STUB_BIN` only after stub binaries and isolated state homes are proved, and a missing proof refuses to search `PATH`. A proved stand then keeps `PATH` on that stub directory and clears `PROMPTOBUS_CURSOR_INSTALL_DIRS`.
Their shared scenario uses a fresh canonical task identity and a visible work title
that distinguishes simultaneous runs. Cursor continues to read the host's declared
state home. E2E handled aborts await exact session stop and owned-process death;
unknown or surviving processes retain the stand, and SIGKILL leftovers remain held
without verified lifecycle evidence. Commands and the account/fixture boundary are
in [contributing](../guides/contributing.md#participant-live-scenarios).

### `bgSessionsCache` — live background sessions by the names we set at spawn

Source: `lib/liftoff.ts`, `bgSessionsCache`.

Live background sessions by the names we set at spawn. The `claude agents --json`
format is not a contract: if we did not parse it — we say so, we do not invent state.

A successful parse is remembered until reset, keyed by the resolved binary and
poll environment. `status` and task snapshots read the list per participant;
without memory each participant would cost a separate launch. A parse refusal is
not cached: one failed parse must not declare every later read `unknown`.

The suite resets after spawn/stop (`sandbox.mjs`); `awaitSession`, each task
heartbeat, each batch of new bindings and each service lifetime observation reset before their snapshots.
The shared service also observes managed clients between task heartbeats. Those
reads run in its single Worker with the fixed common poll environment; the main
thread accepts their result only while the owned launch record is unchanged.
Provider unavailability or a record changed during observation leaves liveness
unknown. A later read may recover; an unknown read never grants authority or
proves death. The shared 60-second subprocess timeout is a wedge ceiling, not a
latency budget. Background reads serialize on that Worker, so one slow provider
can delay the next observation.

## BB participant lifecycle

A new run started by a BB thread can expose its native Codex and OpenCode sessions as read-only children of that thread. The origin belongs to the root task and applies to its nested tasks. The [Native Panel plugin](../../integrations/bb-native-observer/README.md#native-session-threads) feeds recorded native output to BB's provider event translators when BB advertises passive observation. Promptobus retains execution and Stop ownership.

Observation requires a recorded native protocol and version (1 or 2). The writer checks the source version, key, driver and native session ID against the recorded origin. It validates existing frames on open and checks new frames before appending. OpenCode repeats the check under the writer lock before interrupting the session.

`bb promptobus recovery inspect --task <id> --participant <id>` reports durable
launch intent and delivery state. Candidate threads for a lost spawn reply are
diagnostic only; the command does not bind them or spawn replacements. Explicit
operator inspection and preservation are required before candidate cleanup.

The optional local BB plugin exposes `bb promptobus task create`, `participant add`,
`participant get`, `participant stop`, `participant resume`, `participant archive`,
`recovery run` and `bindings`. The
coordinator is an existing unmanaged Git environment. `add --environment <id>`
reuses a local environment; `add --new-environment --base-branch <branch>` delegates
worktree creation to BB. Returned SDK paths and ids are authoritative.

New worktree provisioning and reused Cursor/OpenCode environments use a preparation
turn without assignment or plugin rights, followed by confirmed Stop, cleared
preparation model context and canonical binding before the first assignment.
Reuse must retain the recorded environment id. A dispatch wait cannot update the
tool catalog of a provider session started before binding; the preparation session
is discarded before assignment. SDK ordering fixtures prove this local boundary,
not live bridge recovery for a provider session that still has no bridge.
Selected tools publish MCP schemas with root `type: "object"`; the Host context
inspect/read union keeps its strict validation. Live OpenCode verification covers
authenticated task, mailbox and send calls. Cursor MCP server availability is
verified, but its authenticated calls remain unverified: BB gives non-user turns
`permissionEscalation: "deny"` and rejects approval requests before a user
interaction is created. A genuine user turn with **Allow once** for exact bound
tools is a prospective remedy; it does not require broader provider permissions.

`get` awaits async SDK state and returns a plain SessionView plus original BB status.
`stop` requires fresh available idle state with no background agents. Stopping and
offline observations block cleanup. `archive` preserves a complete patch snapshot
and result refs in the coordinator before BB archive/retirement. It requires archived
lifecycle children and refuses incomplete preservation. Neither command accepts work.
Native `done`, `sweep` and journal pruning retain BB resources. Direct BB operator
controls can bypass these barriers; preserve through the adapter first.

Plugin Stop records a durable wake pause before the SDK call; reload and late
send replies cannot resume it.
Initial assignments carry a durable launch marker; stopped launches retain their
thread and intent as orphaned. Dispatch refreshes interruption history after async
checks, so an earlier observation cannot override a recorded active Stop.
Resume explicitly re-enables bounded continuation after checking fresh identity,
task and idle/interaction state. Active BB Stop is
replayed from interruption history. Already-idle BB Stop has no replayable marker
in SDK0.6.15; use plugin Stop for a durable pause. `recovery run` reconciles recorded
threads and canonical mail once, without clearing pause or creating another thread.
Unknown/offline state waits; errors, stopping, rejected/interrupted turns and denied
interactions require operator recovery. In a strict host-resolved BB collection
(`launchAdmission` RPC on `hostContract`), strict Host launch admission requires an
explicit `declared` harness selection (refusing non-declared selections with
`policy-conflict`) and binds `collection` build identity plus `projectId`,
`environmentId`, `providerId`, `threadId`, `task`, `participant`, `role` and `cwd`
through `preflight`, `prepareLaunch` and `final` before `task create`,
`participant add`, `participant resume`, and reviewer
`thread/start` / `thread/resume`. Automatic delivery checks `launchAdmission`
(`phase: 'mode'`) for `collection` build identity and policy mode and relies on prior
strict admission from `spawn` or `participant resume` rather than running
`preflight`/`prepareLaunch`/`final`. In that mode, `idle` runtime
liveness distinguishes `live` (which continues delivery even when the harness is
disabled, without new launch admission), `released` (including `participant stop`,
`system/thread/interrupted`, `thread/context/cleared`, `provider/error`,
`system/error`, non-completed `turn/completed`, and release/stop `system/operation`)
and `unknown`: both `released` and `unknown` keep unread mail in the canonical
mailbox with zero `queue-if-active` calls and zero grants until live runtime proof
or explicit `participant resume` strict launch admission succeeds. See [wake recovery](../../integrations/bb/README.md#wake-and-recovery).

See [plugin lifecycle](../../integrations/bb/README.md#lifecycle) and
[ADR-031](../adr/adr-031-bb-environment-lifecycle.md).

### Requested effort

Effort in participant metadata and launch argv is the requested value. `requested effort` in
spawn/teamlead/review output does not assert an effective setting. Promptobus checks the requested
Claude effort against `effortLevels` regardless of the CLI version. Nonzero refusals and
exit-zero warnings remain visible, including a warning that ignores `ultracode` and uses
the default effort.
Successful launch alone does not establish effective effort, and this path adds no session
cleanup or lifecycle refusal.
