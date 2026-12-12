# Overview

The npm package name is `promptobus`. Version in `package.json` is `0.39.0`. License is MIT. Node.js `>=26`.

That number is maintained by the contributor release command, and the suite compares it to `package.json`, the first dated release heading in `CHANGELOG.md`, and an exact `v<version>` git tag when `HEAD` has one (`test/promptobus-package.test.mjs`): it moves in the commit that cuts a release, and in no other. A reader who needs the version of the tree in front of them asks the tree — `promptobus --version` prints it without a host file.

## Entry points

| Path | What it is |
|---|---|
| `bin/promptobus.js` | CLI. Help and `--version` use a thin host. Other commands load `createStandaloneHost`. |
| `lib/cli.js` | `runPromptobus(argv, { host, … })`. Host is required. |
| `src/index.ts` → `.` | Protocol, store v1, MCP factory, driver contract, host types, standalone host |
| `src/host-index.ts` → `./host` | Host contract and the standalone implementation |
| `src/hooks.ts` → `./hooks` | Hook planner |
| `lib/bb-reviewer.js` → `./bb-reviewer` | Constrained Codex executor and bounded file tools for the BB reviewer provider |
| `lib/participant-context.js` → `./participant-context` | Strict frozen task declarations and shared metadata-only context admission |
| `lib/bb-host.js` → `./bb-host` | Full Host rule/skill delivery and authenticated role-classified canonical calls |
| `lib/instructions.js` → `./instructions` | Pure role instruction renderers, typed runtime bindings and BB skill delivery |
| `src/driver.ts` → `./driver` | Driver contract |
| `src/telemetry.ts` → `./telemetry` | Participant telemetry summary |
| `lib/integration.js` → `./integration` | What a host reads instead of package files: printed values, driver declarations, install plan, routing report ([02-host § The host integration entry point](02-host.md#the-host-integration-entry-point)) |
| `lib/cli.js` → `./cli` | Command parser, and `COMMANDS`, the command vocabulary |
| `schemas/bus/*.json` → `./schemas/*` | Record and declaration schemas |

`promptobus send` dispatches through `lib/cli.js`. Commands that call `resolveTaskId` try an explicit task, then the session binding, then the sole active task (`lib/store.js`). A single leftover task can be selected by that last rule; several unbound active tasks require an explicit task. `review <path>` has its own directory pickup before it opens a new review task ([03-cli § Review](03-cli.md#review)). Without a routing decision or an explicit choice, a new launch requires exactly one eligible harness (`lib/strict-launch.ts`). A repeat `spawn` uses its participant's recorded driver; a repeat `review` uses its reviewer's recorded driver unless an allowed explicit rebind takes effect (`lib/spawn.js`, `lib/review.js`).

The package test installs the packed artifact and resolves each public specifier through Node's exports map, including one concrete schema, so a key-only mapping cannot pass. Its list of specifiers is the `exports` map itself, and it holds the arrow rows of the table above and the README's Library table equal to the map's keys.

The repeat-reviewer rebind is role-specific. An approver retains its original harness; see [Approver harness recovery](03-cli.md#approver-harness-recovery).

### Documentation in the package

`package.json` ships the README and the two process skills, but not `docs/`, `CHANGELOG.md`, `backslop.json` or `.github/`. Links from shipped Markdown to those source-only files use `https://github.com/Velklish/promptobus/blob/v<package version>/…` so an installed package keeps the documentation of its own release. The installer copies skill text without rewriting it (`lib/install.js`); links between the two installed skills remain relative, and the instructions needed to run the workflow are in the skill text. None of the shipped files names the repository's development tracker, except for one manifest field ([contributing § Public surface](../guides/contributing.md#public-surface)).

The contributor command `npm run release -- prepare X.Y.Z --date YYYY-MM-DD --receipt /durable/candidate.json` updates an explicit metadata list: `package.json` version, both root versions in `package-lock.json`, the overview version above, the `Unreleased` changelog heading, and release-pinned blob links and installation examples in `README.md`, `docs/guides/install.md` and `skills/orchestrate/SKILL.md`. Every listed path must exist and be tracked. It checks their agreement and commits the candidate before verification; it never creates a tag.

`npm run release -- verify --receipt /durable/candidate.json` checks metadata before starting build or gates. After build it runs the [integration preflight](../guides/contributing.md#integration-preflight) under the same execution permissions as the gates. A refusal prevents the suite from starting; a pass is not a gate result. Receipts retain the candidate commit/tree, exact command argv, required runtime identity, preflight and gate attempts, logs, exit codes, durations and explicit skips/not-run results outside all registered worktrees. Only successful commands with the same source, argv and required context are reused. The [release guide](../guides/releasing.md) defines the required context and the separate publication acceptance.

`npm run release -- publish --receipt /durable/candidate.json --run ID` requires completed local verification and successful exact-commit Linux evidence from the repository's main-push `ci.yml` run and required job/steps. The suite footer must come from the single `Run npm test` log segment. The command retains API evidence, full logs and separate skip diagnostics, then publishes an immutable annotated tag. If an interrupted invocation already pushed the recorded tag object, the receipt can be recovered without another push even after `main` advances. The workflow has main and PR triggers, not a tag trigger. `npm run release -- smoke --receipt /durable/candidate.json` separately installs the actual public Git tag and checks its version and resolved commit. The [release guide](../guides/releasing.md#publication-acceptance) defines candidate refs and interrupted publication recovery.

The package documentation check still compares every pinned tag with `package.json`. On `main` between releases, these links open the last tagged release's pages; current source pages are in this checkout. A prepared candidate points to a future destination until its candidate has passed main CI and its tag is published. An absent public tag is not proof of a successful remote installation.

The `.` entry point exports `Engine` and its public input and result types, including
`SendInput` and `SendSyncInput`; consumers do not need a deep import to name either send contract.

`npm run build` first compiles `src/` to `dist/`, then compiles maintained runtime TypeScript beside its source in `lib/`. `tsconfig.runtime.json` inherits strict checking, unused-code checks and `noEmitOnError` from `tsconfig.json`. Runtime imports keep their `.js` specifiers, and generated JavaScript and declarations retain the package's existing paths. Remaining JavaScript runtime modules and drivers keep their source paths until converted. Tests and development scripts remain JavaScript. The tarball includes generated runtime outputs and declarations without authored TypeScript.

## Store home

Default store directory name: `.promptobus`, the `ROOT_DIR` constant in `src/bus/layout.ts`. The standalone host's `homeOfRoot` uses that same constant; `PROMPTOBUS_HOME` overrides the path for a process that already knows the home (`lib/store.js`).

Layout of one task:

```
.promptobus/tasks/<task-id>/
  task.json
  .lock/
  links/<child-task-id>.json
  messages/
  intents/
    <id>.owner
  inbox/<participant-id>/
  history/<participant-id>/
  blobs/
  artifacts/
  broken/
    inbox/<participant-id>/
    artifacts/
    messages/
  files/
```

- `.lock/` is created while a read-modify-write is in progress; delete it only after the writing process is gone, following the refusal's `ps` or manual-cleanup guidance.
- `links/<child-task-id>.json` is a creation intent under a root task. It carries the child journal and its parent teamlead record until both journals are written. A child created with `NewTask.rootContact` includes that participant in the first journal. Creation and recovery require its role to be `root` and its `metadata.rootTask` to equal the parent ID. A top-level task cannot supply this contact. Recovery completes either missing half and removes the intent; keep an unfinished file for the next recovery pass.
- `intents/<id>.owner` is written beside an open intent; remove it only with an intent that is no longer open, while recovery sweeps orphaned leases.
- `broken/inbox/<participant-id>/` is written by mailbox readers when they isolate malformed refs; it is safe to delete after retaining its diagnostic and any record needed for repair.
- `broken/artifacts/` is written by artifact readers when they isolate malformed metadata; it is safe to delete after retaining its diagnostic and any record needed for repair.
- `broken/messages/` is written by recovery for malformed intents; it is safe to delete after retaining its diagnostic and any record needed for repair.

Mailbox readers share one `readRecord(file, name, attic)` for parse, validation and isolation. `read` and `peek` both keep an ENOENT skip and report every other read refusal, and `history` passes `attic = null` so it never moves a delivered record; all three use the same malformed-schema note.

**A ref that cannot be read counts as present and broken, never as absent.** `ENOENT` alone is a skip, and only there is silence right: the file went between the listing and the read because its owner claimed it, and that owner will deliver the message. Every other refusal — `EACCES`, `EPERM`, `EIO`, a directory where a file was expected, a full or unmounted volume — becomes a `BrokenNote` carrying that errno, with `attic: null` because the ref stays in place for a later visit. The two facts a reader must be able to tell apart are "somebody else already has this message" and "this message exists and I cannot open it": in an environment that refuses reads, a peek that dropped what it could not open reported no mail where the truth was cannot read the mail, and the participant waited for a message that was in front of it.

`files/` is the folder a person opens, and it holds two kinds of file: artifacts that arrived through the bus — hard links to their blobs under the names they came with — and what the mechanism puts there itself, the `review` diff (`review-<worker>.diff`) and the `spawn` brief (`brief-<worker>.md`). A taken name is never overwritten: the next file of that stem takes the following number (`brief-<worker>-2.md`).

Sidecar files the CLI writes (warden, wake, health, worker catalogs) sit in the same task directory. The engine API does not own them.

One file sits at the root of the store rather than under `tasks/`: `model-routing.json`, the `workspace` overlay layer, which under the standalone host is the writable one — the file `promptobus models strategy --set` records `defaults.strategy` in, mode `0600` ([02-host](02-host.md) § The writable layer). It is state the tool writes, which is why it is here and not in the repository root, and it is per-workspace exactly as the store is. The availability cache and the participant telemetry are NOT here: they are account-scoped and live at the paths `routingPaths()` names, off the user home under standalone.

## Machine lease

Source: `lib/lease.ts`. Decision and the options it was chosen over: [ADR-018](../adr/adr-018-the-bus-leases-the-machine-for-measurements.md).

Independent ordinary suites, gates, source work and preparation may overlap after worktree, output, temporary-root and writable-cache ownership is isolated and the approved actor/card limit is checked. Exclusivity applies to a named conflicting resource or an explicit controlled performance/load measurement. The optional machine lease lets one cooperating measuring run at a time onto it: `promptobus lease -- <command…>` ([03-cli](03-cli.md) § Lease) takes the lease, runs the command, and releases it when the command exits.

The lease is not in the store home: that home is per workspace, and the lease must be seen by every workspace of the machine. It lives in one directory per user of the machine:

```
/tmp/promptobus-<uid>/          (Windows: %TEMP%\promptobus-lease\)
  machine.lock/
    owner                       pid and since — written by the lock primitive
    holder.json                 address, task, command, cwd — for display only
  waiters/
    <pid>.json                  one per process waiting, removed when it stops waiting
```

The directory is trusted only when it is this user's own: a symbolic link, a non-directory or another uid's directory is refused before anything is created in it ([03-cli](03-cli.md) § Lease). Reading applies the same checks to the root and waiter directories, including the keyed parent, before cleanup. A missing directory stays absent on a read. `PROMPTOBUS_LEASE_DIR` replaces that path. It exists so a test run does not wait on the lease a real run holds around it; the suite's hygiene sets it beside each file's diverted home.

`machine.lock/` is the directory lock of § The lock: what it guards and what it cannot, taken with the wrapper's own pid. A lock whose pid no longer answers `kill 0` is dropped by the next taker; nothing is dropped by age. `holder.json` never decides liveness. Callers register before trying the lock; under it, only the oldest live waiter by `since` may run, with pid breaking equal timestamps. Retry timing cannot let a later waiter pass it. Reading removes a dead process's own regular `<pid>.json` waiter file, including an empty or truncated registration. Live incomplete writers, symlink entries, foreign files, unrecognized names and parsed records with a different pid are preserved.

`status` opens with the lease, before the tasks and even when none is active: `free`, `held by …`, or `left by a dead process …`, then one `waiting — …` line per live waiter ([03-cli](03-cli.md) § Status, done, sweep, dismiss, history).

Who is told: worker and approver preambles carry resource-isolation guidance and an addressed optional measurement command. Full suites and gates require no global lease by default. A controlled measurement names its relevant competitors and intentional parallel children; all relevant admitted work must cooperate with that scope. Bare commands elsewhere are not intercepted. Reviewer mechanics remain zero. Permission waits reserve no generic compute capacity; delayed execution rechecks current phase/token/scope/resource authority. Confirmed and UNKNOWN writers retain resource claims until terminal evidence permits release.

## MCP tools

Declared in `src/mcp/tools.ts` and listed in `lib/contract.js` as `PROMPTOBUS_TOOLS`:

- `promptobus_send`
- `promptobus_mailbox`
- `promptobus_task`
- `promptobus_digest`
- `promptobus_status`
- `promptobus_ask`

Each accepts an optional `task` id. Without it the server uses `PROMPTOBUS_TASK`, else the session binding, else the only active task.

`promptobus mcp` is JSON-RPC 2.0 over stdio (`lib/server.js`). Protocol versions the server accepts: `2025-06-18`, `2025-03-26`, `2024-11-05` (`lib/contract.js`).

### The MCP service: what the six tools do

Source: `src/mcp/service.ts`.

Promptobus service as the MCP layer sees it: the list of operations the
tools use. The list is explicit, not "the whole store", and that is the
point of the file — the boundary is visible to the eye, not inferred by
reading four modules. Operations take home as an argument: it arrives with
the process identity, and there is no second source for it.

The service is passed to the factory explicitly, and it has no default
implementation: half the list is the adapter's business, not the store.
Mailbox ownership, the "session → task" binding, active-task resolve, and
the `PROMPTOBUS_HOME=… · task=… · address=…` heading rest on session
identity, and only the adapter reads the environment. The consumer adapter
assembles the service.

`promptobus_digest`, `promptobus_status` and `promptobus_ask` require the declared `reporter`
role and a session that `senderFor` proves holds that root task's reporter
record. Every other role and a reporter with no proven binding are refused
before a digest read or user write. The digest tool returns the same JSON
shape as `digest --json`; the status tool reads the root tree's live session state. The ask tool sends a `question` as `user`; a
second call with `answers: true` and `after` set to that question's id
reads later `answer` messages without consuming the `user` mailbox.

`historyMessage` is the one read of history on the list: a message the
address has already read, by id — the body `promptobus_mailbox` returns. The
adapter reads the one history file named by that id; unread mail is not in it.
An id that is not a bare file name is no message, and a record that does not
read or validate is a refusal naming it, never a parser's error.

Addresses, not participant ids. Bus tools talk in addresses: the address is
declared to the participant by their mcp-config, health and contact points
are keyed by it, and a person reads it. Translating an address into a v1
record id is the adapter's job — where the adapter lives. The declared
address is the mailbox the process reads; the address a send is made from is
resolved per task by `senderFor`, from the record the session provably holds
([04-protocol § Addresses](04-protocol.md#addresses)).

### The stdio server: transport rules

Source: `src/mcp/server.ts`.

Bus MCP server: stdio transport, JSON-RPC 2.0 one message per line,
negotiation (`initialize` → `notifications/initialized` → `ping`),
`tools/list` and `tools/call`. The implementation is hand-rolled — the
package has no dependencies at all.

Protocol and dispatcher only. Everything that knows about the workspace,
harness, and consumer version arrives as callbacks: process identity, server
name and version, contact-point handoff, participant lines about Git and
the background session, stall diagnosis, and human error text. Callbacks
RETURN data and do not print: the stdout channel is taken by the protocol,
and one stray line in it breaks the client.

The package declares an error as a typed event; the consumer supplies the
text: JSON-RPC codes are part of the protocol and live here; the words are
part of the output and live at the adapter. A tool refusal is not one of
those: it arrives as text with `isError`, not as a protocol error, because
the agent must read it and fix the call rather than lose the connection.

### The tool declarations

Source: `src/mcp/tools.ts`.

Bus MCP-server tool declarations: names, descriptions, and input schemas.
The home is here, not at the consumer: a tool description is part of the
protocol, and it must travel with the code that runs it. The set itself is
also declared on the CLI side (`PROMPTOBUS_TOOLS` at the consumer) — `lint`
takes it from there, checking the quote in the documentation; a live
`tools/list` check holds the two declarations together.

**The name prefix is double on purpose**: the full name a session sees is
`mcp__promptobus__promptobus_send`. The client namespaces names itself, and
short `send` and `task` collide with foreign ones in a shared session set.
The full name distinguishes this server's tool from a tool with the same short
name in another server.

**There is no expectation tool in the set and there will not be one.** A
task has one alarm, and that is the warden.

**A body is one more argument of `promptobus_mailbox`, not a fourth tool.**
`promptobus_mailbox` takes `claim`, `message` and `task`. Without `message` it
returns headers and marks the mail read; with `message` set to an id from a
header it returns that one body and marks nothing
([04-protocol](04-protocol.md) § Messages: names, order and what a read marks).
The service declares six tools: `send`, `mailbox`, and `task` for participants,
and `digest`, `status`, and `ask` for a proven reporter. A separate body tool
would duplicate the mailbox operation.

**An undeclared top-level key is refused, and the refusal names it.** All
six declarations carry `additionalProperties: false`, and the server
checks the call against that same declaration before it resolves the task —
MCP clients do not validate a tool's input schema, so a schema that only
said so would change nothing. The allowed keys are read from the
declaration rather than repeated in the handler: two lists would drift, and
the drift shows itself only when a key is dropped in silence. That is what
happened live — a file sent under `artifactName` instead of `artifactPath`
left a `type=artifact` message with no attachment ([04-protocol](04-protocol.md) § Artifacts).
The rule covers every tool rather than `send` alone because the defect
is the class and not the one call: `promptobus_mailbox` given `claimed`
would have dropped the key and performed an ordinary take, leaving the
mailbox with the session that already held it. A caller that passes keys of
its own now meets a refusal naming the key.

### Rendering a reply for a participant

Source: `src/mcp/render.ts`.

Texts of bus-tool replies. The place is here, not at the consumer: these are
texts ABOUT CORRESPONDENCE — senders, types, participants, counts — and only
whoever knows the store can assemble them. Everything that knows about the
workspace arrives here through one `decorate` hook: participant lines about
the repository, worktree, and background session are assembled by the
adapter and handed over ready.
The `task` reply's `pipeline:` line prints the steps in order from the
optional `pipeline` member of `McpOptions`, which the adapter answers with the
host's `pipelineOf(host)`; a server raised without it prints the default
pipeline ([02-host § The pipeline declaration](02-host.md#the-pipeline-declaration)).
The reply also prints `parent:` and `children:`. The latter is read from child
journals, including children already done; each child has its own participants
and mailboxes. The service supplies the readable task list to the renderer.

A mailbox read is rendered as headers (`renderMessages`): the heading line
names the home, task and address, and under it one
line names the message id, the size in characters and the first line. The body
is rendered only by `renderMessage`, for one message asked by id.

### The package entry point

Source: `src/index.ts`.

Public Promptobus surface, the "." entry point. It is one — protocol and store v1:
tasks, participants, messages, artifacts, recoverable fan-out, and history.
Alongside it go out the bus vocabulary, the role registry ([04-protocol § The role
registry](04-protocol.md#the-role-registry)), task-directory files the store does not
hold, the MCP factory, the driver contract, and the
warden state machine.

Package-owned low-level helpers have one implementation in `src/`, and the
bundled `lib/` runtime imports their built implementation modules directly
(`dist/fs/atomic.js` for atomic writes and `dist/fs/shell.js` for shell quoting).
`pidAlive` remains on the package entry point as an existing primitive; atomic
write and shell-quoting helpers stay behind the package boundary. External
consumers should use protocol and store APIs, not disk paths. For the same
reason the store v1 paths are not visible outside: every operation goes through
`openEngine`.

A constraint invisible from this file: package sources import only Node
built-ins and their own files. No consumer modules, no Git, no workspace
layout, no harness land here — standalone builds rest on that, and the
import-boundary gate watches it. It also watches the other direction:
`process.env`, `process.stdout`, `process.stderr`, and `console.` are forbidden
in package sources. **Diagnostics, session identity, and the harness name
arrive as ARGUMENTS** — the same way `home` and `policy` do for `openEngine`:
the environment and the output stay the adapter's business.

### The sidecar: state beside the journal

Source: `src/sidecar.ts`.

Task-directory files no store holds: participant contact points, delivery
health, the warden mark and log, stall and end-of-turn marks, session-to-task
bindings, and the participant files directory.

Why they live here, not in a store. The store is versioned — correspondence,
participants, and artifacts move with the protocol version. These files do
not belong to the protocol at all: the adapter names their format and is the
one that reads and writes them.
A separate module makes that boundary visible: cutover replaced the store,
not these files.

The task-directory layout (`<home>/tasks/<id>`) comes from
[protocol.ts](../../src/protocol.ts), the shared bus dictionary.

### Warden

An orchestrator mailbox containing only `status` does not receive a knock.
Progress remains unread and visible; the next actionable message carries it in
send order. `task`, `question`, `answer`, `review`, `result` and `artifact` still
knock. The native orchestrator's silence budget starts with actionable mail;
retained progress consumes none of it. Participant stall reporting is unchanged.

Source: `src/supervisor.ts`, `lib/warden.ts`, `lib/guard.ts`.

The task warden is a logical task loop in the shared workspace service that
watches every mailbox and knocks on unread mail. Its decisions live in the
package state machine; the task loop, `fs.watch`, and auto-start live in
`lib/warden.js`.

**Two lifetime ceilings, measured at the top of `src/supervisor.ts`.**
`WARDEN_TOTAL_SEC` (6 h) is the working ceiling: it ends the task loop
for an idle task — no live participants and no unread mail — and names
`sat out the overall ceiling 6 h` in the journal. While participants are alive
or mail is unread, that ceiling does not fire. `WARDEN_ABSOLUTE_SEC` (72 h) is
unconditional: it ends the task loop even with live work and names
`hit the absolute limit 72 h` — a different line from the quiet idle exit
(`no live participants remain`) and from the working ceiling.

**Departure is visible.** Before clearing its mark the warden writes
`waits/warden.exit.json` with the exit reason when it can. The loop guard
reads it on the orchestrator's next turn end, clears the file, and names the
prior reason. When no warden holds the seat it prints `NO WARDEN` with the
`promptobus warden --task <id>` raise route; when a successor is already
watching it prints the prior exit and any unread count without that mark or
raise route — the gap mattered, not another lift. Without a note (crash,
SIGKILL) the loop guard and workspace root guard still name the raise route
when mail is unread and nobody is watching. Each `claimWarden` bumps a
persisted generation in `waits/warden.gen.json` so a second death with the
same unread count is not deduplicated against the first; draining the inbox
clears the no-note hint marks.
The workspace root guard has a third form beside dead owner and unread mail:
**live owner, dead warden, unread** — it uses `contactSocketPath` so a
`#<turn>` suffix on the wake socket does not hide a live owner.

**Who gets that advice: every session standing in the workspace root that is
not already on the bus, whether or not it owns the task.** `deadWardenItems` in
`lib/guard.js` asks for the root and for an identity and asks nothing about
ownership, and that is the decision rather than an oversight. The one door above
it is `sessionOnBus`, and it holds back four: a declared participant, a session
with a task binding, the owner of any active task, and a session written on a
participant record of any address but `orchestrator` — that last one is a worker
or reviewer whose `PROMPTOBUS_ROLE` is absent from the environment while its id
stands in the journal, and it is on the bus by the record rather than by the
variable. The owner is not left without the advice: it gets the same line from
the loop guard at its own end of turn (`wardenExitNotice`), which is the branch
that also returns its turn. The state
the advice exists for is an owner who is alive but making no moves because it
waits for a delivery nobody is left to make: its own hook never fires while it
waits, so a session with no connection to the task is the only one in that root
able to notice at all. One run was lost exactly that way on 2026-09-13 — four
hours fourteen minutes of silence with the owner alive.

**The line that makes it affordable: the advice reaches everyone, the turn
comes back only to the owner.** A foreign session gets `NO WARDEN` as a line in
its output and its turn ends normally — `successorHint` answers code 0 and
never code 2. The turn is returned only where the guard has already proven that
this session is the address it is guarding, which is the owner's own end of
turn. The two costs are not comparable: one is a line of text, the other takes
a person's move away in their own work because somebody else's mailbox is
unread.

**An unavailable owner contact is an observation, not takeover authority.** A foreign
session in the workspace root receives only an informational hint requiring explicit user
direction before taking over a mailbox. An endpoint explicitly stamped for a previous owner
is ignored without probing it; it says nothing about the current owner. Unstamped legacy
contacts retain their probe behavior, and authorized manual recovery remains available.

**A session with no identity is not the owner either.** On the `orchestrator` address, both the
Stop path and the SessionStart transcript mark take the proved-foreign route — nothing
registered or marked, the turn not returned — same as `join()` (03-cli § The owner gate).

### Upgrading a former store

The current package reads and writes protocol v1 only. The former maildir
reader, converter and host layout member are no longer public APIs. Before
opening a former store, use the pinned `promptobus` GitHub release `v0.28.0`
in an isolated temporary installation. That release exports `preflight` and
`migrate`; its standalone CLI does not infer a consumer's former directory.
The embedding product supplies the absolute workspace root, its former
`{ rel, done }` layout and the harness for records written before that field
existed. Close active former tasks with that product's former CLI first.

Install the old dependency in a separate temporary directory, put the upgrade
script there so its import resolves to that installation, and pass the layout
and harness explicitly:

```js
import { preflight, migrate } from 'promptobus';
const [root, rel, done, harness] = process.argv.slice(2);
const layout = { rel, done };
const plan = preflight(root, layout);
if (plan.refusal) throw new Error(plan.refusal);
console.error(migrate(root, { layout, harness }));
```

The old converter assembles a neighboring temporary store and switches it
atomically. It removes the former directory after the switch; this is a
one-way upgrade. Keep a separate backup before running it. Repeat the same
pinned converter after interruption: it rebuilds before the switch or finishes
cleanup afterward. Two stores without its transient authorization are refused,
not merged. A completed `migrated.json` record is never cleanup authorization.
Update stale declared home paths to the current store after successful upgrade.

`openEngine` refuses recognizable former-writer task headers before recovery or
creation, including an explicitly named arbitrary home. Recognition requires an
unversioned task with its matching id, an active/done status and nonempty
address-based participants without v1 participant ids. It is not forensic
detection of every damaged directory. Unreadable, malformed or unrecognized
current records retain task-local validation; an explicit `schemaVersion`
retains its existing validator verdict.

A `migrating.json` inside the chosen home also refuses opening. Reserved
`.promptobus.migrating` and `.promptobus.migrating.lock` paths block the
canonical `.promptobus` home and cannot themselves be opened as stores.
`inspectStoreMigrationState(home)` (exported from `promptobus` and
`promptobus/integration`) performs this exact read-only check before opening
any journal, resolving both the lexical path and its physical `realpath` target
and probing markers with `lstat` so symlinked homes, symlinked parents and
dangling marker symlinks are caught without creating or mutating any files. It
returns `{ status: 'ok', home }` or
`{ status: 'unfinished-migration', home, marker, reason }` where `reason` is
`'migrating-dir'`, `'migrating-lock'` or `'migrating-marker'`; `openEngine`
calls the same helper. Arbitrary sibling directories are not interpreted as
conversion evidence. The current runtime removes none of these paths. A
completed `migrated.json` or preserved `migration-broken/` alone does not block
a current store. Consumer-specific former paths and stale configuration belong
to that consumer's upgrade diagnostic, not a new host layout member.

### The lock: what it guards and what it cannot

Source: `src/fs/lock.ts`.

Directory lock: task-journal read-modify-write sits under it.

The lock is a directory, not a file: `mkdir` is atomic on every FS and does
not need a descriptor cleaned up; a second process gets `EEXIST` instead of
a quiet overwrite. Reclamation requires a structured owner record with a dead
process ID. A bare PID or a missing owner leaves the lock in place. Reclamation takes an exclusive `.reclaim/` claim inside that
lock generation and rechecks its owner before removal. Release checks the
original owner nonce, so an old holder cannot remove a replacement generation.

If a reclaimer dies while holding `.reclaim/`, automatic recovery refuses.
Inspect the lock's `owner` and `.reclaim/owner` and verify that both recorded
processes have exited before removing only the claim named by the refusal.
Never remove a live or replacement claim. Retry then recovers the ordinary
dead-owner lock.

The caller supplies refusal wording as callbacks: adapters use a `GateError`
with a path for a person, while protocol v1 uses a typed code.

### Atomic writes

Source: `src/fs/atomic.ts`.

Atomic file and JSON writes are raw primitives shared by protocol v1 and the
bundled `lib/` runtime through `dist/fs/atomic.js`. `writeFileAtomic`
keeps the optional `preserveMode` behavior in this one implementation; callers that
need a private new file may pass an explicit mode. External consumers should use the
protocol and store APIs rather than these disk-level helpers.

### Reading about a process

Source: `src/fs/proc.ts`.

Process liveness and a synchronous pause. `pidAlive` is exported from the package
entry point so the bundled `lib/` registries use the same implementation; raw process
helpers remain lower-level than the protocol and store APIs.

### `join` — entering a task: hand over the contact point and lift a listener

Source: `src/mcp/server.ts`, `join`.

Entering a task: hand over the contact point and lift a listener. Per
connection this is done ONCE per task — `joined` is that mark. A repeat
is not an error, but it is not work either: `onJoin` writes to the store
and lifts a process, and a session enters a task once per connection. The
key is the task id, not the address: an explicit `task` tool argument may
name another. Resolving a task for a tool does not by itself authorize a contact-point handoff there.

**The mark is set AFTER a successful enter and only for whoever handed
over a contact point.** `join` reads the task journal before calling the
adapter (`resolveTaskId` only checks that the task exists), and on an
unreadable journal it refuses. Marking enter
early, the server would remember as entered a session that did not enter
— and the next `tools/call` would skip enter, so the contact point would
never be handed over in the life of the session (review remark). The
ownership gate is the other half of the same: a foreign session does not
get a socket written (`joinBus`), but it may become the owner on the same
connection — `mailbox {claim: true}` — and the mark would keep
`wake/<address>.json` on the previous owner's socket until the end of the turn.

**A handoff needs a listed address and a proven session.** For an ordinary
participant, `other-address` says only that the orchestrator gate did not
judge that address. The session must hold the declared participant record in
the target task. For `orchestrator`, the owner gate still allows the owner or
a session that names itself on a task with no recorded owner. Refusing the
handoff does not request a listener and does not change the tool's own rules
for resolving a task, reading a mailbox or sending a message.

**A handover the binding gate refused is not an entry either.** `onJoin`
passes the proven session to the driver. Claude Code checks the socket's
declared session; Codex and OpenCode match the session and scope of their
contact record before writing, without trimming the recorded session ID.
The driver returns the written point, `null`
when there was nothing to hand over, or `false` when it refused. An authorized
join without a contact point still requests a listener. Cursor only updates
its contact point at turn end, not at join. `join` marks the task entered on
anything but `false` when it authorized the handoff, so
the next tool call asks again — once the record names this session, by the
post-launch persist or a rebind, or once the write goes through, that call hands
the point over instead of leaving it to the Stop guard at turn end.

**An address alias hands over its primary's contact point.** A teamlead that
enters the root task as `teamlead:<slug>` writes the contact point of its child
task's `orchestrator`, not a `wake/<address>.json` of its own in the root: `registerWake` in each
driver checks the binding of the record the handover names, then writes where
`wakeAddressOf` (`lib/store.js`) names, and the child warden, which knocks for
both slots of that mailbox, reads that point. An address alias is judged at its
primary address, by `join` and by the Stop guard alike: a session that does not
own the child's `orchestrator`, or names none, hands over nothing and marks no
turn. The root warden reads no point for the alias and never knocks it
(04-protocol § Addresses).
