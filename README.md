# Promptobus

[![CI](https://github.com/Velklish/promptobus/actions/workflows/ci.yml/badge.svg)](https://github.com/Velklish/promptobus/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js 26+](https://img.shields.io/badge/node-%3E%3D26-brightgreen.svg)](package.json)

Harness-neutral bus for agent sessions: tasks, mailboxes, artifacts and participant sessions.

Promptobus lets one agent session — the orchestrator — hand work to other sessions and get it back. Workers edit isolated git worktrees, a reviewer reads a diff with fresh eyes, an approver accepts one green piece, and all of them exchange typed messages, artifacts and status through a task kept on disk under `.promptobus/`. No session shares another's chat transcript, and a session that dies is replaced by one that claims the same mailbox and continues.

The bus does not know your workspace. Every call receives a host that answers for the current directory, Git and `promptobus.json`; the CLI builds a standalone one, and a consumer tool can pass its own. The package was extracted from a private workspace tool so that the bus can run on its own, and it drives Claude Code, Cursor, Codex and OpenCode sessions through one driver contract.

## Features

- **On-disk task store.** One directory per task: `task.json`, per-participant inboxes and history, artifacts as hard links to their blobs, and a `files/` folder a person can open. A task may have a root parent; `status` shows its children and `done` waits for each child to close. Seven message types — `task`, `status`, `question`, `answer`, `artifact`, `result`, `review` — and a JSON schema for every record shape.
- **Task digest.** `digest` prints the root and child tasks, each participant's latest status first line, questions and their age across linked roots, answer debts, and pieces by their current pipeline step. Peer messages record their origin task, so a later same-slug link cannot answer an older root's question. A legacy question whose origin is unknown is marked `UNRESOLVED PROVENANCE`. `--json` carries the same page for scripts without starting a harness.
- **Run activity feed.** `observe` reads one task's orchestrator correspondence and persisted stall changes for the already bound owner, without taking mail. It does not grant access to a separate Codex Desktop chat or wake it.
- **Governance routes.** Registered teamleads of the same root exchange `question`, `answer`, `status` and `artifact` directly. `link` registers two root tasks as peers; a send to one peer enters the other root's orchestrator mailbox under the source peer address. `user` asks a root or child orchestrator by `question`, receives `answer` or `status`, and `reporter` never sends as itself. Its restricted ask tool writes as `user`. Other traffic follows the root orchestrator. The [route table](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/reference/04-protocol.md#addresses) gives each decision; `ask` registers `user` on first use.
- **Workers in worktrees.** `promptobus spawn` starts a session in an isolated git worktree of the target repository, hands it the brief and the bus, and leaves the main tree untouched. All four native drivers drop inherited parent session state, including OpenCode contact, session id, holder password and config paths; the child keeps its own launch values. A failed OpenCode lift removes its record, log and registry entry only after confirmed credential revocation and owned holder exit; unknown cleanup retains its references. An OpenCode lift grants `external_directory` for the session directory and `addDirs`, and replies `once` if an ask for those roots is still pending. A filesystem root is not granted and is not answered. Any other pending ask fails the lift, and `viewOf` reports it as `permission ask pending`. OpenCode wake posts only after a valid message tail proves idle; unreadable or busy state waits for retry. OpenCode cleanup matches both task and participant address; `sweep` awaits the selected participant's cleanup under the journal lock; `done` awaits each dead participant's cleanup. Live or unknown participants with a cleanup hook keep the sweep pending, even without a worktree. A failed cleanup retains the worktree and participant files for recovery. If Git cannot identify the linked checkout unambiguously, Promptobus refuses to reuse it.
- **Selected native context.** A worker name already bound to another repository is refused with both repository names before context is checked. Selected context sources must still be regular files at open time; an unsupported source cannot block preparation waiting for input.
- **Codex Stop accounting.** Stop requires terminal turn/command evidence and app-server output closure within one deadline. A matched `declined` command with no process, exit or output can prove a non-start outcome; its null exit stays null. Unresolved stops retain their record and private home; selected lifecycle receipts remain outside it. Experimental direct-tool capture also requires original responses bound to their call IDs and accepted execution context. Native recovery, close and cleanup validate the retained launch proof, including a teamlead's verified parent/child alias. A same-slug relift retains prior proof until the actual new launch binds both seats; unresolved dispatch blocks close and another relift. See [Codex holder shutdown](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/reference/05-drivers.md#codex-holder-shutdown) for the capture profile and live limitations. A managed Codex orchestrator can request its own Stop and receives a pending result; confirmation follows actual command completion and app-server closure. The shared service retires a stopped managed Codex client only after matching its retained receipt and confirming its owned processes are gone.

- **Codex teamlead recovery.** After a stopped Codex teamlead's child mailbox is claimed and its task closed, root `done` accepts the matching retained Stop proof. Claiming a live mailbox does not prove Stop. See [the child recovery path](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/reference/03-cli.md#spawn).
- **Managed Codex root owner.** `promptobus lead --brief ./task.md --harness codex --permission-mode full-access` creates a new root task and binds its native thread before the first turn.
  Actionable mail wakes the owner; readable progress-only `status` does not start a turn.
  The owner coordinates workers and reviews through the same journal; existing tasks retain their owner.
- **Teamleads for child tasks.** `promptobus spawn --teamlead --brief ./group.md --task <root>` lifts a Claude Code, Codex or OpenCode orchestrator at the install root. It owns one child task, reports to the root as `teamlead:<slug>`, reads root mail in its child task's mailbox, and repairs an interrupted lift on retry. Its first tool call can already send to `root:<root slug>`. A relift updates both addresses to the new session; a dry-run leaves a pending repair untouched. A Codex teamlead completed worker lifts on all three harnesses and real Claude Code, Cursor and Codex reviews with `full-access`; their `workspace-write` lifts refused. Cursor cannot isolate project permissions and assignment files at the shared install root. It refuses teamlead, reporter and managed root launches.
- **Reporter for the person.** `promptobus report --task <root>` lifts one read-only reporter session at the install root. It answers from the tree digest and journals, or asks the root orchestrator as `user` through its restricted MCP tool. Ask an existing reporter with `report --task <root> --question <text>`; its completed reply prints in the terminal.
- **Declared gate lifts.** `promptobus step <name> <path> --task <id>` lifts a named gate of the declared pipeline. The first gate has no predecessor precondition; every later gate needs a result from the preceding gate's participant for the same subject, committed after its current causal assignment boundary. A `writes-main-tree` gate also needs the owner's result, under the same subject and currency condition, whether or not it is the first gate. `review` selects the first read-only gate; a repeat sends its participant a fresh snapshot.
- **Addressed acceptance.** `review <path> --task <id> --approver` lifts the first `writes-main-tree` gate once the owner, and the preceding gate's participant when the pipeline declares one, have each committed a result for the same subject after their current causal assignment boundary. It accepts the piece in its own worktree and advances the clone root only with a fast-forward. Its registered address can talk directly to the owner step in that task while the calling session holds it through a session id or validated record pointer, and the canonical exchange stays in the task journal.
- **Durable message order.** Store-local logical IDs order new commits through clock rollback and restart while timestamps remain wall-clock measurements. Initial prompts have causal assignment boundaries without synthetic messages. Strict committed facts refuse incomplete assignment evidence; wake hints track current unread identities, including delayed refs with older IDs.
- **Four harnesses, one contract.** Drivers for Claude Code, Cursor, Codex and OpenCode; `promptobus.json` lists which of them a workspace may spawn. Supported roles and measured live coverage differ by harness; see the driver contracts. Managed HTTP admission requires actual owned native creation and storage/process proof: Claude startup, Cursor fresh persist receipt/pane/SQLite, or OpenCode createSession/database/serve. A requested ID, endpoint or path alone cannot authorize tools; installed native workflows remain separate verification.
  Managed HTTP clients can discover tools while waiting for native admission. Tool calls require a binding to the same launch and a matching Host environment, even on a reused connection.
  Managed OpenCode lifts set a late config layer and confirm the launch-owned connections before prompting the participant, even when project configuration names the same servers.
- **Codex telemetry during HTTP dispatch.** Once a stable full proof succeeds, synchronous fences tolerate changes limited to holder event timestamps, event names and rate limits. Identity, launch, Stop, process, permission and unknown record changes remain refusals; tool effects are not retried.
- **Reviewer replacement.** Commands for repeating a review include the recorded `--harness`. A live observation takes precedence over a retained Stop receipt. If a reviewer session is dead, `review` preserves its last terminal result beside the new diff. The replacement's initial prompt points to the complete result for closure checks. It also restores every verified preterminal finding checkpoint in full, even if the reviewer never sent a result. A failed Cursor or OpenCode launch loses its journal sender identity even if admission remains unconfirmed; its checkpoints remain readable and the native record is kept for inspection.
  OpenCode cleanup waits within its existing deadline for the holder to exit if a process check is inconclusive.
  If a refused OpenCode model selection could not record its Stop, retry `stop` at the same reviewer address once the journal is writable, then repeat `review`.
- **MCP server and hooks.** `promptobus mcp` exposes six tools over stdio, including three restricted to a proven reporter session. `promptobus install` writes the Stop and SessionStart loop guard for Claude Code and Codex, and a stop guard for Cursor. The guard returns a turn while mail is unread or an answer is owed; a warden wakes the addressee when mail arrives. The native orchestrator waits on actionable mail: retained progress does not consume its silence or busy retry budget. An unavailable-owner contact hint requires explicit user direction before mailbox takeover; sharing a workspace grants no authority. Which types ask for an answer is a published table. `status` prints `UNANSWERED` after an ordinary participant's turn ends owing one, or as soon as an orchestrator receives a question from `user`.
- **Model routing.** Name a strategy instead of a model and the resolver picks harness, model and effort from a rated catalog, intersected with what your accounts can run right now. Five strategies, overlay files for local overrides, and a calibration command that proposes overlay lines from your own telemetry.
- **Optional BB source plugin.** Authenticated tools, a constrained reviewer, BB-owned environments, durable automatic wake pause and preserved artifacts. The historical six-role workflow used BB 0.45.0, SDK 0.6.15 and Codex CLI 0.162.0-alpha.2 with `gpt-6.1-sol` / `low`. An isolated native permission proof measured Codex CLI 0.162.0-alpha.17.2 with `gpt-6.1-sol` / `high`; that measurement does not establish `xhigh`, a full six-role workflow on this build or live sidebar rendering. Existing-path registration and display names have SDK fixture coverage. The native patch denial has exact exec-source and isolated-child router attribution, without a separately observed nested target event. Setup and limits live in `integrations/bb/README.md`; build this source checkout with its matching packed library.
- **Compact BB review evidence.** The immutable generation captures the checked launcher's terminal outcome and assembles current evidence from finalized originals and actual upload IDs. An optional history index keeps required earlier findings and failures explicit without counting them as current gates. Give participants the source checkout's BB evidence recipe before their first check; formatting repair runs no unchanged suite.
- **Library exports.** Import `DRIVER_DECLARATIONS` from `promptobus/integration` for driver metadata without a default. Call `driverFor(DRIVER_DECLARATIONS, selectedId)` from `promptobus/driver`. Engine, host contract, driver contract, hook planner and portable role instruction renderers are exported with TypeScript types; the bundled runtime also reuses the package's canonical atomic, quoting and process helpers through built implementation modules, and the package has no runtime dependencies. Import role renderers from `promptobus/instructions`; native and BB source mapping is in `lib/prompts/README.md`.
- **Process skills included.** `promptobus install` lays out `skills/orchestrate` and `skills/solo-review` into the project skill location of each selected harness and owns them. The orchestration skill gives the measured thresholds for a flat task or a two-level tree, teamlead escalation rules, one wording rule for a message to the person, and the reporter's journal-answering contract. Evidence of a check is the command, its exit code and the gate count in the participant report and in `result.md`; a bespoke verification harness is not evidence. The review skill tells an agent how to ask for a review.
- **Root thread lifetime.** At the agreed batch boundary or context threshold, save a [root handoff](skills/orchestrate/SKILL.md#root-thread-handoff) and agree who will own the original run before exiting. An ordinary root can pass to an approved fresh conversation. Managed Codex resume keeps the same thread and history; a fresh managed thread needs its own task.
- **Planned pauses.** The [orchestrate skill](skills/orchestrate/SKILL.md#planned-whole-run-pause) explains how to checkpoint a whole run before a harness limit reset, continue live sessions and relift a verified dead teamlead with a continuation brief. The owner sets the threshold; the bus does not pause the run or schedule its restart.

The root Git package does not include or install the optional BB plugin.
The optional plugin's constrained reviewer verifies the runtime restrictions without a numeric Codex version limit.

## Requirements

- Node.js 26 or newer
- Git — worktrees, diffs and freshness checks
- At least one harness CLI on `PATH` for `spawn` and `review`: Claude Code, Cursor (`cursor-agent`, plus `tmux`), Codex, or OpenCode
- Participant sessions are lifted on macOS and Linux. Windows is outside the participant contract (owner decision, 2026-09-16): the Cursor participant is a tmux pane and the Codex holder is an app-server process measured on macOS only, and neither is adapted, probed or promised on Windows. The CLI itself, including the host layer, stays cross-platform. Asynchronous commands refuse Windows `.cmd`/`.bat` wrappers before launch because killing the wrapper cannot cancel its descendants; use a native `.exe`. Synchronous batch execution is unchanged.

Cursor delivery requires a readable tmux pane. If the pane cannot be read after Enter, Promptobus reports delivery as unconfirmed, not as a missing session.
- For working on the package itself: `tmux` and `ast-grep` (see [Development](#development))

## Installation

Before installing or upgrading Promptobus, changing configuration, or migrating state, run `node --version` and select Node.js 26 or newer. Version 0.32.1 raises the minimum from Node.js 20; Node.js 20 and 22 are no longer supported. Do this manual check before any configuration or migration command.

The package is not on the npm registry. Install the current GitHub release as a local library dependency:

```bash
npm install github:Velklish/promptobus#v0.39.0
```

For a global CLI on `PATH`, use the same pinned tag:

```bash
npm install -g github:Velklish/promptobus#v0.39.0
promptobus --version
```

From a clone:

```bash
npm install
npm run build
node bin/promptobus.js --version
```

The last command prints `promptobus` and the version from `package.json`.

### Prepare a BB Codex root profile — creation unavailable

The installed owner command `promptobus-bb-root` validates the selected BB
workspace and prepares its owned profile and project configuration. Ordinary BB
creation through this shipped entrypoint is unsupported: the public BB route does
not provide trusted proof of the selected provider's effective Codex home and
launch context before creation. A separate trusted Codex probe, even one whose
`initialize` reply names a home, cannot establish the provider's context.

The preparation needs Node.js 26+, macOS or Linux, the public `bb` CLI and the
matching optional BB plugin. The explicit environment must already belong to
the project and canonical workspace. `--native-store` names an existing account
store; it does not configure or prove the BB provider's environment. The command
changes no native trust, login, account or global configuration.

```bash
promptobus-bb-root --root /absolute/workspace --profile ordinary-owner \
  --native-store /absolute/native-account-store \
  --project prj_owner --environment env_owner < ./owner-prompt.md
```

The command validates at most 64 KiB of UTF-8 prompt input, creates a standalone
Host, approves the scoped profile and prepares only its exact owned
`.codex/config.toml` and `.codex/hooks.json`. Unowned, changed or partial files
refuse without replacement. Then it exits 2 with:

```json
{"profile":"ordinary-owner","root":"/absolute/workspace","ready":false,"reason":"provider-context-unavailable","creation":"notAttempted"}
```

No native trust probe, creation callback or public BB spawn is attempted. There
is no instruction to approve a separate probe home or repeat this command to
unlock creation. `creation: "notAttempted"` describes this invocation; it does
not assert that saved pending, uncertain or bound operations are absent. Those
owned records remain intact, and changed project/environment selectors still
refuse. This unsupported entrypoint does not establish ordinary BB readiness.

The existing library's trusted consumer callback, known bindings and recovery
rules remain separate. Standalone use does not require BB. Run
`promptobus-bb-root --help` for the installed command's supported arguments;
the `ready: false` boundary above still applies.

### 1. Declare the workspace

Create `promptobus.json` at the workspace root. The standalone host walks up from the current directory to find it and keeps the store in `.promptobus/` beside it — add that directory to `.gitignore`. On the way up it passes over a repository's own `promptobus.json` that holds only `generate`, `trustedHooks` or both ([02-host § Standalone host](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/reference/02-host.md#standalone-host)).

```json
{
  "tools": ["claude", "cursor", "codex"]
}
```

`tools` is the spawn allow-list: `--harness` must name one of them. An explicit or recorded strategy can select an eligible harness for a new `spawn` or `review`. Without a routing decision or an explicit choice, a new launch requires exactly one eligible harness. For scripts that relied on Claude Code, add `--harness claude` and include `claude` in `tools`. A repeat `spawn` reuses its participant's recorded harness. A repeat `review` reuses the reviewer's recorded harness unless an allowed explicit harness rebind takes effect. Omitting `tools` or setting `tools: []` disables new standalone launches.

Optional keys the host reads: `commandName`, `locale`, `version`, `rules` (extra rule files for participants), `mcp` (servers copied to a participant), `skills` (a directory of process skills), `pipeline` (the owner step and the gates a piece passes after it — [install § 2](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/guides/install.md#the-pipeline)). A repository that generates its own process skills declares the command in its own `promptobus.json` under `generate`, as an argv array.

`spawn --repo` and `review` take a Git repository inside this root. The path is canonicalized first. If it is then outside the root, the command refuses that location. A directory whose name starts with `..` stays inside. A symlink spelling of this root is the same root. Spawn and review then use the canonical path of the clone you named ([02-host § Standalone host](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/reference/02-host.md#standalone-host)).

### 2. Give the orchestrator the MCP server

Participant lifts write their own MCP entries. Register the orchestrator's stdio server separately in the project file for its harness: Claude Code `.mcp.json`, Cursor `.cursor/mcp.json`, or Codex `.codex/config.toml`. The [install guide](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/guides/install.md#3-mcp-server-for-the-orchestrator) gives valid snippets, trust prerequisites and read-only verification commands for each. `promptobus install` writes hooks and skills, not this MCP entry.

### 3. Install the project hooks

Hook install is a separate command, not an npm `postinstall`:

```bash
promptobus install --harnesses claude,cursor,codex   # the list is required on the first install
promptobus install --check                          # exit 1 when the project files drifted
promptobus install --dry-run                        # print the pending writes, write nothing
promptobus uninstall                                # remove owned hooks only
```

The installer edits `.claude/settings.json`, `.cursor/hooks.json` and `.codex/hooks.json`, keeps foreign hooks and unknown fields, and records the installed list as `harnesses` in `promptobus.json` — that field is not the spawn allow-list. Trust the project hooks in your harness afterwards: [Hooks, trust, and troubleshooting](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/guides/hooks-and-trust.md).

## Usage

### Quick start

Write the assignment in a Markdown brief.

Spawn tolerates participant records with missing or null addresses while preserving task ownership checks and sidecar name collision refusals.

For a managed Codex root, start coordination from the brief:

```bash
promptobus lead --brief ./task.md --harness codex --model gpt-6-astra --permission-mode full-access
promptobus status --task <id>
```

The command prints the new task id. The holder continues the owner in the background;
from a plain terminal, `promptobus ask "What is complete?" --task <id>` asks it and
`promptobus ask --answers --task <id>` reads its replies. Its private home avoids a shared
project layer. Selected skills support an aliased system temporary directory while
preserving the participant's home identity and refusing links inside its private container.
Before model input, the holder refuses changed owner access and requires a fresh lift.
If owner access expires, renew the normal owner login and perform a fresh lift.
A retained managed Codex root whose holder and app-server have both exited uses `lead --resume`
to start a new app-server only when its current-version native binding and captured
process births are retained. Legacy birthless records refuse without migration or
state deletion. Participants never receive the owner's refresh token. See [Lead](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/reference/03-cli.md).

Codex launch planning checks an existing registry `sessions` directory before native
start. It must belong to the current user, have no group or other permissions, and
use its canonical path without a symbolic link at the leaf. A refusal names the
directory; if a directory you own has mode `0755`, change it to `0700` before retrying.
The driver preserves existing permissions and records. An earlier unresolved native
launch still requires its own Stop proof.

The managed Codex root requires explicit `full-access`: `workspace-write` participant lifts are
unsupported and refuse before launch. Each participant keeps its own permission profile.
The Desktop chat supplies the brief and reads results; the managed owner holds the mailbox
and receives delivery. Use `lead --resume --task <id>` for its retained owner; a new lead
does not take over an existing Desktop mailbox.

For OpenCode, add `opencode` to `tools` and run `promptobus lead --harness opencode --model provider/model --brief ./task.md` with a configured provider and model. The server must confirm the selection. Resume needs the original session and database.

For Claude Code, `promptobus lead --harness claude --brief ./task.md` requires a matching background registration and SessionStart. Resume checks the retained conversation. This path has fixture coverage only.

From an existing orchestrator session, lift a worker:

```bash
promptobus spawn --repo ./my-repo --brief ./brief.md --task-title "Rename the billing module" --harness claude
promptobus status
```

`--repo` is a path on disk and `--brief` is required. The worker gets a worktree, the brief and the bus; its first message is a `status`. `--worker <slug>` keeps its flag name when a pipeline renames the owner: an owner named `builder` is addressed as `builder:<slug>`, and the default remains `worker:<slug>`. Read mail from the orchestrator session with the `promptobus_mailbox` tool — the warden knocks when something arrives, and the Stop guard does not let a worker's turn end while mail is unread or while it owes an answer it has not sent. Answer a `question` with `promptobus_send`. A `result` goes to a reviewer; send its findings back to the worker as `review`, and accept the work only after the reviewer returns a pass without findings.

Ask for an independent reading of the diff:

```bash
promptobus review ./my-repo --title "Review the rename" --harness claude
```

The path is required, `--title` opens a new review task, and `--task <id>` sends a new snapshot to a reviewer that is already up. On a declared pipeline, lift a gate by name after its predecessor reports:

```bash
promptobus step security ./my-repo --task <id> --harness claude
```

A Cursor reviewer mechanically denies file and shell writes. On `cursor-agent` 2026.11.05-86047df and `cursor-agent` 2026.11.22-e9042b2 a host-classified external MCP write is denied as `Mcp(server:tool)`. A full Promptobus round-trip is not established by that fixture: it measured tool denial. The [recorded managed Cursor run](https://github.com/Velklish/promptobus/commit/048443066baf4824a4112189bc8dcb090fc2daf0) confirmed the round trip on one build, not ordinary installed-profile qualification. A Codex reviewer disables shell execution tools and reads files through bounded MCP reads in its read-only sandbox, including `read_files` for independent file ranges. An opencode reviewer denies file and shell writes through the holder permission map. See [03-cli § Review](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/reference/03-cli.md#review).

Close the task when the work is accepted:

```bash
promptobus done
```

After a native Codex root stops itself, the workspace service owner closes each
stopped child task, then the root task, with
`promptobus service close-task --task <id> --json`, followed by
`promptobus service stop --json`. This terminal-only route requires retained Stop
proof and drains the named task's watch without claiming its mailbox. It retains
journals, receipts and worktrees; it does not perform `done` cleanup or telemetry.
Claude and BB tasks are outside this route. See the
[service closure order](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/reference/03-cli.md#shared-service).

For process accounting, count the shared listener and its warden Worker as one OS process. Count provider processes separately. Confirming the listener exited does not establish that all owned descendants exited or that a historical grant retired.

When a participant joins, changes sessions or restarts with the same session ID, the warden checks the new binding before the next delivery attempt. A live participant can receive a knock before the next heartbeat. If a later check cannot confirm liveness, delivery pauses without shortening the retry delay. Once the session is live again, `status` shows the last delivery result and the warden checks for new mail.

On macOS, the warden waits one second between inbox polling rounds. Aborting an idle task wakes its loop immediately.

If the recorded driver or session cannot be identified, check `status` and restore the original binding before retrying cleanup. Stop and sweep cannot infer a session’s driver from the current launch settings.

For native Codex participants, call `stop <address>` before `done`: active or unresolved native work refuses close before journal or cleanup changes, even with `--keep-sessions`. When that participant's harness already reports the session dead and there is no Stop receipt, the mailbox owner calls `abandon [<address>]` first, from whichever harness names this session. The journal records the missing receipt and does not invent a Stop receipt; a live session is refused. A repeated native close preserves the first stamps and does not repeat cleanup. Other harnesses retain stop-on-close behavior. A caught preparation failure before driver invocation releases only its exact never-invoked native reservation, retaining the worktree and mail for retry. Native reporter recovery and piece sweep require the same terminal proof as the worker and reviewer. After that check, `done` removes a mechanism-created worktree and its branch once the work is proven merged, and appends local telemetry records at close. It removes contact points for closed tasks and the files of dead, slugged participants; a failed or unresolved cleanup hook leaves that task closed with cleanup pending, preserves its files and worktree, and excludes its journal from retention deletion in that pass. A sessionless `user` keeps its journal and mail without needing participant files.

At the core message boundary, closing refuses sends whose intent has not committed
with `task-closed`. Earlier committed fan-out can still finish or recover on the
closed task. Close does not drain an already admitted artifact stream; published
artifact records and links remain because another committed message may use them.

`promptobus done` writes one local telemetry record per recorded harness generation of a participant with a model, plus teamleads and the root orchestrator with a recorded session identity or model.

An approver does its squash, gates, archive and acceptance commit in a separate worktree based on local main. Cursor loads its approver MCP entry, permission rules and hooks from `.cursor/` in that worktree. If its session is gone or stale, `status` gives the relift command for the recorded review subject with `--approver`. After the final commit, it verifies the clone root is on main and runs `promptobus lease --key <clone> -- git -C <clone> merge --ff-only <approver branch>`. The keyed lease keeps bus publishers out of the same clone index at once, even if a lease wrapper dies while its publication command runs. If main moved, it redoes the squash on current main and reruns gates before retrying. `sweep` and `done` remove the approver's worktree and branch after the branch is taken and its session has stopped.

A fresh Codex approver reserves its native launch before worktree preparation.
Its thread and registry pointer bind to that reservation; another launch requires
confirmed Stop proof. A pending flag on legacy or unresolved work does not permit
replacement.

### Commands

| Command | What it does |
|---|---|
| `promptobus lead --resume --task <id>` | Resume an active retained managed root with its original native history; live or closed owners refuse |
| `promptobus lead --brief <file> --harness codex --permission-mode full-access` | Start a managed Codex root orchestrator. `--task`, `--title`, routing flags, `--dry-run`; unsupported permissions and existing tasks are refused |
| `promptobus spawn --repo <path> --brief <file>` | Start a worker in an isolated git worktree of a repository inside the install root. A path outside that root is refused with its location. A worker name that shares files with an existing task participant is refused. `--new-task` or `--task <id>`, `--title`, `--task-title`, `--harness`, `--model`, `--effort`, `--strategy`, `--dry-run` |
| `promptobus spawn --teamlead --brief <file> --task <root>` | Start a child-task orchestrator at the install root on Claude Code, Codex or OpenCode. `--slug`, `--harness`, `--strategy`, `--model`, `--effort`, `--permission-mode`, `--allow-payg`, `--refresh`, `--dry-run` |
| `promptobus step <name> <path> --task <id>` | Lift the named declared gate: the first gate has no predecessor precondition; a later gate needs the preceding gate's result for the same subject after its causal assignment boundary; a `writes-main-tree` gate also needs the owner's result under the same condition, whether or not it is the first gate. `--base <ref>`, `--brief <file>` for a writer, routing flags, `--dry-run` |
| `promptobus review <path>` | Lift the first `reads-diff` gate on a snapshot of the diff; `--approver` selects the first `writes-main-tree` gate. A repository outside the install root is refused. `--title` or `--task <id>`, `--base <ref>`, `--strategy`, `--dry-run` |
| `promptobus report --task <root> --question <text>` | Ask the existing reporter and print its completed reply |
| `promptobus report --task <root>` | Lift one read-only reporter at the install root. With the shipped catalog, use `--harness opencode --model provider/model` on OpenCode 2.3.2 and omit the strategy. Routing flags and `--dry-run` are supported; a child task or second live reporter is refused |
| `promptobus models` | What the resolver would pick now and what each account has left. Subcommands `validate`, `strategy [--set <s> \| --clear]`, `calibrate [--write]`; `--clear-exhausted <harness>` |
| `promptobus status` | The machine lease, then active roots with their child tasks: participants by piece and declared step order, unread mail, session state, missing-session diagnostics, routing and review-round counts |
| `promptobus stats [--task <id>]` | Read persisted participant generations, including teamleads and the root: wall time, uncached input, cache-read, cache-write, output, bus counts and reasons for missing measurements. No harness calls; opaque participant keys remain after journal pruning |
| `promptobus digest [--task <id>] [--json]` | A read-only page of active task trees or the selected task's root tree: latest status lines, questions with open or unresolved provenance state, stalls, `SILENT` and `UNANSWERED`, and pieces by current pipeline step |
| `promptobus observe --task <id> [--after <cursor>] [--wait <seconds>]` | One read-only JSON activity page for the bound orchestrator of that task; pass `nextCursor` back as `--after` to resume |
| `promptobus send <address>` | Write one message as the address this session holds in the task; `--body` or `--file`, `--type`, `--task`, `--artifact`. There is no `--from` |
| `promptobus link <task-a> <task-b>` | Register two active root tasks as peers, from the owner session of either task |
| `promptobus unlink <task-a> <task-b>` | Remove the reciprocal peer records, or the surviving record after one journal is pruned; earlier mail remains in surviving journals |
| `promptobus ask "<text>" --task <id>` | Ask as `user` from a plain terminal; a participant's harness identity, including an MCP session record, is refused. `--to teamlead:<slug>` asks that child task's orchestrator. `ask --answers --task <id>` prints and consumes the user mailbox |
| `promptobus done` | Close after confirmed native Stop, or after `abandon` when that harness already reports the session dead; other harnesses stop on close unless `--keep-sessions`. Then remove journals closed more than 14 days ago. `--older-than <days>` previews a shorter age and deletes nothing; `--yes` applies that preview |
| `promptobus abandon [<address>]` | Retire a participant whose own harness reports the session dead and who has no Stop receipt. The mailbox owner calls it from any harness that names this session. The journal names the missing receipt and does not gain a Stop receipt. A live session is refused |
| `promptobus stop <address>` | Stop one participant and leave the task open. Self-Stop can be pending. Unconfirmed Stop retains the record. Confirmed Stop retires the disposable session record. |
| `promptobus sweep <address>` | Clean up after one accepted piece, including a declared step, and leave the task active: its own worktree and branch when the merge is provable, and its files in `workers/`. Artifact records, `files/` entries and blobs stay with the task journal. A main-tree gate cannot remove the owner's worktree |
| `promptobus dismiss <address>` | Stop watching a finished participant, including a declared step — the watch only, the process is not touched |
| `promptobus history` | Journal of read mail, oldest first; `--limit <n>` or `--all` |
| `promptobus message-order rebuild` | Explicitly rebuild the host-selected store's logical head from retained messages, intents and causal assignment boundaries; unreadable or unsupported state refuses, and immutable old records stay unchanged |
| `promptobus guard` | Loop guard for the Stop hook: exit 2 returns the turn while mail is unread — in this task or in another task this session orchestrates — or while an owed answer has not been sent |
| `promptobus warden` | Task listener. Any bus command starts it; `PROMPTOBUS_WARDEN=off` disables auto-start |
| `promptobus lease -- <command…>` | Optional FIFO coordination for a declared controlled measurement; `--key <directory>` isolates a named conflict, including same-clone publication. Independent ordinary suites and gates need no global lease. Wait bound defaults to 1800 s |
| `promptobus mcp` | MCP server over stdio |
| `promptobus install` / `uninstall` | Write or remove the project-level hooks |

Launch previews read the journal without recovering it, use local observations of harness availability and session state, and leave missing Git objects unfetched. Review preview requires Git with `--no-lazy-fetch` and refuses paths that need an external Git filter. If the Host reports an uncached requirement, `--dry-run` prints its source and unresolved ref.

`promptobus help` prints every flag; it and `--version` work without a `promptobus.json`.

### MCP tools

| Tool | Input | Does |
|---|---|---|
| `promptobus_send` | `{ to, type, body, artifactPath?, artifact?, task? }` | Send a typed message to a registered participant. The tool description lists the installation's active pipeline steps; the [route table](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/reference/04-protocol.md#addresses) decides which pair and type are allowed. The sender is the address this session holds in that task |
| `promptobus_mailbox` | `{ claim?, message?, task? }` | Without `message` it lists headers and marks them read; with `message` it returns that one body and marks nothing. On the orchestrator address, a call that names no session gets a copy, leaves the originals, and the reply says so. `claim: true` takes over a mailbox from a previous session |
| `promptobus_task` | `{ task?, checkpointDiff? }` | Task metadata, participants, artifact directory. A reviewer supplies the exact opened diff path for its checkpoint subject |
| `promptobus_digest` | `{ task? }` | Reporter only: the root tree as `digest --json` |
| `promptobus_status` | `{ task? }` | Reporter only: the root tree status and live session state |
| `promptobus_ask` | `{ body?, answers?, after?, task? }` | Reporter only: ask as `user`; read later answers without consuming the user mailbox |

The full names a session sees are `mcp__promptobus__promptobus_send` and the same prefix for the other tools. Without `task` the server uses `PROMPTOBUS_TASK`, then the session's binding, then the only active task.

Naming a task does not register a contact point there unless the declared address is listed and the session can prove it holds that address. The driver also checks that the contact point belongs to that session. A refused handoff does not start a listener and can be retried on the same connection; an authorized join without a contact point can still start a listener. The orchestrator owner gate, including its ownerless-task rule, still applies.

A worker sends an artifact named by its result before sending that result, reads the landed filename from the immediate reply to its own `promptobus_send` call, and uses it in the header without ending the turn. The bus may number a colliding filename. Ordinary attachments use `artifactPath`. Native reviewers send inline checkpoints to the orchestrator with `artifact: { content, subject }`, using the subject returned for the exact opened diff. A checkpoint holds up to 1,000,000 UTF-8 bytes. The reviewer sends its terminal `result` separately.

### Model routing

```bash
promptobus models --strategy balanced                       # the pick, every candidate, every reason
promptobus models --role security --strategy economy        # a declared reads-diff step
promptobus spawn --repo ./my-repo --brief ./brief.md --strategy quality
promptobus models strategy --set balance                    # record a default for later spawn and review
promptobus models calibrate                                 # propose overlay ratings from local telemetry
```

The catalog roles are worker, reviewer and approver, with soft quality floors 5, 9 and 7. `models --role` also accepts a declared step name: the step kind supplies its catalog role, and an explicit floor in the declaration takes precedence over that role's floor. The strategies are `quality`, `balanced`, `speed`, `economy` and `balance`. The first four weigh the qualities of a `harness + model + effort` tuple; `balance` answers which of your subscriptions to spend, preferring the harness furthest behind the pace of its own limit window. Precedence is the flag, then the recorded overlay default, then nothing — a call without a strategy takes the unrouted path. `--harness`, `--model` and `--effort` are constraints on the resolver's choice and are never replaced. A `--model` the catalog does not rate is not routed: the lift runs that id as typed, still under the allow and deny lists in force, so the catalog does not block a newly released model, and the harness binary accepts or refuses the id.

The cache and `user` overlay are account-scoped by default; the standalone host's writable `workspace` overlay is under `<promptobusHome>/model-routing.json`. `models strategy --set` and `--clear` write that workspace layer, and a set value shadowed by a higher layer produces a warning. For a disposable standalone run, set `PROMPTOBUS_ROUTING_STATE_DIR` to an absolute directory to store the cache and telemetry there without moving the overlays or harness homes.

An old availability-cache lock blocks persistence rather than being removed automatically. Preflight still reports what it probed. If the lock remains, stop all writers using that cache before removing the `.lock` file named in the warning.

Set relative window capacity at `account.<harness>.capacity.<kind>` (positive, at most 1,000,000,000) in an overlay. `models` shows the effective plan and capacity. A missing capacity uses 1; plan names do not supply numeric defaults.

`caps.liveParticipants.<harness>` bounds fresh lifts with a reservation under the task lock. Live and unknown participants and pending launches occupy seats, including teamleads before child linking. Refusals name the cap and overlay path. Stop the recorded launcher, then use `promptobus stop ADDRESS --task TASK` to recover an unresolved reservation after verified session exit. `models` and dry runs reserve no seat. See [model routing reference](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/reference/03-cli.md#model-routing).

`ROUTED_ROLES` in the catalog is the runtime source for catalog roles; the host's role registry adds declared step names to routing and overlay validation. Routing decisions and telemetry records carry both names, while calibration shows per-step counts without adding step-specific catalog ratings. `orchestrator` and other addressed-but-unrouted roles are rejected where routing policy or selection names a role and excluded from routing projections.

OpenCode routing can select `opencode-go/minimax-m3`. Its windows are a local estimate from `opencode stats` and are `no-pace`: after `account.opencode.allowance.monthlyTokens` is set, the percentage scales `remaining` under the weighted strategies, excludes the tuple when the window is spent, takes no part in pace, and does not raise `near-limit`, because a `no-pace` window is not a pace representative. Model ids ending in `-free` or `-contributor` are never chosen automatically. `models` probes the harnesses by default and updates the availability cache; `--no-probe` reads its last-known facts without asking the harnesses. The decision names each window's age and source. When an account runs short it prints a `near-limit` line with the strategy to switch to, and nothing switches on its own — that line is a pace measurement and falls silent under the strategy it would propose, which is not the same fact as `unknown-remaining`, the harness exposing no limit source at all. A tuple whose binding window is 90 % used or more leaves automatic selection as `window-nearly-spent`, unless `--harness` or `--model` names it. The cache and the telemetry file live under your home directory by default. Both have mode `0600`, hold no prompt or token contents, and are never sent anywhere. The telemetry record does not promise spend for an attached session; Codex rollout token usage is deliberately not imported into the throughput sidecar because the rollout is outside the bus and lacks model-active time. Commands, reason codes and error codes: [reference/03-cli.md § Model routing](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/reference/03-cli.md#model-routing); the catalog and the overlay file to copy: [guides/model-routing.md](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/guides/model-routing.md).

`import { telemetryStats } from 'promptobus/telemetry'` exposes the typed descriptive per-role run summary: it derives wall-clock time, bus-message counts, close-time mailbox timing and the bottleneck role from persisted rows. Run-wide quota deltas stay in `quotaEvidence` with harness/window coverage; a role's `quotaCostPercent` remains null and its state is `ambiguous` or `unavailable` because overlapping participants cannot be assigned that delta, with `ambiguous` coming only from validated measured quota coverage; a same-harness record with no matching window counts as unavailable, malformed windows contribute no quota evidence, and a missing or invalid scope is not treated as account-wide. Per-role numeric totals require complete record coverage, and bottleneckRole is null when wall-clock coverage is incomplete. Missing attached-session spend, model turns and model-active time remain unavailable.

`promptobus stats [--task <id>]` prints persisted participant generations with wall time, token kinds, bus counts and reasons for missing measurements. It reads telemetry and optional journal labels without calling a harness.

The text `promptobus models` output also reads telemetry for the record count and file size. `promptobus models calibrate` proposes `speed` and `quotaCost` ratings; it applies them to the user overlay only with `--write` and confirmation. Embedded hosts can read structured routing findings with `routingDiagnosis(host)` from `promptobus/integration`, or invoke `models validate` through `runPromptobus` from `promptobus/cli` for CLI output.

### Environment

| Variable | Effect |
|---|---|
| `PROMPTOBUS_HOME` | Store directory for a process that already knows it — what spawn sets for a participant's MCP server |
| `PROMPTOBUS_TASK` | Task id the MCP tools use when the call names none |
| `PROMPTOBUS_WARDEN=off` | Disable the warden auto-start; participants then poll `promptobus_mailbox` |

## Library

```js
import { openEngine, PROTOCOL_VERSION } from 'promptobus';
import { createStandaloneHost } from 'promptobus/host';
import { planPromptobusHooks } from 'promptobus/hooks';
import { createRegistry } from 'promptobus/driver';
import { runPromptobus } from 'promptobus/cli';
```

| Specifier | Contents |
|---|---|
| `promptobus` | `openEngine`, `inspectStoreMigrationState`, `Task`, `Participant`, `Message`, `Artifact`, recoverable fan-out, history; the MCP factory; host and driver types |
| `promptobus/host` | The `PromptobusHost` contract and `createStandaloneHost` |
| `promptobus/hooks` | Hook planner for the Stop and SessionStart loop guard; Cursor installs its stop event only |
| `promptobus/bb-reviewer` | Constrained Codex executor and bounded file tools for the optional BB reviewer provider |
| `promptobus/participant-context` | Strict task declarations and shared metadata-only context admission for BB and native delivery |
| `promptobus/bb-host` | Host context delivery and role-classified canonical calls through a `BbContextHost` resolver |
| `promptobus/instructions` | Pure role instruction renderers, typed runtime bindings and BB skill delivery |
| `promptobus/driver` | Driver contract, `createRegistry`, session helpers, model-routing types |
| `promptobus/telemetry` | Participant generation rows and role summaries: `telemetryStats(host, { task })`, `telemetrySummary` and their record types |
| `promptobus/integration` | What a host embedding the bus reads instead of package files: the installed version, the values the CLI prints, the shipped drivers' declarations, the install plan, the routing readiness report, store migration marker inspection, physical install root ownership and shared Git exclude rules |
| `promptobus/cli` | `runPromptobus(argv, { host, cwd, env, input, output })` and `COMMANDS`, the command vocabulary |
| `promptobus/schemas/*` | Eight schemas under `promptobus/schemas/bus/` for store records, digest, pipeline and hand-off evidence, plus model-routing schemas under `promptobus/schemas/model-routing/` |

`openEngine` takes a store location (`root` or `home`) and a routing policy; it never searches the disk for a workspace. Package sources import only Node built-ins and never read `process.env` or write to stdout — diagnostics, session identity and the harness name arrive as arguments, so the environment and the output stay with the consumer. Details: [reference/01-overview.md](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/reference/01-overview.md), [reference/02-host.md](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/reference/02-host.md), [reference/04-protocol.md](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/reference/04-protocol.md).

Managed participant HTTP tools require the owner-realized actual native ID; a planned UUID or session-record pointer alone grants no tool access.
A pull driver can join the bus on its first tool call without implementing `registerWake`.
The shared service checks both MCP endpoints against the current client grant. A reviewer file session also needs its own read grant; a bus session ID does not open the file endpoint.

Native client registration checks compatibility with the active shared service
before starting a participant. A Claude Code teamlead's managed hooks use the
same child task and orchestrator address as its native client grant.

If an upgrade refuses a retained client, give the reported runtime fingerprint to
the original launcher owner. Matching the launcher does not authorize Stop:
the task mailbox owner or its registered approver can stop a managed participant;
an attached session's owner closes it through the harness.
A new service cannot apply its Stop-receipt check
to a client registered by a different runtime.

Managed Claude prompts and tools also require verified fresh startup and an
initialized MCP connection owned by that launch. If the transcript is absent at
the first prompt, admission uses the captured native process and the exact session
in the launch's native store. Tool hooks require the owned transcript.
Execution hooks block admission and MCP setup failures;
their command-failure policy requires Claude Code 2.1.295 or later. See the
[native binding contract](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/reference/05-drivers.md#shared-http-native-binding)
for fixture coverage and native verification limits.
Malformed or incomplete managed hook input blocks execution. Admission completed
at the first prompt also publishes the supplied native wake contact before that
prompt returns, without completing a turn.

For stdio configurations prepared directly by a driver, an MCP child whose harness omits its session variable receives a session-record pointer in the generated bus entry. The adapter accepts the pointer only when record and process resolve to the same physical home and name the exact task and address, even if the harness id is still null. Claude Code receives a preselected session UUID through `--session-id`; actual managed admission still requires its native startup proof. A manually registered orchestrator stdio entry without a pointer has no session identity in the measured Codex and Cursor MCP child paths, so its mailbox call returns a copy and leaves the originals unread. See [02-host § Session identity](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/reference/02-host.md#session-identity) and [ADR-019](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/adr/adr-019-session-address-per-task-lands.md).

## Development

```bash
git clone https://github.com/Velklish/promptobus.git
cd promptobus
npm ci               # builds core and runtime through prepare
npm run build        # builds dist/ and adjacent lib/ runtime outputs
npm test             # test/run.mjs runs flat and nested *.test.mjs files outside fixtures
npm run test:one -- <file.test.mjs>  # rebuild both projects and run one isolated file
npm run test:local -- --base <commit>  # local iteration from an explicit Git base
npm run audit        # publicity audit over tracked files and the packed tarball
npm run docs-links:external  # http(s) documentation links; not a gate
npm run codex-schema # verify holder operations offline and against a locally installed Codex CLI
npm run schema-skew  # record schemas against the installed package; not a project gate
```

Maintained runtime and CLI source is TypeScript: `src/` compiles to `dist/`, while `.ts`, `.mts` and `.cts` under `lib/` and `bin/` compile beside their source, even when no other module imports them. A fresh build restores executable permission on the standalone CLI. The tarball contains runtime JavaScript and declarations without authored TypeScript. `skills/`, `schemas/` and `models/` ship in the tarball.

Use a unique basename or a path relative to `test/` with `test:one` and `npm test -- --files`.
The local command reports selected and omitted groups and test files, builds the core and runtime,
then uses the same isolated runner and propagates its exit code. Add `--list` to
inspect the selection without building or running. Unknown or shared inputs require
the full suite; `npm test`, acceptance gates and CI always retain full acceptance
coverage.

The POSIX native launch fixture needs `mkfifo` on `PATH`.

The suite needs `git`, `tmux` and `ast-grep` (`npm install -g @ast-grep/cli@0.45.3`, the version CI pins). It runs files in a process pool with the wall-clock files in a serial group at the end, gives every file its own home and temp directory, seals `PATH` to a directory of stubs so no real harness binary is reached, and refuses a run that leaves a process behind. At the same boundary it removes every known harness identity before fixtures install their own, so running the suite from a participant of another harness does not create a second session identity. Live harness runs are never started in CI. Importing `scripts/live-*.mjs` starts nothing: `node --check` is the syntax check, and a stand sets `PROMPTOBUS_STUB_BIN` only after its stub binaries and state homes are proved, and then keeps `PATH` on that directory and clears `PROMPTOBUS_CURSOR_INSTALL_DIRS`. The live route remains `node scripts/live-*.mjs`. Deterministic fixtures execute the live Codex script with held stops to check cancellation ownership: normal cleanup cannot remove the sandbox while abort cleanup is awaiting its stop.
The Cursor and Codex loop runs in the pool. It checks which review the worker read, which result it sent and whether the same reviewer answered the second diff. The Claude loop runs in the serial group because it waits for the warden to report a silent turn.
The Codex and mixed live scripts refuse to start if they cannot observe the Codex config or process baseline. A failed observation after cleanup fails the run rather than certifying an unchanged config or no new processes.
The local stub suite in `test/live-mixed-registry-hygiene.test.mjs` checks the mixed run's personal Codex registry verdict against unchanged, added, removed, and replaced names across two snapshots.
The mixed cancellation fixture uses a controlled clock to check that both native Stops receive time from the same deadline and that Codex starts while Cursor Stop is held.

The Cursor adapter's event-loop test uses a fixed 100 ms delay in each of its two stub replies, so its `ticks` check does not depend on process startup speed; this delay is test-only. Its bounded Stop fixture captures the command PID before Node startup and prepares static fallback observations before Stop, retaining the original budget and separate yield, termination and UNKNOWN checks. The pause between a mailbox fetch and the following send waits for the warden's `deliveredAt` mark instead of sleeping a fixed interval. A pause that holds the turn stays a sleep. A missing task journal fails its own verdict instead of aborting the file.

Standalone-root malformed-credential controls use a separate owned foreground service process and home. The fixture confirms its fail-closed termination while the healthy admission service retains its actual owner identity and endpoint.

Socket-dependent groups probe their local listener before starting child processes. A sandbox refusal is a named skip only when the failure is the `listen` syscall with `EACCES` or `EPERM`; another error stays red. Skips never count as passes: the runner lists their checks and files, and its final summary calls out every file with zero passed checks so a wholly skipped suite cannot look fully exercised. Where local sockets are available, the probe succeeds and the original integration assertions run.

CI runs on Ubuntu with Node 26. macOS validation runs locally. The CI test step uses the job-owned temporary directory. On macOS, local acceptance uses a canonical temporary root: `TMPDIR="$(node -p "require('node:fs').realpathSync(require('node:os').tmpdir())")" npm test`. Explicit link fixtures retain their checks; handling arbitrary root aliases in the product is a separate compatibility boundary.

## Contributing

A change is complete when the reference, the affected README and `CHANGELOG.md` move with it and every gate the contributing guide lists exits 0. Everything the repository tracks and ships is English — Cyrillic stays only in named snapshots and marked test inputs — and nothing names an internal product or links into another repository. Full procedure: [contributing guide](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/guides/contributing.md).

The two-line comment limit covers tracked runtime code and contributor scripts. Cite tracked evidence by its path, not by a filename that happens to exist elsewhere in the checkout.

Contributors prepare and resume a committed release candidate with `npm run release -- prepare` and `npm run release -- verify`. `npm run release -- publish` requires its successful Linux main CI run before publishing the immutable tag; `npm run release -- smoke` separately checks the installed public tag. See the [release guide](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/guides/releasing.md).

## Documentation

- [Install](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/guides/install.md) — package, workspace file, MCP server, project hooks
- [Hooks, trust, and troubleshooting](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/guides/hooks-and-trust.md)
- [Model routing: the catalog and overlays](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/guides/model-routing.md)
- [Reference](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/reference/README.md) — overview, host, CLI, protocol
- [Glossary](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/GLOSSARY.md) and [Roadmap](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/ROADMAP.md)
- [Documentation index](https://github.com/Velklish/promptobus/blob/v0.39.0/docs/README.md) — guides, reference and the decision records
- Process skills: [orchestrate](skills/orchestrate/SKILL.md), [solo-review](skills/solo-review/SKILL.md)
- [CHANGELOG.md](https://github.com/Velklish/promptobus/blob/v0.39.0/CHANGELOG.md)

## License

[MIT](LICENSE)

## BB plugin

An explicitly approved BB Codex root profile can use `promptobus-root --profile
<id> -- <native-command> [args...]` for owner preflight and a POSIX `exec`
handoff. The transient preflight is not a Node proxy and issues no root
credential; the native headers helper and ordered hook still establish the
actual BB/native correspondence. A consumer applies the returned HTTP server
descriptor through its own config writer and supplies the same profile to the
pure hook plan before requiring reconnect.

Standalone roots use a separate explicit `approveStandaloneRootProfile` on
`promptobus/integration`, with an approved native executable/account store.
The POSIX launcher keeps the native PID and cwd; its private pending grant admits
tools after exact native hook/executable proof and a supported NEW command:
Codex `exec [controls] [--] <prompt>` or `--no-daemon [-- <prompt>]`, or foreground Claude
with no arguments and actual startup transcript proof. These routes still need
installed-version ordinary verification; a ledger or SessionStart alone is insufficient.
The process-owned Codex TUI/resume route requires explicit `--no-daemon`; native
exec runs in process, while Claude uses its native `headersHelper`. These modes
do not fall back from missing BB correspondence or inherit a managed credential.

The repository contains a separate source package, `integrations/bb/`,
which supplies a constrained Codex read-only reviewer provider and local engine-backed
participant tools. It is separate from the native harness registry. Setup and the
current activation boundary are described in that package's README.

A second optional package, `integrations/bb-native-observer/`, is a read-only BB dashboard for native Promptobus tasks.
It can notify their explicitly bound BB owner without consuming canonical mail.
Both plugins ship through a versioned Git collection with normal BB updates.
To install both plugins and inspect their installation, run:

```sh
bb plugin install git:https://github.com/Velklish/promptobus.git@^0.2.0 --tag-prefix bb/ --plugin promptobus
bb plugin install git:https://github.com/Velklish/promptobus.git@^0.2.0 --tag-prefix bb/ --plugin native-panel
bb promptobus doctor
bb promptobus runtime describe
```
