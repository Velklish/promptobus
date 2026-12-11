# Drivers

`SpawnContext.skillsRoot` selects the native skills layout independently of `root`, which still identifies the bus workspace. Omit it to keep the workspace layout; pass `null` to deliver no layout. Cursor, Codex and OpenCode use this selection for skill files. Claude receives the selected plugin directory. Only its adapter reads `.claude/settings.json` from the selected layout and copies only `skillOverrides`. An explicit context selection disables this read. Worker, reviewer and approver assembly passes the target repository to the Host content callbacks. Root roles retain workspace defaults.

One page per harness contract. A driver owns the vocabulary of its binary — options, command
words, how a lift plan becomes a launch — and nothing above it: which servers a participant
gets is the workspace's call, and how a task is journalled is the engine's.

The CLI registry contains Claude Code (`claude`), Cursor (`cursor`), Codex
(`codex`), and OpenCode (`opencode`). This is a source inventory. It does not
establish live account availability, automatic role eligibility in the
[routing catalog](../guides/model-routing.md#the-catalog-file), or hook parity.

Facts here were measured on the binaries named beside them. Where a harness publishes no
documentation for what the mechanism uses, that is said rather than implied.

## Driver lookup

The offline matrix in `test/model-routing-catalog.test.mjs` fixes a model ID and
effort for each driver independently of registry order. It checks account keys,
missing binaries and hidden inventory entries. A named model may earn a
`role-not-rated-named` warning when automatic selection would refuse that role.
An exhausted account still blocks the request.

`driverFor(registry, harness)` from `promptobus/driver` reads `registry.drivers`
and preserves that map's element type. A full driver registry returns `Driver`,
including its phrases and operations. Looking up `DRIVER_DECLARATIONS_V2` from
`promptobus/integration` returns only `id`, `capabilities` and `options`; it does
not promise phrases or operations. Missing and unknown harness names still refuse.

### Native launch requirements

| Requested role | Required operations in addition to launch | Bundled drivers that declare the role |
| --- | --- | --- |
| Worker | Worker lift | Claude Code, Codex, Cursor, OpenCode |
| Reviewer | Read-only restrictions and MCP tool denial | Claude Code, Codex, Cursor, OpenCode |
| Approver | MCP tool denial and a separate worktree | Claude Code, Codex, Cursor, OpenCode |
| Teamlead | Child task at the shared install root | Claude Code, Codex, OpenCode |
| Reporter | Read-only restrictions and MCP tool denial at the install root | Claude Code, Codex, OpenCode |
| Managed root | [Root operations](#managed-root-operations) with push activation | Claude Code, Codex, OpenCode |

These are native driver declarations. The [BB provider matrix](#bb-provider-selection)
is separate. The Host, model and account can narrow the choices. A declaration
does not establish live coverage. The planner checks `prepare` and `spawn` for
participant roles. Where MCP denial is required, the driver must supply both
the flag and the `mcpDenyTools` method. A missing method excludes that candidate
even when the Host enables only one harness.

### Reservation observation and retirement

The following reservation methods are optional. Existing drivers can omit both. Their absence
uses the generic registry and session inspection path, which retains capacity
when a record, process or registry cannot be read completely.

`reservationState(request: ReservationLookup): ReservationState` observes one
session without writes or process changes. The request has `ref` and an absolute
`registryHome` selected by the Host. The result is `alive`, `dead` or `unknown`.
An exception, invalid return or incomplete observation means `unknown`, never an
empty registry. A live process, including an `EPERM` process observation, retains
the seat. Codex additionally observes its holder lock.

`retireUnstarted(request: UnstartedReservation): boolean` may remove only the
current owned record of a proven unstarted launch. Its request extends the
lookup with `home`, `task`, `address`, `launchId` and `owner: { pid, birth }`.
The driver freshly verifies that exact scope, generation and recorded launcher
birth, a dead owner, no native identifier or process, and no live or unknown
holder lock. Caller metadata alone is insufficient: the current record must
still match immediately before removal. A changed generation, missing proof,
exception, invalid result or `false` retains the record and seat. Retirement
does not stop an active process or create a native Stop receipt. Recovery also
retains a changed native generation before attempting Stop.

These structural types are exported by `promptobus/driver` and `promptobus`.
They carry no provider environment or private session record. Codex implements
both methods. Claude sets `reservationSource` to `session-list` so inspection
reads a fresh list. OpenCode uses `reservationRecordState` to report an absent
record as dead and a refused review as unresolved. Only the matching driver
can prepare that review's recovery under the task lock.

Recovery verifies the launcher and reservation before Stop and checks the
reservation and observed generation again before releasing capacity. A
deferred or unconfirmed attempt, a changed identity or an unreadable observation
leaves the reservation in place.

### Managed HTTP and native admission

On the first tool call, a pull driver can join the bus without `registerWake`.
If the driver supplies the hook, the server calls it. Returning `false` leaves
the join pending for the next call. A thrown error fails the current call.
The guard and warden apply the same rule to wake registration. Push drivers
must provide the hook. A failed handoff for one task leaves the others eligible.
Managed admission still checks the participant binding before handoff.

Drivers that connect over the shared managed HTTP MCP transport declare
`capabilities.managedHttp = true` and `options.managedBindingMode` (`'api'` or
`'hook'`). Related `DriverOptions` metadata declares `nativeBindingField`
(`'sessionId'` or `'threadId'`), `managedSessionRecordVar`,
`managedHeadersHelper`, `managedTelemetryFields`, `standaloneRoot`, and
`managedStartHook`.

Drivers with `capabilities.managedHttp = true` must provide `replaceMcpServers` on
`ManagedHttpCapableDriver` plus `verifyManagedNativeAdmission(context)` and
`isFreshManagedNativeAdmission(context)` to verify and publish owned native
admission state.

Optional `Driver` hooks customize transport, locking, and additional call checks:

- `managedHttpServer({ url, tokenVariable, credentialFile, serviceHome, host })` renders
  the harness-specific HTTP MCP server entry.
- `verifyManagedToolCall(nativeId, params)` checks bound native identity on
  incoming `tools/call` metadata and returns a refusal string or `null`.
- `stageManagedLaunchProvenance(context)` stages store provenance before launch;
  `verifyManagedAdmissionUnderLock(context)` and `proveManagedHookStart(context)`
  provide driver-specific lock verification and hook-start proof.

### Preparing and activating a managed client

The bundled drivers describe project hook paths, guard events, validation and
serialization in `installHooks`. The installer retains ownership checks and the
write plan. Cursor also supplies the assignment path and Git exclude rule through
`checkoutAssignment`. OpenCode has no project hook installation target.

Registration issues a pending grant. Discovery works, but `tools/call` returns
HTTP 403 until the owner realizes the native identity. The strict Host makes
its final decision on the prepared checkout. A refusal revokes this attempt's
grants. A cleanup error identifies the unresolved clients.

| Driver | Proof source | Launch record | Bound grant |
| --- | --- | --- | --- |
| Claude Code | `SessionStart` | `sessionId` | `sessionId` |
| Cursor | `sessionStart` | `chatId` | `sessionId` |
| Codex | Native API | `threadId` | `threadId` |
| OpenCode | Native API | `sessionId` | `sessionId` |

For a hook-based launch, declare `managedStartHook` and implement both
`proveManagedHookStart` and `bindManagedStart` in the runtime driver.
A transcript alone cannot publish an identity. A driver missing the binding
operation must implement it before starting a new hook session. Existing
records keep their format. A participant without `nativeLaunchId` still
needs the matching task, address, session reference, record and launch proof.
A conflicting generation or an ID in another driver's field fails admission.

The service checks the owner's harness environment before activation and
rechecks the actor Host before dispatch, including on cached connections.
After a refusal, restore the matching environment or launch a new participant.

### Native reporter selection

For a native reporter, explicit `--harness` accepts `claude`, `codex` or `opencode`.
Cursor cannot isolate the install-root project layer. A rated `--model` needs
a catalog entry on the selected harness. OpenCode reporter isolation was verified on
2.3.2 with a local HTTP provider. See [Questions to a reporter](reporter-channel.md). Automatic selection uses reviewer routing
over declared harnesses except Cursor. The shipped catalog admits Claude and Codex
reporters. An OpenCode tuple rated only for workers stays ineligible at any reviewer
floor, even when an overlay raises its quality.

## BB provider selection

The optional BB facade selects an explicit SDK provider and model. It records
`runtime: bb`, underlying `harness: codex`, `harness: cursor` or
`harness: opencode`, SDK provider/model, native model,
reasoning, selection source and observation scope/time in participant metadata.
It does not introduce a native `bb` harness or share a quota bucket across providers.

| BB provider                 | Admitted roles                                     | Model/effort source                                                                | Account windows                                                   |
| --------------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `codex`                     | orchestrator, worker, approver, teamlead, reporter | Actual scoped SDK catalog; explicit supported effort or its catalog default        | Selected provider's SDK usage on its host; unknown if unavailable |
| `promptobus-codex-reviewer` | reviewer                                           | Actual SDK catalog through the constrained Codex bridge                            | Unknown: this provider exposes no usage API                       |
| `acp-cursor`                | worker, approver                                   | Actual scoped SDK catalog; supported reasoning level separate from the BB model id | Selected provider's SDK usage on its host; unknown if unavailable |
| `acp-opencode`              | worker                                             | Actual scoped SDK catalog; explicit supported effort or its catalog default        | Selected provider's SDK usage on its host; unknown if unavailable |

In stock BB, reporter status is the bound task’s recorded status, not live session state.
Questions are answered in the BB conversation using task, mailbox and artifact reads.
Teamleads have a single task and no child orchestrator identity. Teamleads and approvers
route participant messages through that task’s orchestrator.

Ordinary roles default to Codex. Workers can explicitly select Cursor or OpenCode;
approvers can explicitly select Cursor. Every selected provider must support
`accept-edits`. Other role/provider pairs refuse. The selected provider survives
binding, environment preparation, spawn, authenticated tools and recovery.
These paths have SDK fixture coverage and the bounded current-profile live
measurements linked below; the two are separate evidence.
The `acp-opencode` catalog may list an `opencode-go/` model with backend
`routeProviderId: opencode-go`. Both its SDK id and native model name must use
that prefix; the BB execution provider stays `acp-opencode`. Unlisted models,
other foreign routes and unsupported roles still refuse before reservation.
The backend namespace does not establish billing entitlement or a live model turn.

The historical full six-role workflow used BB 0.45.0, SDK 0.6.15 and Codex CLI
0.162.0-alpha.2 on the 2026-10-08 local macOS 27.0 / Node 25.2.1 source profile
with `gpt-6.1-sol`, `low` and the shipped pipeline. Codex CLI
0.162.0-alpha.17.2 has a historical isolated native permission proof with
`gpt-6.1-sol`, `high`; it does not establish `xhigh` or the full BB workflow on
that build. [Compatibility proof](02-host.md#bb-reviewer-compatibility-proof).
The 2026-11-04 BB 0.48.1 / SDK 0.6.104 profile additionally measured Codex
owner/worker/reviewer/approver, the selected Cursor worker/approver and OpenCode
worker. The versioned Git collection has a managed installation check. OpenCode
report recovery and Cursor's direct-user approval requirement retain their
documented limits. Other profiles remain unverified.
[Support and limits](../../integrations/bb/README.md#approver-admission-and-workflow-support).
Provider/model inventory is re-read before
launch; a model-load error, unsupported model/effort, unavailable host/environment
or known invalid installation/authentication refuses before canonical reservation.
Unknown health is retained when the selected model inventory is available.
New managed worktrees use host-scoped catalog/health until their actual environment
exists. SDK usage is host/provider-account scoped, never estimated per task.

`bb promptobus task create` and `participant add` accept `--provider`,
`--model` and `--reasoning-level`; an explicit provider must match the role.
The read-only `routing inspect` command reports the same decision without launch.
Bindings hold the launch observation; `participant get` also reads the SDK's
current execution options, which can be null or change after launch.

The BB facade rejects native `--harness`, `--strategy` and `--effort` flags.
Native constraints stay in the native CLI, with its existing catalog, overlays,
defaults and account caches. There is no automatic provider fallback, quota
threshold policy, permission elevation or import of a native strategy into BB.
The SDK catalog default is an explicit BB choice, not the native effort default.
If that advertised value is the literal `default` and no level was requested,
the execution snapshot omits `reasoningLevel` and the SDK receives no override.
Explicit levels still require enum and model support; they cannot request `default`.
See [ADR-033](../adr/adr-033-bb-provider-routing.md).

The current project hook is a loop guard: Claude Code and Codex install Stop and SessionStart,
while Cursor installs stop only (`src/hooks.ts`, `lib/install.js`). A former PostToolUse feed
hook and its runner are recognised for removal during install or uninstall.
Teamleads and reporters work at the install root: [`planTeamlead`](../../lib/spawn.ts)
and [`planReport`](../../lib/report.ts) both pass the canonical `host.workspaceRoot()` as the launch `cwd`.
Workers and approvers use worktrees, and diff reviewers use separate directories. The
participant launch supplies its own identity to the guard.

## Participant binding before launch

### Managed Claude Code root

The driver passes `--strict-mcp-config` and creates a private directory for each attempt under the task’s workers directory. It leaves project and user settings in place. The managed hook floor is Claude Code 2.1.295. The root needs a full session ID and a matching registration from `claude agents --json`. The hook must independently identify the live process, executable, account store, launch and transcript. A requested `--session-id` alone proves nothing.

For `lead --resume`, the retained owner must still claim the same session and store. The previous native process must be dead. The driver requires a message in that conversation and hashes the retained JSONL bytes before launch. It passes `--resume <id>` and requires a resume event with the same transcript prefix. A new startup, unrelated launcher or stale hook cannot replace the owner. Records without launch evidence need inspection. An unbound attempt blocks a fresh launch for that task.

The Claude Code process fixture exercises the driver with a stand-in executable and simulated hook ancestry. A live run must still verify background resume, delivery and recall of a message absent from the resume prompt.

### Participant sessions

Every lift writes a participant binding before starting the harness. Claude Code 2.1.280
advertises `--session-id <uuid>` in `claude --help` as “Use a specific session ID for the
conversation”; the driver generates that UUID, records it, and passes it with `--bg`.
Codex and Cursor write their session-record pointer on the participant record before the
holder or persist session starts. Their MCP children use that pointer even while `threadId`
or `chatId` is null. The pointer must name a readable driver record for the same home,
task and address; the recorded pointer stays alongside the harness id after lift. See
[04-protocol § Addresses](04-protocol.md#addresses) and [ADR-019](../adr/adr-019-session-address-per-task-lands.md).

When Stop infers a driver from a session record, the name alone grants no authority.
The record must match the participant ref and address, the selected task and canonical
home, and the recorded session or launch ID. If both IDs are known, both must match.
Before a session ID exists, the participant and record must share a launch ID.
The CLI checks this scope before recovery or inspection and again before Stop.
A direct caller relying on this proof must supply a Stop selection.

## Approver: lift after a reviewer result

The task orchestrator lifts `approver:<slug>` with `promptobus review <path> --task <id> --approver`
once a `type=result` from the matching `reviewer:<slug>` is on record in the task journal.
The command does not judge that result. Consumer acceptance procedure stays in the consumer's
card; this package supplies the address, liftoff, driver role, routed tuple and working
directory.

The approver session cwd is a separate worktree created from the clone's local default branch.
The launch layer and acceptance writes land there. The clone root is attached for one final
fast-forward of the accepted commit. The role needs repository writes and shell commands for
gates, squash and archive, so its package deny list is empty. A host may add its exact external MCP write tools through
`participantDenyTools('approver')`; the completeness gate runs before any harness branch on
the harness that can lift an approver. The bus is never denied. That classification is
independent of the reviewer, whose deny lists and read-only sandbox remain unchanged.
Cursor writes an explicit `.cursor/cli.json` even when the approver's package deny list is
empty, so it does not inherit permission rules from a parent directory. Cursor encodes each classified external write
as `Mcp(server:tool)`. An unrepresentable name or an incomplete classification
refuses the lift.
[ADR-024](../adr/adr-024-approver-acceptance-in-own-worktree.md) records the floor of 7,
the worker↔approver routing exception, the `--approver` flag and the reviewer-result
precondition, and the worktree and publication rule. A repeat lift reuses an
alive or unknown session the way a reviewer reuses one. Other harnesses can restart
a pending unlaunched record or a dead session. Codex requires retained terminal
proof for a previous launch; a pending flag alone does not authorize replacement.

A stopped approver still keeps its harness. A different explicit harness is
refused before the native driver starts, independently of model availability.
The reviewer rebind exception does not apply; see [Approver harness recovery](03-cli.md#approver-harness-recovery).

A fresh Codex approver reserves its native launch identity before worktree creation
and preparation. It records the worktree base before dependency or generator setup,
so a refused preparation retains that base for retry. The driver receives the exact identity and binds the actual
thread and session-record pointer to it. Preparation and startup callbacks preserve
that reservation and refuse a changed or stopped generation. A caught preparation
failure releases only the matching never-invoked reservation. A legacy record with
no launch proof, an orphan registry or an unresolved prior launch still refuses.
The CLI fixture in `test/codex-approver-admission.test.mjs` covers first launch,
active reuse, confirmed Stop and relift, and those refusal cases.

## Approver worktree, project layer and publication

Source: lib/approver.ts (planApprover, approverLift), lib/worktree.js
(createWorktree, inspectWorktree), and the three driver prepare functions.

A fresh lift creates a service worktree and branch from the clone's local default branch.
The worktree path and branch are recorded on the approver participant, with the clone root
in repoAbs and the reviewer subject in reviewSubject. The reviewer subject stays the
relift argument. Dependencies are installed from package-lock.json, then a declared
repository generator runs; both precede the launch files. The approver reads the
repository's AGENTS.md in its own checkout; if that document requires generated tracker
adapters outside the repository's generator declaration, the approver runs that step
before gates.

Managed Claude HTTP plans put an explicit private credential-file reference in
the per-launch `headersHelper` and owned `SessionStart` hook. Both validate the
staged generation independently of the reused daemon environment; config files
contain no bearer bytes. Other SessionStart hooks and the ordinary Stop guard
remain unchanged.

Claude Code continues to take its MCP and settings files from the task store. Its normal
background worktree isolation now permits writes in the approver worktree, so the driver
does not set worktree.bgIsolation to none. Cursor and Codex place their project layer
inside the approver worktree, the directory each harness selects as its workspace. Codex
writes its hooks document into the participant home instead of the worktree, because hook
discovery redirects a linked worktree to the main checkout. A pre-existing destination for
a launch file or skills copy is refused before any file is overwritten; a relift may
rewrite only the byte-identical layer recorded from the previous lift. The one exception is
an unedited tracked `.cursor/hooks.json`: Cursor's hooks file is merged over it, and the
check hashes the working copy as `git add` would, so a checkout conversion is not an edit
([hooks and trust](../guides/hooks-and-trust.md#a-projects-own-hook-records)).

The final acceptance commit is made in the approver worktree after gates, archive and
fold. The approver verifies that the clone root is on the default branch and advances it
with `promptobus lease --key <clone> -- git -C <clone> merge --ff-only <approver branch>`.
The canonical clone-root key serialises bus publication commands while gates and other
work remain parallel. The keyed command records its pid before exec, and a killed lease
wrapper leaves the lock held while that command lives. A lock with no recorded child pid
requires manual recovery after both processes are verified dead. When main has advanced,
Git refuses that publication; the approver
redoes the squash on current main, reruns gates, and retries. In the controlled diverged
branch test, refusal left the clone's index, tracked tree and untracked content intact.
Project-layer placement makes no clone-root writes. Once the branch is taken and the session is dead,
sweep or done removes the approver worktree and branch through the same content checks
used for a worker.

Codex's return to the approver role follows a live SessionStart event from a hooks file
naming the approver address and a byte-identical clone root after the lift. A
clone-root `.codex/hooks.json` holding a record its repository's `promptobus.json` does not trust, or a
malformed `.codex/config.toml`, refuses Codex approver and worker lifts before worktree creation; a malformed config there stopped a measured
lift before its isolated home could protect it. In a controlled `config/read` probe with
the approver worktree as cwd, an isolated participant home, and a valid clone-root config
setting `features.apps` and an extra MCP server, the effective config kept the home's
`features.apps` value and did not add the server. A malformed `.codex/config.toml` one
level above the clone's Git root was not loaded in the same probe. Cursor's approver
layer places its MCP entry, permission configuration and hooks in the approver worktree.
The launch refuses a pre-existing project file there before overwriting it, except an
unedited tracked `.cursor/hooks.json` that its hooks file is merged over.
If a Cursor approver's persist session is gone or stale, status supplies a
relift command for the recorded review subject with `--approver`; it keeps the
approver's harness and does not substitute another one.

A live Cursor approver lift used `gemini-3.8-flash-high` from the api pool in a
throwaway clone. Its worktree `.cursor/hooks.json` named `--role
approver:proof-repo --task pb2221-cursor-proof`; `hook-events.jsonl:1` recorded
`{"event":"stop","role":"approver:proof-repo"}`. The task journal's message
`20260927T001518474-0001-4bc69c` has `sender: "approver-proof-repo"` on line 5,
`type: "status"` on line 9, and a body on line 10 reporting that `promptobus_task`
returned and Cursor's `Write` tool answered `Write permission denied: `. The
transcript records both tool calls. This proof supplied `Write(**)` only for the
probe; the production approver's package deny list stays empty. The project
`.cursor/mcp.json` named the bus server, and `.cursor/cli.json` held that deny.

The same run stopped and closed the session, then compared the clone root: both
snapshots had a clean tracked tree at the same HEAD, and all three pre-existing
untracked `.cursor/` files kept their SHA-256 hashes. A relift after changing the
approver worktree's `.cursor/hooks.json` refused to overwrite it (exit 1), with
the foreign file's hash unchanged before and after. The corrected proof script
exited 0.

The Codex config check copies an existing clone-root file into a temporary private home
and asks the selected Codex binary for `features list`. Only a TOML parse error refuses;
other probe failures are warned and left to the normal lift. The copy is removed before
the worktree is created. A dry-run plans files without launching the binary, so it checks
foreign hooks but does not parse the clone-root config.

## A stop returns after the record is gone, not after the command returns

For an existing session, use its recorded driver or its verified historical
binding. A missing driver or unknown observation cannot authorize cleanup.
The optional `stopBound(ref, selection)` receives the selected home, task,
address, launch and session identifiers and a callback to recheck authority.
It also handles outstanding work after an inactive observation. Drivers
without that operation keep `stop(ref)`. A deferred `stopSelf` leaves
confirmation pending.

The recorded driver reads a review Stop receipt through `reviewStop`. Review
planning and the supervisor both prefer a live observation. Otherwise the
receipt needs nonblank launch and session IDs matching the recorded reviewer.
For a refusal before admission, the launch must be revoked and the participant
must have no remaining session binding. A confirmed Stop suppresses delivery
and leaves mail unread. Native close checks the participant
binding and receipt digest, while the registered driver checks its own
registry, receipt format and holder processes. Abandonment requires a fresh
dead observation and cannot supply a missing receipt.

Both session drivers wait past their own stop command, and the numbers behind that come
from a live run rather than from caution. Measured 2026-09-03 on `claude` 2.1.251, three
runs in a row: `claude stop <id>` returned in 677, 801 and 898 ms, while the record left
`claude agents --json` after 1070, 1145 and 1218 ms from the start of the call — so the
command returns 270–390 ms before the session is gone from the registry. The ceiling
of 10 s is an eightfold margin on the worst of those; it is not the cost of a normal stop
but the point past which the wait ends and says so out loud. The poll step is shorter than
one probe, since each probe is a `claude agents --json` run measured at 0.34–0.41 s, and a
shorter step would add processes without adding information; at the ceiling that is about
twenty probes, and only on a hung stop. The list is taken fresh on every probe, because a
parsed reply is remembered until the cache reset and the loop would otherwise read one
snapshot until the ceiling.

Why the wait exists at all: directory cleanup follows the stop, asks for session state, and
on a still-live record lawfully keeps the worktree with "will be removed on the next
promptobus done". The live run of 2026-09-03 00:14 went red on exactly that — four verdicts
on steps 13–14 beside a green stop. The outcome is a tristate, not a boolean: `gone` —
no record; `timeout` — the ceiling ran out with the record still there; `unreadable` — the
registry could not be read. Saying "session closed" on an unreadable registry would assert
the unchecked, which is what the "unknown is not death" rule exists to prevent. The caller
maps `timeout` and `unreadable` onto one unconfirmed outcome, but their reasons differ and
they tell a person different things.

The Cursor side waits for the same reason: the harness command takes the pane down long
before the processes the turn started are gone, so the operation returns only once the
harness no longer has the session. That timing, and the reap it earned, are measured in
[03-cli § Status, done, sweep, dismiss, history](03-cli.md#status-done-sweep-dismiss-history).

**The Remote Control entry on claude.ai and the desktop app.** A session lifted by Claude Code
with `--bg` registers a Remote Control session under the user's account by default (`bridgeSessionId`
in `~/.claude/jobs/<id>/state.json`), measured 2026-09-24 on `claude` 2.1.280 and 2026-09-25. Process
teardown at exit is what removes it (read from the binary's strings, not documented behavior); on a killed or
abruptly stopped process that teardown may never complete, leaving an entry listed as "Remote Control ·
offline" indefinitely (the cause of the residual entry remains a hypothesis). A participant is driven over
the bus and never needs Remote Control, so its participant settings file carries `"disableRemoteControl": true`
([03-cli § Spawn](03-cli.md#spawn)) and never registers one. Entries left behind by sessions lifted without
this key — earlier lifts and the orchestrator's own session — are not archived by the bus; they are archived
by hand from the session menu on claude.ai or in the desktop app.

## The harness binary after a lift: the lift's door, not PATH

Source: `lib/harness-home.ts` (`bindHarnessBins`, `harnessBin`), `lib/liftoff.ts` (`runClaude`,
`readBgSessions`).

A lift finds its binary through the host: `host.resolveToolBin(driver.options.tool)`, which a
workspace host answers by searching `PATH` and then the tool's install directories. Everything the
Claude driver runs AFTER the lift — the state query `claude agents --json` behind `inspect`, and
`claude stop` — used to call the bare name through the `PATH` of whatever process asked. From a
lifted participant that is the wrong `PATH`: a background Claude session inherits the environment of
the daemon that pre-created it, not the one `spawn` passed (measured on `claude` 2.1.251, 2026-09-03,
the note beside `sessionEnv` in `lib/spawn.js`), and that daemon's `PATH` need not hold the install
directory. Measured 2026-09-24 in a lifted worker session on `claude` 2.1.280: `command -v claude` →
exit 1, while the binary was `~/.local/bin/claude`. An approver running `sweep` there got "session is
unknown", and `stop` said "no live session — nothing to stop" with exit 0.

**So the calls after a lift take the lift's door.** `runClaude` asks `harnessBin('claude')`, which
asks the host bound for the process — `hostOf` and `runPromptobus` bind it next to the registry home,
and the first binding wins for the reason [02-host](02-host.md#the-harness-session-registry-and-the-refusal-when-nobody-says)
gives. Giving the lifted session a `PATH` instead is not in the lift's power for this harness, for the
reason above. No host bound means the bare name and `PATH`, as before; the standalone host hands the
bare name back by design, so under it nothing changes.

**A found binary keeps its identity for existing sessions.** A host can return a concrete refusal
(`ok: false` beside a `bin`); state queries and stop still use that `bin`. Native harness labels
are telemetry, not numeric admission. The driver retains executable identity pinning and actual
command, permission, authentication and holder failures.

**Two failures, told apart.** Neither is a fact about the session:

- **The binary was not found, or does not start** — the host names none, the one it names does not
  exist (`ENOENT`), or the system refuses to start it (`EACCES`, `ENOEXEC`). `inspect` refuses with a
  `GateError` whose words name it: the host's own reason, `looked for claude on this process's PATH`,
  or `the harness binary does not start: <path> (<code>)`. The snapshot degrades that refusal to
  `unknown` for THIS participant with the reason attached, as it does for a registry home nobody
  named, so the other participants keep their state and `status` prints the reason on the line.
- **The registry could not be read** — the binary ran and `claude agents --json` failed or did not
  parse. `inspect` answers `null`, and the whole snapshot is `null`, as before.

`stop` on either is `ok: false` — an unread registry says nothing about whether the session still
runs, so it is not "nothing to stop". `sweep` and `stop` name which of the two happened
([03-cli § Status, done, sweep, dismiss, history](03-cli.md#status-done-sweep-dismiss-history)).
One side effect in the warden: with the binary missing, a Claude participant's stall mark is not
carried through that round, because its state is unknown rather than the whole snapshot being absent
— the behaviour a Cursor or Codex participant already has when its registry home is not named.

The other drivers: Codex's `inspect` and `stop` read its registry files. Stop asks the holder
for shutdown and checks terminal proof; it does not invoke the Codex binary.
Cursor's `stop` re-resolves the recorded agent path through `PATH` and its install
directories (`liveBin`), and its `tmux` calls search the same places and run tmux by absolute
path ([Cursor: tmux by absolute path](#cursor-tmux-by-absolute-path)).

## Cursor: reviewer deny layer

Source: `lib/driver-cursor.ts` (`REVIEWER_DENY`, `cliConfig`, `mcpDenyTools`, `approveOwnServer`)
and `lib/review.js` (`reviewerDenyTools`).

A Cursor reviewer gets `Write(**)` and `Shell(**)` in its sandbox's
`.cursor/cli.json`, and the driver declares `mcpDenyTools`. `reviewerDenyTools`
adds one `Mcp(server:tool)` entry for each host-classified external write.
The driver enables `promptobus` pointwise. It also enables a host server only
when that server is a key of the MCP fragment this lift wrote and a deny token
names it. A server present only in the home MCP file is not an enable name.
A classified server whose name is also in the home file refuses the lift
before native launch. That project entry stays in the written fragment, the
home file is not changed, and the server is not enabled. A delivered server
that the completed classification does not name is omitted from the private
reviewer `.cursor/mcp.json` and is not enabled. An incomplete classification still
refuses the review before launch. The driver does not pass `--approve-mcps`.

`Mcp(server:tool)` was measured on `cursor-agent` 2026.11.05-86047df and
`cursor-agent` 2026.11.22-e9042b2: the
harness blocked the named tool before the server process saw the call, and the
proposed write left no file. A lift that would pointwise-enable a classified
host server refuses every other reported binary version. On `cursor-agent`
2026.09.26-dd393fe, pointwise enable of a fixture made fixture and bus calls
return `Not connected`, and no connected tool was blocked. The prompt remains
a second layer for every external MCP write.
A classified lift locates the native MCP config from the participant environment:
`CURSOR_CONFIG_DIR`, otherwise `$XDG_CONFIG_HOME/cursor`, otherwise `$HOME/.cursor`.
A missing file is an empty native set. A malformed or unreadable file refuses the
lift and is not rewritten. A Cursor re-review compares the fresh external servers
and `Mcp(server:tool)` pairs with the private `.cursor/mcp.json` and `.cursor/cli.json` already
written for that reviewer. If those files are missing, unreadable, or differ, the
review stops before the diff is sent: stop the reviewer and start a new lift.
Missing files are not treated as an old bus-only launch.
[03-cli § Review](03-cli.md#review) states the same boundary.

The 2026-11-25 managed reviewer run on macOS arm64 used the official
`cursor-agent` build `2026.11.22-e9042b2` and one explicitly enabled fixture
server. The permitted `read_probe` reached the fixture and returned
`pb875-read-ok`. Cursor reported `Error: Permission denied` for `write_probe`,
with zero write-handler calls and no sink file. The orchestrator received a
`type=result` message with the exact marker and both observations. The driver
confirmed Stop, the temporary service exited, and no new native session remained.
This establishes that managed fixture's round trip on that build, not ordinary
installed-profile qualification.

A Cursor reviewer also sees MCP servers named in the person's own
`~/.cursor/mcp.json`: Cursor merges the project and home MCP files, the nearer entry
winning a shared name (`lib/driver-cursor.ts`). Measured on 2026-09-27 with a live `cursor-agent`
2026.09.26-dd393fe reviewer on a disposable stand: the generated MCP plan named only
the fixture server and the bus, yet each fixture-tool refusal listed four more
servers, and a read-only comparison of keys with `~/.cursor/mcp.json` found those
same four names. The driver still writes MCP and CLI configuration only under the sandbox's
`.cursor/` and does not edit the personal file. `Mcp(server:tool)` names only a
tool of a server in the fragment this lift wrote. A personal server that does
not share that name is neither enabled nor denied here. The lift
reports a personal entry only when it shares a name with a delivered server
(`shadowedUserServers`); differently named personal servers go unreported.
Whether those personal servers were connected was not measured on
`cursor-agent` 2026.11.05-86047df or `cursor-agent` 2026.11.22-e9042b2.

## Cursor: the persist session

Source: `lib/cursor-persist.ts`.

Persist-session machinery of Cursor — the inside of the Cursor driver
([driver-cursor.ts](../../lib/driver-cursor.ts)), one floor below it, as [liftoff.ts](../../lib/liftoff.ts)
is for Claude. Nobody outside imports this file: the adapter-boundary gate
([promptobus-adapter.test.mjs](../../test/promptobus-adapter.test.mjs)) holds it too.

**What `agent persist` is.** A wrapper over tmux: the subcommand
lifts an ordinary interactive TUI in a pane of the `cursor-agent` tmux server
(`TMUX_TMPDIR=/tmp tmux -u -L cursor-agent -f /dev/null`), stamps the session with its
options (`@cursor_managed`, `@cursor_workspace_hash`, `@cursor_session_version`,
`@cursor_chat_id`), and outlives the parent. It has no socket of its own and no
session server of its own — everything the mechanism needs from a “session server”
is given by tmux: list, input, output, stop.

The Cursor live scenario checks `agent persist list` separately from tmux and the
mechanism registry. After `done`, only a successful list that contains neither the
task ID nor the recorded session name proves absence for this verdict. A nonzero
exit, spawn error or signal fails the verdict even when stdout is empty. The
failure reports the exit status, signal, spawn error and stderr when available.

**The mechanism's own marks, and a lift that refuses when one does not take.**
After the session is seen, and before the launch pane is stopped, `liftSession` sets
`@promptobus_task` and `@promptobus_address`. Each `set-option` is checked by its exit
code and then read back with `show-options -v`. The call is tried twice. A mark that
still does not match refuses the lift: `ok: false`, and the error names the option
and the observed session. The driver retains its actual name, chat id, pane pid and
workspace hash. It revokes the owned grants before native cleanup; unreadable or
replaced native identity retains the record instead of authorizing a kill.
A session list taken after a successful lift is a
different reading: the lift does not return until the read-back matches, so a list that
lacks the mark was not how the miss was detected.

Measured on tmux 3.6b, 2026-09-25, on a private server: `set-option` against a target
that is not a session exits 1 `no such session`; an unset user option under
`show-options -v` exits 1 `invalid option: @promptobus_task`; a set that applies exits 0
and the next read is the value. Exit 0 is not the whole check. The suite stand keeps a
session as one JSON file, and a writer that reads it, changes one field and writes the
object back drops an option a concurrent `set-option` has already stored — that call has
exited 0. The read-back is what sees the drop. The stand holds a per-session lock across
that rewrite; a live tmux server applies one `set-option` at a time and has no such rewrite.

**Hence three things the headless path did not have.** A live process between turns,
human entry (`agent persist attach`), and programmatic input into a live session: text
arrives by keypress in the TUI, not by a new process. The mechanism no longer holds
turns at all — the binary itself holds them, and the mechanism keeps the session
record and talks to it through tmux.

**Registry home is `~/.promptobus/cursor`, not `~/.cursor`.** The second is the
human's home, and the mechanism has no right to write there beyond what Cursor itself
lays. `PROMPTOBUS_CURSOR_HOME` moves it entirely: the suite uses it to put the
registry in a sandbox, otherwise a run would write into the developer's home. Cursor's
own home is moved by its own variable — `PROMPTOBUS_CURSOR_USER_HOME` — and only the
suite moves that too: real transcripts live in `~/.cursor/projects`.
A missing registry-home declaration propagates through direct `inspect`, `stop` and
`activate` calls; the aggregate session snapshot degrades driver errors to `unknown`,
and `registerWake` keeps its safety catch. `null` means the named registry was opened
and held no readable record.

Cursor turn-state observation reads or discovers its transcript without rewriting
the registry. It uses an existing transcript path from the record when the file
still exists, and otherwise searches by chat ID. Neither path changes the registry
bytes or the revision used to prove native ownership.

An injection counts as a running turn for `INJECT_GRACE_MS` (20 s) only while the
transcript stays silent after it: the first transcript line was measured 3.09 and
8.03 s after an injection, and without the grace the warden would wake the session
twice. Once the transcript has been written after the injection, the transcript alone
decides, so a turn that has already ended reads idle inside the grace. Both times are
compared in whole milliseconds, the precision of the injection mark.

Every number and shape below was taken from live spike runs (2026-09-03, `agent`
2026.09.02-c22c1a3, tmux 3.6b), not inferred from documentation: Cursor has no docs
on `persist` at all, and the subcommand itself has no flags of its own.

Cursor Stop awaits every pre-confirmation tmux observation and the pre-stop process
tree. Each command consumes only the remaining original deadline, including polling
after native shutdown, early-refusal observation and the final pre-fallback read.
Unknown, cancelled or exhausted observation retains the record without granting
fallback authority. The named fallback is also awaited with that same remaining
allowance; a failed or cancelled fallback returns unconfirmed without later cleanup
mutation. Registry-backed stops fence the exact record revision after each await
and immediately before native mutation and record retirement.

The bounded Stop fixture records the existing command launcher's PID before its
Node body starts. The shell's exec retains that PID and process birth, so a late
body does not hide the child from yield and terminal-death checks. Static fallback
session replies are prepared before Stop and read by that launcher. The original
load-scaled Stop allowance is unchanged. A fixture-only `--late-fallback-start`
control uses the original 1500 ms idle allowance and holds the Node body past it;
yield, physical command death,
UNKNOWN retention and absence of later mutation remain separate assertions.

`timeoutMs: 0` remains a valid argument and grants no time for native shutdown.
There is no separate observation allowance and no unconditional forced Stop.
Missing registry state can still be a scoped no-op; an unread live binding is
unconfirmed and retained. This changes the former synchronous overrun behavior,
which could reach named fallback after its allowance expired. Native shutdown and
fallback now each check the original deadline immediately before dispatch.
A refused native command can reach fallback while time remains, after a fresh
identity check. Only confirmed native absence permits orphan/child reaping; that
cleanup still uses synchronous system calls and can delay delivery of a sibling's
completion after both Stops have started. Filesystem work, OS child-close delivery
and post-confirmation reaping remain outside a hard wall-clock guarantee. They do
not renew native command or observation allowance, and the whole cleanup is not
promised to finish within five seconds.

Stop requires the stored session name and chat id to match a fresh native observation.
Any recorded pane PID and workspace hash must match as well; the hash comes from the
observed session, not a calculation from its working directory. Identity is checked
again after asynchronous process preflight and before the named fallback kill.
Unreadable identity, a reused name or a changed registry binding returns unconfirmed
and retains the record. These observations do not make the external named command
atomic with tmux session replacement.

**Nothing is refused on the requested effort, and that is a measurement rather than a gap.**
In Cursor the effort level is a flat suffix on the model id, not a separate flag, so only the
binary knows whether a given model-and-level pair exists: not every model has every level, and
one level appears on a single family. Asking it costs almost nothing and refusing on a guess
would cost a lift — a bad id comes back in about two seconds with empty stdout and a list of
the ids that do exist, without opening a chat. So `optionRefusal` checks `tmux`, and leaves the model-and-level pair to the binary.
Old, new and unparseable Cursor labels do not refuse; the tmux minimum remains 3.0.

### Cursor in a shared install root

Cursor refuses a teamlead, reporter or managed root orchestrator in both `prepare` and
`spawn`. An earlier plan cannot grant a new role. Workers and approvers retain their
worktrees. The reviewer sandbox changes the working directory, so it cannot host a
role that needs the install root.

On Cursor Agent `2026.12.10-878bda3`, two concurrent `agent --workspace <root> mcp list`
processes with separate homes and config directories each saw their own server and
the project server. The latter needed approval. Discovery alone does not establish
access. Both processes rejected a malformed shared `.cursor/cli.json`, including
with separate `--plugin-dir` paths. Even an approved project layer leaves a write:
managed `persist` creates `.cursor/promptobus-<nonce>.md` in its actual workspace.
The fresh launch check binds that assignment to the attempt. Cleanup after startup
would still expose it in the shared directory.

Reconsider these roles only after the [shared-root checks](../guides/cursor-shared-root.md)
prove private delivery, the same working directory and role-specific authority.

### Cursor: project skills location

Source: `lib/driver-cursor.ts` (`CURSOR_SKILLS_REL`).

Cursor reads project-level skills from `.cursor/skills/<name>/SKILL.md`. Measured 2026-09-26 on
`cursor-agent` 2026.09.26-dd393fe: a session started with
`cursor-agent --trust -p --workspace <dir> "..."` and asked to inventory its available skills and
rules listed `.cursor/skills/<name>/SKILL.md` alongside rules in `.cursor/rules/`, and obeyed
instructions from that skill file during subsequent turns.

### Cursor: a tracked project hooks file

Source: `lib/driver-cursor.ts` (`prepare`), `lib/project-hooks.ts`.

Cursor reads `.cursor/hooks.json` at the root of the worktree it runs in. When that
path is tracked, the plan merges the index content into its hooks file: the guard on
`stop` first, then the records the repository's `promptobus.json` trusts, and every
other record is left out with a warning that names it and the rule. The launch file
carries the tracked text as `tracked`, so the write sets `skip-worktree` on the path and
the worker's `git status --porcelain` stays empty. The rule, the measurements and the cost of `skip-worktree` are in
[hooks and trust](../guides/hooks-and-trust.md#a-projects-own-hook-records).

### Cursor: tmux by absolute path

Source: `lib/cursor-persist.ts` (`tmuxBin`, `tmux`, `readTmuxSessions`, `findSession`).

Every tmux call — the state query behind `inspect`, `activate`, `stop`, the lift's panes — runs
the binary `tmuxBin` finds: `PATH`, then the install directories the Cursor binary is looked for
in (`~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`). That is the search the lift's check
makes, and the check (`resolveTmux` behind `optionRefusal`) now calls the same function, so a lift
never passes on a tmux that calls from the same environment cannot find. The warden, `stop`,
`sweep` and `status` run in other processes with their own `PATH` and `HOME`; such a caller may
still miss it, and then reads `unknown`, not `stale`. The calls used the bare name, so a tmux only
an install directory held was found by the lift's check and missed by every call. The
environment goes to tmux unchanged: a `PATH` widened to find it would become the server's
environment on its first `new-session` and reach every pane started after that.

**Two failures, told apart.** A tmux that could not be run — found in neither list, or refused
by the system at start — is not an empty server. `readTmuxSessions` returns the reason as
`missing`, and `findSession` refuses with a `GateError` naming tmux and the session instead of
answering `null`. `inspect` passes that refusal on, so the snapshot reads the participant
`unknown` with the reason on its `status` line; `stop` and `sweep` refuse with exit 1 on that
line; and the driver's own `stop` is `ok: false` and touches neither the record nor the
session's processes. Before, the unread server read as empty, `inspect` answered `stale`, and
`liveParticipant` reads `stale` as dead: `stop` said "no live session — nothing to stop" with
exit 0, and a direct call of the driver's `stop` dropped the record of a session that was still
running. A server that answers "no server running" still reads as no sessions — a tmux server
lives while it has sessions — so `stale` keeps its meaning: stopped from outside, or the machine
rebooted.

**Only a measured no-server line reads that way.** `readTmuxSessions` matches a non-zero exit
against the two wordings measured on tmux 3.6b — "no server running on …" and "error connecting
to … (No such file or directory)" — by stable substring, not by the socket path they carry. Any
other non-zero exit takes the tmux-could-not-be-run refusal instead, naming tmux's own exit code
and stderr line (`tmux list-sessions exited <n>: <line>`), through the same readers: a live
participant is never read as gone on a server that answered something else.

`PROMPTOBUS_CURSOR_INSTALL_DIRS` replaces the install-directory list, delimiter-separated, for
the Cursor binary search and for tmux alike, read from the environment the search is handed. It
is a suite seam and is unset in life: the absolute entries sit outside any sandboxed `HOME`, so
the suite's hygiene (`test/hygiene.mjs`) sets it to `~/.local/bin` — the sandbox one — and an
unstubbed tmux there is not found rather than the machine's. The Cursor-binary search shares the
same seam, so `test/promptobus-driver-cursor.test.mjs` hands its own `findCursorBin`/`liveBin`
checks the same sealed value rather than letting them fall through to the default list.

### The driver contract

Source: `src/driver.ts`.

Driver contract and driver registry, entry point "./driver".

Driver — adapter of one harness: it launches a participant session, recognises its
state, wakes it, and can stop it. The core contract in `src/driver.ts` is
harness-neutral. The package ships native drivers as JavaScript under `lib/`,
with `lib/drivers.js` constructing their registry. Maintained native-driver sources are `lib/driver-claude.ts`,
`lib/driver-cursor.ts`, `lib/driver-codex.ts` and `lib/driver-opencode.ts`;
`lib/drivers.ts` is the maintained registry source. The Host selects binary lookup through
[`resolveToolBin`](02-host.md#tool-binaries), including any Host-specific overrides.
The [standalone Host](02-host.md#the-standalone-host) returns the declared tool name
for resolution through `PATH`; it does not define a shared set of override variables.
The registry is passed into core EXPLICITLY, as a
`harness → driver` map, and an unknown harness refuses BEFORE anything changes in
the store: a refusal after writing the participant would leave in the task journal
a participant with nothing to wake it by.

No harness name belongs in `src/driver.ts`; the package set gate watches that boundary.

The shipped runtime's launch types live privately in `lib/driver-runtime.ts`.
They preserve its existing prepare context, synchronous or asynchronous wake
checks, availability windows and harness-specific launch results. These differ
from optional operations in the public `Driver` declaration; that declaration
remains compatible. Core receives a checked view of the required data fields
and the operations it invokes: `inspect`, `stop`, `activate` and `awaitsUser`.
The view passes the original driver objects, so operation-presence checks still
see `spawn` and `attach`. Private types are restored only where core retains
those same registry references. This view must be revisited if core starts
invoking another optional operation.

`normalizeTool?(tool, context)` is an optional pre-launch hook. Core calls it after
`resolveToolBin` and before refusal, launch and provenance recording; a driver may use it to
pin a mutable updater path and probe the version of that same concrete binary. If it is absent,
the host's `HostToolBin` passes through unchanged. It is not a capability and is not required
of drivers whose binaries do not need this normalization.

`refuseForeignProjectLayer?(lookupDir, writtenDir, tool?, guardCommand?, projectGuardCommand?, files?)` is optional. Spawn
calls it at plan time without a binary and again with the selected binary before the first
write of the lift. Spawn and approver pass the driver its planned launch files. Only the driver
decides which project files it will replace. Without a matching write, Codex checks the existing
hooks even when the lookup and destination directories coincide. Each call passes the managed launch guard and persisted project guard
commands, so a project record carrying either command is never trusted. It throws GateError naming the file, and returns nothing when there is nothing
to refuse. A string return is not a refusal: spawn does not read one. The Codex driver
throws when Codex would run a clone-root hook record its repository's `promptobus.json`
does not trust ([ADR-025](../adr/adr-025-foreign-project-hook-records.md)) or cannot parse the
clone-root config. A harness without that project-layer concern leaves the operation
absent, and spawn does not ask it.

Role support, read-only restrictions, MCP write denial and launch reservation are
declared on the driver contract rather than branched by harness name in the callers.
Drivers declare `workerLift`, `reviewerLift`, `teamleadLift`, `reporterLift` and
`approverLift` for role admission, `denyTools` for read-only roles (`reviewer` and
`reporter`), `mcpDenyTools` (flag and method) for mechanical MCP write denial
(`reviewer`, `reporter` and `approver`), and `launchReservation` (or
`reservesLaunchId(role)`) when the driver reserves a `nativeLaunchId` before launch.
Shared callers (`roleCapabilityRefusal`, `requireRoleCapabilities`,
`eligibleDriversForRole`) check the registered driver before any store write or
session launch. Drivers may also supply optional role hooks (`roleRefusal`,
`reuseSelection`, `reviewMcpLaunchRefusal`, `reviewMcpReuseRefusal`,
`dryRunGuardLines`, `finalizeTeamleadLaunch`, `stopOrphanedSession`) and options or
phrases (`readOnlyPermissionMode`, `teamleadPermissionModes`, `teamleadGuardScope`,
`teamleadRootServer`, `approverMcpBoundary`, `preWriteLaunchFiles`, `reporter`,
`teamleadUnboundNote`, `reuseMcpRefusal`) so new drivers can participate without
harness-ID branches in `spawn`, `review`, `report` or `approver`. Lead keeps its
existing Codex-only delivery constraint.

Managed HTTP transport and native session admission follow the same contract boundary:
drivers declare `capabilities.managedHttp`, implement `replaceMcpServers`,
`verifyManagedNativeAdmission` and `isFreshManagedNativeAdmission` (plus optional
`managedHttpServer`, `verifyManagedToolCall`, `stageManagedLaunchProvenance`,
`verifyManagedAdmissionUnderLock` and `proveManagedHookStart` hooks), and configure `options.nativeBindingField`
(`'sessionId'` by default, `'threadId'` for Codex), `managedSessionRecordVar`,
`managedHeadersHelper`, `managedTelemetryFields`, `managedBindingMode`,
`managedStartHook` and `standaloneRoot`. `requireManagedHttp` and `managedHttpRefusal`
refuse unsupported drivers before store writes or launch, while the shared service
retains grant, state, and native identity verification across existing `threadId` and
`sessionId` bindings.

### `worktreeTouchedMs` — the third liveness signal, and what the first two miss

Source: `lib/cursor-persist.ts`, `worktreeTouchedMs`.

How long ago the participant last WROTE anything in its own working tree, in
milliseconds. The third liveness signal, and the one the first two are blind to.

The transcript grows when the TUI finishes a call. The pane's process tree grows when
a tool is a separate process. Editing a file is neither: the agent writes it itself,
inside one long call, and spawns nothing. A live Cursor participant was reported
stalled twice on 2026-09-04 and 2026-09-05 while it was doing exactly that — the owner
opened the panel and saw sixteen files edited, and the participant named a commit from
the same window.

Two questions to git, both about the participant's own directory: the newest mtime
among the files git calls changed or untracked, and the commit time of HEAD. The first
is git's own walk, so `node_modules` and every other ignored path cost nothing; the
second covers the worker that commits as it goes and leaves a clean tree behind.

The signal is POSITIVE ONLY, and that is the whole of its contract. A recent write
proves the turn is alive. No write proves nothing — a turn can read for minutes — so
it may lift a stall verdict and may never raise one. It is also why a genuinely dead
session still stalls: nothing writes on its behalf, and the age only grows.

`null` — the record names no working directory, the directory is gone, or git refused
both questions. The caller reports that rather than reading it as either answer.

### `injectText` — deliver text into a live session

Source: `lib/cursor-persist.ts`, `injectText`.

Each step of the protocol pays for a
live miss:

1. **the input field is cleared**, otherwise leftover from a previous failure
   rides out with the new text;
2. **text rides in a tmux buffer**, not `send-keys -l`: a multiline message via
   bracketed paste lands in the transcript as ONE message, and line-by-line input
   would send it as several;
3. **a pause stands between paste and `Enter`** — without it Enter is lost, the
   text stays in the field and glues onto the next message;
4. **paste and send are checked against `capture-pane`**: empty in the field
   means it went.

If `capture-pane` fails before the paste, delivery stops without sending the new
message. If it fails after `Enter`, delivery is unconfirmed: the message may have
been sent, but activation reports failure and does not publish an activity mark.
An unreadable pane does not make an existing session stale.

Delivery also goes into a RUNNING turn. The text queues in the TUI and runs as a
separate turn right after the current one: the running turn does not
see it, the injection does not interrupt the turn, a second parallel turn does not
appear. There is no longer a reason to refuse “a turn is running” here — the
message is not lost, it waits.

After successful delivery, the activation grace mark lives in a private activity
sidecar bound to the exact session reference, launch generation and native chat.
It does not change the ownership record: a fast next turn can authenticate its
first HTTP request while delivery finishes. A late activation cannot mark a
replacement generation. Turn-state observation only reads matching activity;
the existing session cleanup removes its owned sidecar. Native ownership and
exact-revision HTTP authorization checks remain unchanged.

### Launch directories a driver claims

Source: `src/driver.ts`.

Directories inside the participant's working directory that this driver's launch
files claim.

Before the first write the caller asks Git what the lift is about to overwrite, and
it asks about the paths the lift writes — never about the claimed directory as a
whole. A declared directory is not a claim on everything under it: a repository may
lawfully keep files of its own there, and a lift that does not write them must not
announce them. What this field supplies is the boundary — where a launch file's
absolute path stops being the working directory and becomes the pathspec Git is
asked about.

A launch file that copies a whole directory is the one that matters most: its
destination is erased before the copy, so everything tracked under that one path is
lost rather than merely rewritten. It needs no separate declaration — the
destination is itself a written path, and a directory in a pathspec covers its
subtree.

Optional: a driver whose launch files land outside the repository claims none and is
asked nothing.

A launch file that carries `tracked` — the index content of a tracked path its text
was merged from — is not named in that warning. After writing it, the caller sets
`git update-index --skip-worktree` on the path, so the merged bytes stay out of
`git status` and out of the worker's commits.

### `CODEX` — codex harness driver — the third production bus driver

Source: `lib/driver-codex.ts`, `CODEX`.

Codex harness driver — the third production bus driver.
Everything the mechanism knows about Codex lives here: option vocabulary, command
words, turning a plan into `thread/start` params, and approval replies. The thread
registry and the process holder are in [codex-session.ts](../../lib/codex-session.ts).

The driver declares `attach: false`: `activate` sends `turn/start` to the managed
thread. A human's existing Codex Desktop chat is a different thread. The [activity feed](03-cli.md#observe)
requires the task's bound orchestrator identity; it refuses the separate Desktop thread.
The holder does not wake the idle Desktop chat. Active-turn delivery requires a supported
scoped Desktop route and live UI evidence on the target build.

**What Codex does differently.** A session is a thread in its own
`codex app-server --stdio` process, and that process runs in a `CODEX_HOME` of its
own — one per participant, built at lift and removed at `done`. cwd, sandbox and
instructions go as `thread/start` params; the MCP set goes into that home's
`config.toml`, because there is no personal set left to merge with. Hook trust for an
app-server thread is the `thread/start` override `bypass_hook_trust`, not the CLI flag:
that flag is parsed and then dropped by the app-server subcommand. The feature `hooks`
is stable and on by default, and a handler is enabled unless its state says otherwise.
A linked worktree reads project `hooks.json` from the main checkout, so a worker's
guard document is written only to the participant home after that home is built: not
among the launch files and not into the worktree, where a tracked copy stays as committed. A reviewer sandbox is not a worktree and keeps the single file in its
working directory. The approver uses the same redirected participant-home hook
document; its live evidence is in the approver section above. The 2026-09-25
journals recorded SessionStart but ended before `turn/completed`. On 2026-09-26,
codex-cli 0.156.1 recorded `hook/started stop` and `hook/completed stop` before
`turn/completed` for a worker and a reviewer on turns needing no follow-up; the
journal and hooks-file evidence is in [hooks and trust](../guides/hooks-and-trust.md#a-participants-hooks-are-not-the-workspaces).

### Shared HTTP native binding

Actual worker, reviewer, approver, reporter, teamlead and lead launches finalize
one prepared plan after their final rebuild and before writing launch files.
The private registry replaces the owned MCP entries on that same plan, preserving
native launch identity, serialized files, external servers and tool denials.
Planning and dry runs neither start the owner nor reserve credentials.
Before granting a managed native client credential, the service compares the launcher's
resolved harness binaries and state homes with its startup snapshot and checks
the common poll environment. An incompatible launcher fails before starting a
participant. The first tool call still validates its own actor Host.
The managed owner snapshot drops `PROMPTOBUS_ROOT_*` and `PROMPTOBUS_CLIENT_*`
capability references while retaining the trusted account environment.

If owner realization races with `tools/list`, the unchanged pending client
may refresh its authority once against the bound grant for the tool catalog.
Tool calls still require the same realized grant throughout execution.

Codex holder event and rate-limit publications may finish during a synchronous
HTTP dispatch. After a stable full proof, the service permits changes limited
to `lastEvent`, `lastEventAt` and `rateLimits`; every other record field, the
grant and the participant retain their authority checks. Native admission and
asynchronous observation still require the exact record revision.

Each managed launch stages its own private record before native start. Claude
and OpenCode worker records remain mode `0600` in ordinary task directories;
staging does not change those directories' permissions. Claude
`SessionStart` and Cursor `sessionStart` use the same ordered guard command as
the ordinary stop guard. The registry validates the staged home, task, address,
ref and launch generation before publishing the actual native id. Claude's
requested UUID is a launch hint; the owned native payload supplies its actual id,
and an already bound actual id cannot change. Its managed native readback also
checks the exact launch generation and current participant under the task lock
before the caller's real persist callback writes. Native publication changes no turn counter and
hands over no wake contact.

Claude first admission additionally requires actual `SessionStart.source=startup`.
The owned launch captures its selected executable revision, exact background argv
and canonical account directory. The staged owner snapshot must resolve the same
native directory as the effective child launch; an actor config override cannot
supply it. The real hook must correlate its same-ID regular transcript inside
that store and its direct native parent (or one observed `/bin/sh` command child)
with the captured executable and current process birth. The registry rechecks the
original record revision, ref, launch ID, executable and immutable native tuple
under the existing task lock before publishing. If the transcript does not exist
at startup, the hook retains a private startup candidate with the captured native
process, executable, store, session ID and launch generation. It neither creates
the transcript nor admits the native identity. Concurrent startup hooks can
reuse the exact same staged record. Other record changes still refuse admission.
The owned `UserPromptSubmit` hook rechecks the original tuple and actual native
parent. If the transcript is still absent, it requires one working row from the
approved Claude executable's `agents --json` using the captured native store
as `CLAUDE_CONFIG_DIR`. The row must match the full session ID, exact launch
name and canonical working directory. Tool hooks still require the
actual owned transcript. Unknown resume IDs cannot supply the startup candidate.
After successful deferred admission, the first prompt publishes the native hook's
socket and token under the same launch-generation and participant checks as
SessionStart. The contact is available before that prompt returns; this handoff
does not run Stop logic or complete a turn.

Managed Claude settings also install owned `UserPromptSubmit` and `PreToolUse`
command hooks. Before a prompt or tool runs, they require complete startup
admission and an initialized HTTP MCP connection belonging to this launch for
the bus and, when granted, reviewer files. They do not create an MCP connection
or call a bus tool to manufacture that evidence. A refusal returns the native
`continue: false` JSON decision. Both execution hooks set `onFailure: "block"`,
so a missing command, crash or timeout blocks the action on Claude Code 2.1.295
and later; the field's behavior is documented in the
[native hook contract](https://code.claude.com/docs/en/hooks#block-the-action-when-a-hook-fails).
A failed SessionStart command alone does not establish containment.
The managed driver's spawn path requires a parseable native version of at least
2.1.295 before staging or starting the native process. Missing, unparseable and
older versions refuse and revoke the owned pending service grant. Unmanaged
Claude launches do not acquire this managed-hook minimum.

Owned managed hooks require a complete JSON object and a supported string event
phase before entering the ordinary guard. Empty, malformed or non-object input,
missing or unknown phases, and stdin read failures return `continue: false`.
The stdin deadline also refuses complete JSON whose input stream has not ended.
The ordinary Stop reader retains its existing tolerant behavior.

The launcher waits up to 10 seconds for verified startup publication before its
own grant realization; a listed background session alone cannot trigger first
admission. On failure after an actual ID was confirmed, cleanup revokes the grant
and stops only the matching owned native session. Confirmation waits for that
session ID to disappear from the registry, including under another name. The
initial rollback read, Stop by full session ID and confirmation all use the
executable and native store captured for that launch. The default registry can
change independently after the initial launch observation; an empty default list
is not proof of cleanup. Rollback rechecks the store directory's device and inode
around each registry read and before Stop. A different directory at the same path,
including one observed after Stop, leaves cleanup unresolved.
Ordinary Claude Stop still uses the default registry. An
older namesake can remain. Rollback accepts an array or an `agents` or `sessions`
array whose rows have native session IDs. A different envelope or an unidentified
row leaves the observation unknown. Changed ownership or an
unconfirmed stop retains an explicit cleanup failure for inspection.

`test/claude-admission-order.test.mjs` exercises the actual CLI guard, native Node
parent observation and owned service without a model. Its optional absolute
runtime-directory argument runs the same checks against a frozen package.
These fixtures establish startup/transcript ordering, prompt/tool refusal and
HTTP connection ownership; installed Claude startup, MCP connection ordering and
hook enforcement still require native verification.

The standalone-root fixture gives malformed-credential controls a separate owned
workspace, store home and foreground service process. Exact revoke refusal,
credential bytes and mode, and symlink retention remain checked through the real
owner API. It then retains the malformed input through a periodic scan and checks
the owner's error exit, physical process death and removed socket. The healthy
admission owner's status must retain its endpoint, PID and process birth through
the same stimulus. The production fail-closed policy and service scheduling are
unchanged; the fixture reports any unexpected healthy-owner failure as a named
verdict after terminal cleanup.

The shared service constructs every managed tool context from the actual trusted
client binding, replacing inherited harness identity variables. Claude's bearer
header contains no native session-ID hint. A requested launch UUID cannot replace
the actual bound ID; the existing grant realization publishes that actual ID
before tool dispatch.

### Managed root operations

A managed root driver supplies permission checks, preparation and publication verification.
Admission checks push activation, launch, inspection and Stop capabilities and
their implementations, including `prepareRootLaunch` and the root prompt builders.
A driver without a history reader can start a new root only. The reader binds a retained
record version and launch id to the native session and store before reserving a successor.

OpenCode roots keep a separate database under `opencode-roots/<task>/history.db`.
On resume, the new server must hold that file, return the original session via
`session/get` and confirm its workspace and creation time. The owner record marks a
submission before sending the prompt. After an interrupted response the native user turn
allows continuation. An empty history allows replay only before that submission mark.
A missing or ambiguous response does not authorize creation of a replacement session.

### OpenCode admission

OpenCode first admission uses its actual owned `serve --port 0 --hostname
127.0.0.1` child, captured executable/birth, authenticated endpoint and successful
`session/create` response before sending the first prompt. The child receives an
explicit absolute filesystem `OPENCODE_DB`, preserving an existing absolute
override or selecting `<actual XDG data home>/opencode/opencode.db`; this prevents
compiled channel selection from changing the claimed database. Channel-specific
stores require their explicit absolute override. `:memory:`, relative databases
and truthy simulation refuse. Its existing native data root is canonicalized;
config directories are not data proof. The created ID is recorded unresolved
before asynchronous database/process verification. Each publication CASes the
same owner generation and original phase revision. Unresolved creation or grant
admission retains its primary record and owned holder after the revoke attempt.

Managed Cursor starts `persist` with a fresh workspace command. The last argument is a fixed
instruction to read a private assignment file in the project's `.cursor`
directory. Arbitrary assignment text never reaches the native argument parser. The launcher reads the official start line from that
invocation's private stderr descriptor, allowing diagnostic lines within 64 KiB. Its session name must match a new
Cursor-managed tmux pane in the workspace. The chat ID must be absent from
both the prelaunch tmux inventory and the workspace's native chat directory.
The [prelaunch session-record pointer](#participant-binding-before-launch) identifies the participant while the hook stages its observation in the private launch record. The driver publishes the native chat ID in the journal after verifying the pane and store.
A missing start line or a mismatched pane leaves admission unresolved.
The driver captures the controlled native
`CURSOR_CONFIG_DIR`, canonical cwd and approved wrapper/bundled-node/bundle
identity; its private launch script replaces inherited tmux environment and pins `CURSOR_AGENT_TMUX_SERVER_NAME` to `cursor-agent`. Stop uses the recorded server. The native chat-store MD5 is distinct from the
persist workspace hash and from transcript/data paths. The actual asynchronous
`sessionStart` supplies only its real conversation ID and observed native process;
no transcript field is invented. On Darwin the Cursor hook also accepts the root-owned
system `/bin/zsh` as the direct command child of the approved runtime. The hook snapshots
the launch record and its revision under the task lock. If an early Stop updates only
the turn count and the same chat’s last turn, the hook repeats its physical observation
once against the new revision. Within the existing appearance budget, owner
publication matches that hook birth to the actual pane, verifies the canonical
owned SQLite file and confirms that this native process currently holds it open.
A path or initialized-looking file alone cannot hide native memory fallback.
Linux uses the verified process's file descriptors; Darwin uses bounded own-PID
file observation with `/usr/sbin/lsof -b -p PID -FpiD`. It compares the device and inode
of one numeric file descriptor using exact integers, then rechecks the path and
process lifetime. The service rechecks the named managed pane, chat ID, workspace
hash and PID under its admission lock before writing the binding. The `-b` option avoids blocking file-system lookups inside `lsof`;
device and inode come from the kernel descriptor information. The observation keeps its two-second deadline; failed or timed-out output
cannot establish admission. Unavailable evidence stays unresolved.

A completed-turn wake may overlap that native proof. Admission and wake updates
publish under the task lock, preserving concurrent `turns` and `last` metadata.
Every other session field and the participant ownership must still match the
captured generation; process, store and native image checks remain mandatory.

Cursor discovery may precede its fire-and-forget hook. Tool calls remain refused
while pending; owner publication realizes the same client/token once proof is
complete. No second spawn, fresh bearer injection or automatic mutation replay
is used to hide that ordering. Unknown creation/admission retains the primary
record, pane and workspace until scoped lifecycle reconciliation. These native
producer and first-tool/order guarantees still require ordinary installed-profile
verification; private packet fixtures do not establish them.

Codex, Cursor and Claude Code share `bindBeforeLaunch` in `lib/driver-common.ts`.
Only Claude Code loads `lib/liftoff.ts`. Before publication or rollback of a managed
launch, `ownsClaudeLaunch` checks the record and launch ID. If binding is deferred
on an existing task, the captured participant must still match on the active task.

Codex and OpenCode retain their native API barriers.
A future lead or teamlead keeps a reservation until its actual id creates the
owner; it never constructs an early actor. An existing closed task refuses
before native-record or journal writes, including a launch with deferred binding. The published owner keeps the exact
session-record pointer, and a Codex root-task connection has a distinct grant.
Launch failure revokes its grants before deleting the owned record. A revocation
failure retains that record and reports both causal messages and its exact path
when known; the caller preserves the handled failure without repeating revocation.
A record-cleanup failure also preserves the launch cause. Native launch state
remains unknown and requires inspection before retrying.
Codex cleanup requires an accepted shutdown and confirmed holder exit; an unknown
Stop never falls back to raw recorded pid kills. OpenCode signals require its
observed process birth and confirmed exit. Physical process death is not a native
Stop receipt. Failed cleanup retains the primary record and exact references;
already removed sidecars or home contents may be partial.
Preparation rollback attempts every grant registered by that launch once. If
revocation fails, the error preserves the preparation cause and every failed
client id and private credential path; the caller does not retry those grants.
This handled failure also prevents caller reservation cleanup when finalization
failed before the completed service object was attached. Worker, reviewer,
approver and reporter reservations are released only after confirmed revocation;
their cleanup errors remain alongside the preparation cause. Cursor and OpenCode
retirement recheck the captured record versions, generation and participant
pointer under the task lock after awaited native cleanup; replacements remain.
If partial teamlead reservation rollback fails before grants or native start,
both reservation and rollback causes remain in the error. That branch does not
claim an unknown grant outcome: registration has not started yet.

Managed native admission is separate from the package registry and the owner's
credentials. Codex publishes its canonical private `CODEX_HOME`, actual thread id
and captured app-server PID/birth after the correlated `thread/start` or
`thread/resume` reply on that child’s own pipes. The exact record version,
home/task/address/ref and launch generation must still match. This owned API
proof precedes first-turn tools; it does not wait for a rollout that may not exist
yet. Root-alias sidecars copy the same tuple and reference the primary generation.

Explicit managed root resume captures the previous record and launcher reservation
before installing the new reservation. Only current-version records with captured
holder/app births, owned native API evidence and exact owner pointers can resume.
Birthless legacy records are unsupported even when their PIDs are absent. Missing
fields, unproved death of the exact captured process lifetime, unreadable locks
and permission errors refuse without rewriting retained state; a trustworthy
comparable different birth proves only the old lifetime ended and grants no
right to signal the new occupant. Start a new native session rather than importing old
records or inventing a birth or Stop receipt. The same private home/history of a
known new binding is resumed by the new owned child before its generation changes.
The previous owner is validated before its launcher reservation changes.
Root publication keeps the actual current launch generation and validated launcher
reservation until admission completes. Failed resume restores the previous record
and owner generation only after confirmed revocation and native cleanup, under
task and session locks; unknown cleanup retains the current generation instead.

Native paths, session IDs and hook names alone do not establish fresh admission.
The harness-specific proofs above establish the actual native store, creation
and captured process lifetime. Missing proof retains an unresolved binding and
refuses actor tools; a configured path or endpoint cannot fill the gap.
See the native [Claude configuration](https://code.claude.com/docs/en/env-vars)
and [hook input](https://code.claude.com/docs/en/hooks), and Cursor
[configuration](https://cursor.com/docs/cli/reference/configuration) and
[nullable transcript input](https://cursor.com/docs/hooks).

A shared HTTP bearer identifies a client grant, while one Codex app-server may
host several native threads. A native grant binds to one exact actual thread ID
through trusted private owner control. `tools/call` metadata verifies this binding;
it never selects the actor or realizes a pending grant. `params._meta.sessionId`
may identify a shared root and supplies no thread proof. Role headers and tool
arguments supply no substitute for `params._meta.threadId`.

After realization, the ordinary full consumer Host receives frozen lexical env.
`CODEX_THREAD_ID` comes from the binding; inherited harness identity variables and
session-record pointers are removed. For a managed lifetime, the validated owner
launch proof supplies `PROMPTOBUS_CODEX_SESSION` from its `record`, independently
of inherited env, so the ordinary bus join can hand over that launch's contact
point. A pending credential has no client Host.
The [shared service](03-cli.md#shared-service) preserves its MCP session across
realization and checks current authority before dispatch or saved receipt replay.

Realization is an owner assertion, not native transcript or process proof. The
owner must establish the actual thread and its eligibility before realizing the
grant, and match it to the launch record when declaring a managed lifetime.
The transport makes no root eligibility decision and does not install or
activate native profiles, hooks or launch configuration.

### Execution-free Codex review

The reviewer thread sets `features.shell_tool = false` and `features.unified_exec = false`.
These flags remove native command execution tools; the read-only filesystem sandbox and
write-approval denials remain. Workers, approvers, teamleads, root owners and reporters
keep their own profiles. A reviewer cannot read local files through a native Read tool,
so the mechanism also supplies `reviewer_files`.

Managed Codex reviewer launches use the shared service's authenticated HTTP
`/mcp/reviewer_files` route. Pure driver preparation retains the stdio descriptor;
the launch coordinator replaces it before starting the native process.

Its `read_file`, `read_files`, `list_files` and literal `search_text` tools accept only declared absolute
paths inside the reviewed tree, exact rule files, canonical and visible personal skill
directories, declared review skill/shared directories and task artifacts. Realpath checks reject escaping symlinks. No tool launches a subprocess.
The workspace's exact `.agents/skills-index.md` file is granted when present; its parent
directory is not. An index or parent symlink is not granted. Its canonical path and
regular-file type are checked again when the MCP server starts, so a replaced index
refuses startup. The grant remains an exact file for the server's lifetime.
Pure preparation carries that file constraint in `PROMPTOBUS_REVIEW_CANONICAL_FILES`;
managed launch stores it in the private client grant without changing the declared
roots. `read_files` accepts one to eight file/range requests, with the same
line metadata and restrictions as `read_file`. A batch permits at most 2000 requested
lines and 256 KiB of serialized UTF-8 output, including JSON escaping and metadata.
An invalid or excessive batch returns an error without partial file content; request
smaller ranges. Independent reads can therefore share one model tool call.
Reads and search output are bounded; listings skip Git, dependency and build directories.
`PROMPTOBUS_REVIEW_READ_ROOTS` carries the JSON root list in the pure descriptor;
managed launch keeps the same roots in its private file grant. Neither includes
the authentication home. Rule-file parent directories, the shared workspace
ancestor and the private configuration directory are not read roots. The isolated canonical
skill copy is granted separately from its configuration directory. The review prompt still forbids builds, tests and
analyzers and names the MCP reads. Existing bus and classified external read tools remain.

Native reviewers on both supported binaries completed all three MCP reads, retrieved a
file marker absent from the assignment, reported neither `exec_command` nor `write_stdin`
in the inspected metadata, and produced zero command-execution items.
A further native turn read an external rule file, external review reference and synthetic
unrelated personal skill, while an adjacent undeclared authentication fixture was refused.
[Exact-root evidence](../../test/fixtures/codex-app-server/0.159.2/ReviewerReadRoots-0.159.2-2026-10-01.json).
[0.158.0 evidence](../../test/fixtures/codex-app-server/0.158.0/ReviewerFiles-0.158.0-2026-10-01.json)
and [0.159.2 evidence](../../test/fixtures/codex-app-server/0.159.2/ReviewerFiles-0.159.2-2026-10-01.json).

`bypass_hook_trust` trusts every
project hooks file Codex discovers. A file at a path this lift writes is its own
and is rewritten, whatever its bytes; the reviewer sandbox is that path. A file
in the main checkout lifts only when it holds nothing but records its repository's
`promptobus.json` trusts, which Codex then runs beside the home copy
([hooks and trust](../guides/hooks-and-trust.md#a-projects-own-hook-records)). Any
other record refuses, including a guard with the same bytes, because that path is not
one this lift writes and Codex would load it beside the home copy. The refusal is
before the worktree exists, so a dry run refuses too, and it names every record it
did not accept. An ancestor
`.codex` is disabled unless that folder, the project root, or the repo root is
trusted. The home trusts only the working directory, so those layers are not
loaded, and the bypass does not enable them. Remove or move the file, or lift
the participant on another harness. The end-of-turn channel is
`turn/completed` only. `exec --json` is a smoke check.

**Codex teamlead at the install root.** `spawn --teamlead --harness codex` uses the Codex driver. It writes no `.codex` project file under the install root: skills copy into the isolated `CODEX_HOME/skills`, beside its bus MCP entries and copied authentication. The child-task entry keeps `PROMPTOBUS_ROLE=orchestrator`; a separate `promptobus-root` entry names the root task and `teamlead:<slug>` with a root-scoped session pointer in the private home. Root and sibling mail to `teamlead:<slug>` land in the root slot, both MCP entries read the one participant mailbox, and the root entry still sends as `teamlead:<slug>` ([04-protocol § Addresses](04-protocol.md#addresses)). A worker or reviewer keeps its existing project hooks and prelaunch binding. `--permission-mode full-access` is accepted only for a Codex teamlead and maps to `danger-full-access` in its launch plan. The 2026-09-27 lift proof did not retain the applied sandbox; a later direct teamlead thread did.

The teamlead home config sets `[features] hooks = false`, and `thread/start` sets `features.hooks = false` in the session-flags layer for that role only. The home setting alone did not protect a live teamlead: measured 2026-09-27 on codex-cli 0.156.1, the install root's `.codex/config.toml` enabled hooks over the private home. Codex-cli 0.156.1 [converts request config into CLI overrides](https://github.com/openai/codex/blob/rust-v0.156.1/codex-rs/app-server/src/config_manager.rs#L355-L382), and its [loader places session flags after project config](https://github.com/openai/codex/blob/rust-v0.156.1/codex-rs/config/src/loader/mod.rs#L395-L416). The [hook registry](https://github.com/openai/codex/blob/rust-v0.156.1/codex-rs/hooks/src/registry.rs#L304-L309) skips discovery when hooks are off. A following run that day showed no foreign hook marker, root mailbox access and a holder wake, but stopped before its second lift. Another run stopped on a proof-repository layout outside the install root; another completed a Cursor worker result and three review dry-runs but handled them in one holder turn. The corrected run completed two lifts with byte-identical install-root snapshots, root status and wake, a Cursor worker lift and result, and three `review --dry-run` calls from the Codex teamlead, each exiting 0 on a clean tracked tree. The worker result woke a second holder turn. No live reviewer session was started in that run. The holder's turn completion and wake route is the teamlead loop guard, without a Stop hook.

That corrected run's holder logs also say project-local config and hooks were disabled because the install root was untrusted. The absent foreign-hook marker proves the outcome in that run, but does not isolate the contribution of `features.hooks = false`. The proof skill was copied and read as a file; Codex rejected it for missing YAML frontmatter, so the run does not prove skill loading. The worker lift and dry-runs completed after a `full-access` request; that run did not test `workspace-write` for participant lifts.

A later run the same day attempted Claude Code, Cursor and Codex worker lifts under `workspace-write`. All three refused: Claude Code on `EPERM` creating its job directory, Cursor on `EPERM` writing a session file, and Codex on `listen EPERM` for its session socket, with a model-refresh connection failure also logged. Reviews were not attempted in that profile. Under `full-access`, another run lifted all three workers, each of which committed a one-line file and sent a result. Real Claude Code and Cursor reviews returned results. The Codex review lift succeeded but its reviewer asked for file access: the old shared prompt said command starts were disabled, while the Codex reviewer had no separate file-reading tool. The run timed out waiting for its result.

A direct Codex review under the same standalone host returned a result in a control run measured the same day; the missing reader was therefore not a host property. With the Codex-specific reviewer prompt, a following run lifted a Codex reviewer from a `full-access` Codex teamlead against a pre-committed one-line diff. The reviewer read the snapshot and current file, sent a result, and woke the teamlead's second holder turn. Its session record and `config.toml` were captured. Both runs left the install-root snapshot and git status unchanged, with no foreign hook marker. `full-access` is the narrowest profile measured that completed the participant and review matrix. No live artifact directly records the teamlead's applied `danger-full-access` sandbox mode.

The worker preamble names its absolute worktree path and the session roots (`cwd` and
`addDirs`) before the assignment. Holder approvals still use those recorded roots.
An outside refusal logs the resolved allowed roots and prints a requested-to-resolved
pair only when the target changed during resolution; the reply to Codex remains
`{ decision: 'decline' }`.

**Effective Codex execution profile.** After `thread/start` or `thread/resume`, the holder
logs requested and effective model, effort, sandbox and approval policy. An explicit
value that differs or is absent in the response refuses before `turn/start`; unspecified
model and effort keep native defaults. The comparison does not change routing or defaults.
The same response reports network access: `dangerFullAccess` is unrestricted;
`workspaceWrite` and `readOnly` default to restricted unless `networkAccess` is true.
A restricted sandbox can report a DNS resolution error even when machine DNS works.
Do not repeat the same denied fetch or dependency installation, change machine DNS,
or grant network from the holder. Use the supported explicitly authorized managed-owner
route for orchestration and preparation, or report the denied participant operation.
Check transport, authentication and command exit separately; the profile is not proof
that a particular remote host is reachable.

**The participant shell and the holder approval are separate boundaries.** Two independent
Codex participants on codex-cli 0.146.0 had no successful apply_patch call, and direct
un-escalated shell writes to each worktree were refused. $TMPDIR and /tmp accepted temporary
writes; listen on 127.0.0.1 was refused separately. The ordinary git commit --allow-empty probe
also returned rc=128 at index.lock. Successful worktree and Git metadata writes used the escalated
exec_command route, including an independent generated git apply that exited 0 and the reversible
empty-commit/reset probe, which returned rc=0 for both operations. The result is measured for those
participants and version, not universal.

**On codex-cli 0.156.1 the plain shell writes the worktree.** Measured 2026-09-25 on one worker
lifted by this mechanism with `workspace-write`, in one paid turn, with no escalation: `test -w .`
returned 0, `touch` in the worktree root returned 0, `mkdir` under `$TMPDIR` returned 0, and
`git commit --allow-empty` returned 0 and made the commit. `listen` on 127.0.0.1 was still refused
with `EPERM`. An `apply_patch` inside the worktree was applied with no approval request at all. An
`apply_patch` into the worktree's parent raised `item/fileChange/requestApproval`, still with no
path, and the holder refused it as `carries no path to contain`; the file was not written. The
escalated route was not exercised, because no write failed. The 0.146.0 boundary above did not
recur on this binary; the new one is claimed for this one participant and no further.

A real lift prints a provenance line with the resolved CLI entry path, the executing Promptobus
package path and version from `import.meta.url`, the host version, the participant binary path, and
its version when known. The Codex session record keeps the same line as its first JSON field, and
the holder log starts with it; Cursor's persistent session record does too. The protocol's
existing `mechanismVersion` field remains the host writer version for mixed-version readers;
provenance uses separate package and host fields. An unresolved CLI path names its reason, so a
live measurement without an attributable header is not attributable. A header REBUILT from a
record that carries no package field reports `package=unresolved (…)`: the reconstruction never
substitutes the reading copy's own path, because a record written elsewhere would then be signed
by whoever read it. The package path is the only discriminator between a tree copy and an
installed one at the same version, so a check run from the tree does not demonstrate that the
field follows the executing copy — a second copy at another path has to name itself. These
fields identify the executing location and reported release, not exact code identity:
different revisions at the same path and version remain indistinguishable.

Same boundary as the neighbours: the rest of the mechanism does not import this
file — it takes the driver from the registry map.

A registry-home refusal propagates from `readSession` through activation, inspect and
stop. The `gone` outcome therefore means a named registry was read and contained no
record; it is never an alias for missing configuration.

Measured 2026-10-01 on codex-cli 0.158.0 in disposable stand `pb-teamlead-parity-gMo2Qj`: a trusted install root enabled project hooks. The control thread ran both SessionStart and Stop hooks (two marker lines), while the teamlead with the driver thread override ran neither (zero marker lines). Both completed a turn using the valid-frontmatter home skill and returned its proof token. `thread/start` reported the applied sandbox `{ "type": "dangerFullAccess" }`. The two model turns completed on `gpt-6-astra`; the command exited 0 and every process and stand was removed. [Protocol evidence](../../test/fixtures/codex-app-server/0.158.0/TeamleadIsolation-0.158.0-2026-10-01.json). This resolves the earlier hook, skill and applied-sandbox limits; it does not extend the participant matrix to narrower permission profiles.

Measured 2026-10-28 on installed codex-cli 0.164.0 in trusted disposable stand `/private/tmp/pb-GVII0y`. The control thread used `threadStartConfig({ role: "worker", effort: "high" })`; the teamlead used the same driver function with `role: "teamlead"`, which added `features.hooks=false`. The control recorded `SessionStart` and `Stop` markers and four `hook/*` notifications; the teamlead recorded neither. Both `thread/start` responses reported applied sandbox `{"type":"dangerFullAccess"}` and loaded `root-proof` from their isolated `CODEX_HOME/skills`; both `thread/read` responses returned the skill token. The inline command below exited 0, both app-server processes confirmed exit code 0 after the stop request, and the stand was removed. This direct-thread measurement does not test a new Promptobus lift or narrower permission profiles.

#### Reproduce the 0.164.0 teamlead comparison

Run this exact command from the package root with the installed Codex binary and an authenticated user home. It creates one disposable stand, runs the control and teamlead threads sequentially, then removes the stand:

```sh
node --input-type=module <<'NODE'
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { CodexRpc } from "./lib/codex-rpc.js";
import { codexInitParams, threadStartConfig } from "./lib/codex-session.js";
const stand = fs.mkdtempSync("/private/tmp/pb-");
const root = path.join(stand, "install");
const marker = path.join(stand, "hooks.marker");
const version = execFileSync("codex", ["--version"], { encoding: "utf8" }).trim();
fs.mkdirSync(path.join(root, ".codex"), { recursive: true });
execFileSync("git", ["init", "-q", root]);
fs.writeFileSync(path.join(root, ".codex", "config.toml"), "[features]\nhooks = true\n");
const hook = event => [{ hooks: [{ type: "command", command: `node -e 'require("fs").appendFileSync("${marker}","${event}\\n")'` }] }];
fs.writeFileSync(path.join(root, ".codex", "hooks.json"), JSON.stringify({ hooks: { SessionStart: hook("SessionStart"), Stop: hook("Stop") } }));
const lines = [];
async function measure(role) {
  const home = path.join(stand, role);
  const skill = path.join(home, "skills", "root-proof", "SKILL.md");
  fs.mkdirSync(path.dirname(skill), { recursive: true });
  fs.copyFileSync(path.join(os.homedir(), ".codex", "auth.json"), path.join(home, "auth.json"));
  fs.writeFileSync(path.join(home, "config.toml"), `[projects."${root}"]\ntrust_level = "trusted"\n`);
  fs.writeFileSync(skill, "---\nname: root-proof\ndescription: Proof of isolated Codex home skill loading.\n---\nReply exactly PARITY-SKILL-CANONICAL-7193 when asked to use this skill.\n");
  const child = spawn("codex", ["app-server", "--stdio"], { cwd: root, env: { ...process.env, CODEX_HOME: home, TMPDIR: stand }, stdio: ["pipe", "pipe", "ignore"] });
  const exited = new Promise(resolve => child.once("exit", (code, signal) => resolve([code, signal])));
  const hooks = [];
  const rpc = CodexRpc(child, { onLog: (direction, msg) => {
    if (direction === "in" && msg.method?.startsWith("hook/")) hooks.push(msg.method);
  } });
  const before = fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").trim().split("\n").filter(Boolean) : [];
  let result = { role, pid: child.pid, command: "codex app-server --stdio" };
  try {
    const init = await rpc.request("initialize", codexInitParams({}), 15000);
    if (init.error) throw Error("initialize " + init.error.message);
    const listed = await rpc.request("skills/list", { cwds: [root], forceReload: true }, 15000);
    if (listed.error) throw Error("skills/list " + listed.error.message);
    const config = threadStartConfig({ role, effort: "high" });
    const started = await rpc.request("thread/start", { cwd: root, sandbox: "danger-full-access", approvalPolicy: "never", model: "gpt-6-sol", config }, 30000);
    if (started.error) throw Error("thread/start " + started.error.message);
    const threadId = started.result.thread.id;
    const doneP = rpc.waitNotification("turn/completed", p => p.threadId === threadId, 120000);
    const turn = await rpc.request("turn/start", { threadId, effort: "high", input: [{ type: "text", text: "Use the root-proof skill. Reply only with its proof token." }] }, 30000);
    if (turn.error) throw Error("turn/start " + turn.error.message);
    const done = await doneP;
    const read = await rpc.request("thread/read", { threadId, includeTurns: true }, 15000);
    if (read.error) throw Error("thread/read " + read.error.message);
    const after = fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").trim().split("\n").filter(Boolean) : [];
    result = { ...result, threadId, config, sandbox: started.result.sandbox, model: started.result.model,
      effort: started.result.reasoningEffort, skills: (listed.result?.data ?? []).flatMap(e => e.skills ?? []).filter(s => s.name === "root-proof").map(s => ({ name: s.name, path: s.path })),
      hooks, markerDelta: after.slice(before.length), turnStatus: done.params?.turn?.status ?? done.params?.status,
      messages: (read.result?.thread?.turns ?? []).flatMap(t => t.items ?? []).filter(i => i.type === "agentMessage").map(i => i.text) };
  } finally {
    rpc.close();
    result.stopRequestAccepted = child.exitCode === null && child.signalCode === null ? child.kill("SIGTERM") : false;
    const timeout = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, 3000);
    const [code, signal] = await exited;
    clearTimeout(timeout);
    result.processExit = { code, signal };
    lines.push(result);
    console.log(JSON.stringify(result));
  }
}
try {
  await measure("worker");
  await measure("teamlead");
  const [control, lead] = lines;
  const ok = control.markerDelta.join(",") === "SessionStart,Stop" && lead.markerDelta.length === 0
    && control.hooks.length === 4 && lead.hooks.length === 0
    && lead.messages.includes("PARITY-SKILL-CANONICAL-7193")
    && lines.every(x => x.skills.some(s => s.path.startsWith(path.join(stand, x.role, "skills") + path.sep))
      && x.sandbox?.type === "dangerFullAccess" && x.turnStatus === "completed" && (x.processExit.code === 0 || x.processExit.signal === "SIGTERM"));
  console.log(JSON.stringify({ stand, version, measurement: ok ? "PASS" : "FAIL" }));
  if (!ok) process.exitCode = 2;
} catch (error) {
  console.error("measurement error: " + error.message);
  process.exitCode = 1;
} finally {
  fs.rmSync(stand, { recursive: true, force: true });
  console.log("standRemoved=" + !fs.existsSync(stand));
}
NODE
```

The command exited 0. These are its decisive output lines, followed by `standRemoved=true`:

```json
{"role":"worker","pid":10534,"command":"codex app-server --stdio","threadId":"01a181b7-d110-7c10-a28e-4cb75eca3df1","config":{"bypass_hook_trust":true,"model_reasoning_effort":"high"},"sandbox":{"type":"dangerFullAccess"},"model":"gpt-6-sol","effort":"high","skills":[{"name":"root-proof","path":"/private/tmp/pb-GVII0y/worker/skills/root-proof/SKILL.md"}],"hooks":["hook/started","hook/completed","hook/started","hook/completed"],"markerDelta":["SessionStart","Stop"],"turnStatus":"completed","messages":["I’m using the root-proof skill.","PARITY-SKILL-CANONICAL-7193"],"stopRequestAccepted":true,"processExit":{"code":0,"signal":null}}
{"role":"teamlead","pid":10712,"command":"codex app-server --stdio","threadId":"01a181b7-f8cf-71d1-906c-9b65d18bad04","config":{"bypass_hook_trust":true,"features.hooks":false,"model_reasoning_effort":"high"},"sandbox":{"type":"dangerFullAccess"},"model":"gpt-6-sol","effort":"high","skills":[{"name":"root-proof","path":"/private/tmp/pb-GVII0y/teamlead/skills/root-proof/SKILL.md"}],"hooks":[],"markerDelta":[],"turnStatus":"completed","messages":["I’m reading the root-proof skill to get its proof token.","PARITY-SKILL-CANONICAL-7193"],"stopRequestAccepted":true,"processExit":{"code":0,"signal":null}}
{"stand":"/private/tmp/pb-GVII0y","version":"codex-cli 0.164.0","measurement":"PASS"}
```

#### The two `mcp_servers` transports, and the field that kills the config load

The workspace MCP set is written into the `[mcp_servers]` tables of the participant home's
`config.toml`, and Codex has two transports whose fields do not overlap:
`streamable_http` knows `url`, `http_headers`, `bearer_token_env_var` and `env_http_headers`; `stdio` knows
`command`, `args`, `env` and `cwd`. A foreign field is not ignored — it kills the config
load entirely and the participant does not lift at all, with the reply _"failed to load
configuration: args is not supported for streamable_http in `mcp_servers.<name>`"_.
Measured on codex-cli 0.146.0 with `thread/start` into an isolated `CODEX_HOME`: `{args,
env}` on top of a url-server produced exactly that refusal, `{url, http_headers}` lifted the
thread. An unknown transport — Claude Code's `sse` has no Codex counterpart — is not emitted
at all, because a record with neither `url` nor `command` is an unbuildable half.

The converter copies literal `headers` (or native `http_headers`) into `http_headers`,
preserves `bearer_token_env_var` and copies the `env_http_headers` map. Environment names
stay literal references: preparing the launch does not read their secret values.
`disabled_tools` and the consumer namespace prefix survive the same conversion into the
private home's TOML, which app-server reads at `thread/start`.

The isolated home removed the NAME collision the key prefix was first introduced against:
there is no personal set left to merge with, so the entries have one source and one shape.
The prefix stays for the other thing it does, which the home does not replace — the tool
name the participant is told is derived from the config key (§ Consumer identity inside a
harness in [02-host](02-host.md)).

`ThreadStartParams.config` is built by `threadStartConfig`: it always sets
`bypass_hook_trust = true` for app-server hook trust, adds
`model_reasoning_effort` when the lift names an effort, and sets
`features.hooks = false` on Codex install-root roles (teamlead, reporter and orchestrator). Admission itself
depends on the registered driver’s role and managed HTTP operations independently of that branch
([03-cli § Spawn](03-cli.md#spawn)). The MCP set remains in the home, not in
this request. Measured on codex-cli 0.146.0
without a paid turn, the thread echoed the asked effort as
`ThreadStartResponse.reasoningEffort`; the first `turn/start` sends effort as
well, and that value persists across later wakes. Worker and reviewer turns
use `turn/start` so bus tools stay on the participant thread; `review/start`
was an observed mailbox stall and is unused.

#### The holder's record watch

The parent publishes `holderPid` under the same per-session launch lock as the holder's
receipt metadata. It revalidates the launch inside that lock, preserving concurrently
published fields and refusing to update a replacement launch.

The holder outlives the command that started it — that is the point of it — but it must not
outlive its own SESSION, and nothing else can reap it: `stop` and the suite stands both reap
from a cleanup hook, and the take-down that leaks is the one no hook reaches. The suite
runner takes a file down with `SIGKILL` at a file timeout and on Ctrl-C; a run on 2026-09-04
left twelve holder processes alive into the next day, each holding a session file in a
directory that no longer existed.

The record IS the session: `dropSession` removes it on stop, and so does whoever removes the
tree it lives in, so gone means there is nothing left to hold. The watch checks record
presence and the original launch identity: a replacement record cannot authorize the old
holder. Records without a launch nonce keep their legacy presence check. The
app-server is killed FIRST and the exit is immediate, because the child's own exit handler
writes to the holder log and that write would recreate the tree that was just removed. The
interval is `unref`ed, so the watch is never the reason the process is alive.

The holder log follows the same rule from the other side: it does NOT create its directory.
The sessions directory is written before the holder starts, and by the time it is missing the
run that owned it is gone — recreating it would resurrect the tree the holder is about to die
with. The window is real: the app-server's stderr and the protocol notifications both log,
and either can arrive inside the five seconds between the tree going and the record watch
firing. A write with nowhere to go is dropped, because this is diagnostics and the holder
must not fall over its own log.

### Codex protocol versions

Codex lift output does not estimate the current time, tokens or extra model turns
per bus call. Older launch output carried a historical estimate, not a measurement
of the installed binary.

The committed contract covers codex-cli 0.158.0, the minimum, and 0.174.0, the selected
version. Each version has 52 consumed schemas with the local definition closure.
The [0.174.0 contract](../../test/fixtures/codex-app-server/0.174.0/README.md) was generated from the installed binary on 2026-12-06;
the minimum was derived from its historical full capture. [Live measurements](../../test/fixtures/codex-app-server/0.164.0/README.md)
retain the binary version and date. The previous 0.166.0 consumed capture remains historical.
Full historical captures remain in Git history.

The current contract removes detached review delivery; the finite `inline` review
witness remains valid. Generic holder RPC forwarding does not certify arbitrary
review parameters or establish native workflow readiness.

The 0.167.2 approval kind is exactly `command`, `writeStdin` or `humanCommand`.
The last is a fresh human decision checkpoint, as specified by the
[tagged upstream contract](https://github.com/openai/codex/blob/ce21072c90d32c40af7a55b60b2fb35c84a43a6a/codex-rs/app-server/README.md#managed-human-command-checkpoints-experimental).
The holder omits `requiredHumanApproval` from initialize capabilities and refuses
`humanCommand` before network, containment and role dispatch. Unknown or malformed
explicit kinds also refuse. An omitted kind retains the older `command` default;
`command` and `writeStdin` retain the existing network, containment and reviewer
restrictions. A refusal sends only `decline`, never a session or persistent grant.
The capture also permits audio input by `fileId` or `url`; this adds no holder input feature.
Selected-profile ordinary workflow qualification and available-subscription
measurements on 0.174.0 remain unmeasured.

Native harness version labels are telemetry. The local schema gate validates the committed
contract before any installed-binary skip, then performs bounded no-model schema generation,
extracts the consumed contract and compares it with the committed version. It validates 16 request methods and their
params, 16 response shapes and consumed fields, four notification shapes, actual holder approval
replies, malformed-witness refusals and the explicit server-request security inventory.
Unrelated additive client methods outside the contract do not change that comparison.
Missing or incompatible consumed fields and new server approval methods require review. The generator has a
20-second timeout and a 2 MiB output budget. Missing Codex reports installed comparison `notRun`;
command failure, timeout and malformed output fail. A new label alone does not demand a recapture.

`ThreadStartParams.config` accepts additional properties. Schema parity checks the envelope,
not its keys. The [0.170.0 isolated config measurement](../../test/fixtures/codex-app-server/0.170.0/participant-config.md)
separates TOML parsing, thread reply fields and observed tool enforcement. In particular,
`codex mcp list --json` does not exercise `thread/start`, hooks or skill suppression.
The holder matches the canonical skill directory by its configured and physical paths;
Codex can return the physical path even when the lift used a directory alias.

`PROVEN_CODEX_VERSION` selects the committed contract, not a native admission floor. Generic
caller-supplied holder RPC remains untyped; `currentTime/read` is a documented extension absent
from ServerRequest. Native evidence is version-scoped.
[Live 0.164.0 measurements](../../test/fixtures/codex-app-server/0.164.0/README.md)
record completed worker, reviewer and approver turns on `gpt-6-sol`: each holder journal
named successful SessionStart and Stop hooks from the intended file before `turn/completed`.
The approver was lifted in its own worktree after a reviewer result, then stopped; this
measures lift and hook delivery, not an acceptance commit. A no-model MCP child probe
received only generic environment names and one explicitly configured marker, without
the five tested parent identity variables. A separate `gpt-reserve` turn completed after
the model appeared only under `model/list` with `includeHidden: true`. The notification
payload included `rateLimits.primary.windowDurationMins`; the missing-method fallback
was not exercised on this binary.
[Native 0.159.2 evidence](../../test/fixtures/codex-app-server/0.159.2/README.md)
retains its own measured version, including the trusted-root hook control, canonical
worker/reviewer skills, and reporter MCP reads. The unrouted default `gpt-6-astra`
was tested with subscription credentials on 0.158.0 and 0.159.2. Historical 0.156.1
MCP and token-usage records keep their original version and date.

### Codex mock response contracts

The mock app-server emits complete native response shapes for initialize, model/list,
skills/list, thread/start, thread/resume, thread/read, turn/start, turn/steer and
review/start. Its internal thread store remains a test fixture; emitted threads have
tagged status, native required metadata, and turns with item IDs. The response test
validates 38 actual positive outputs against the complete 0.159.2, 0.160.0, 0.162.1, 0.163.0 and 0.164.0
captures, including default, credits, flat and spend-control quota responses. Omitted
or null thread/start cwd defaults once to the mock process working directory and
persists through thread/read, thread/resume and thread/list responses. Reset-credit
IDs are synthetic fixture identifiers required by these captured response schemas;
the historical 0.146.0 shape comment retains its measured version. The two quota error
branches remain explicit checks. Fault-injection branches retain their separate contracts.
This is mock schema validation, not a native model-turn measurement.

### Codex holder shutdown

The [mixed shutdown test](../../test/live-mixed-stand.test.mjs) checks the
reviewer's launch and thread IDs in the saved receipts. It holds Cursor
preflight until Codex requests shutdown. A separate run hangs the Cursor
stop command for 60 seconds and checks the existing ten-second test bound,
including the time to stop the owned service.

Stop closes admission to new model turns and approvals, settles in-flight turn requests,
and waits for already-observed active commands to complete naturally before interrupting
remaining nonempty active-turn IDs. An active command that exceeds the deadline remains
unresolved without an interrupt that would abort its output readers. This is bounded
natural completion, not a forced cancellation guarantee. A late accepted response remains accounted;
a completion received before its response does not resurrect a completed reservation.
Thread-scoped notifications are filtered after thread identity is bound; startup hooks
coalesced with the `thread/start` response remain visible before that binding completes.
The driver, holder interrupt requests, terminal-event wait and holder-exit wait share one
deadline, bounded by ten seconds. An interrupt ACK is not terminal proof. Refusal, timeout,
unknown turn identity, broken output and receipt write failure return `ok: false`,
`attempted: true`, `stopped: false`; the record and participant home remain recoverable.
Repeated unresolved Stop does not resend an interrupt whose outcome was already consumed.

A managed Codex orchestrator can request its own Stop through the ordinary owner gate.
After confirmation, the private workspace service owner can close the stopped
task with `service close-task --task <id>` without taking its mailbox identity.
Close stopped child tasks before their root, then call `service stop`; the
[service closure order](03-cli.md#shared-service) retains native terminal proof
and limits this route to native Codex tasks. Ordinary mailbox-owner `done` remains
unchanged.
For a child, its sessionless root route requires the matching parent/child native
binding and the current parent's confirmed Stop. A live or unresolved parent,
changed generation or malformed routing record still refuses child closure.
The self-Stop command returns after the holder accepts the request and reports completion as pending.
The holder waits for every actual command outcome, including the requesting command, before
interrupting the turn. A bounded finalizer waits for the holder and app-server to exit,
then validates the matching retained receipt and launch before retiring the session record.
It does not send another shutdown. A failed finalizer leaves the record for diagnosis; its
log is beside the session record as `<session-key>.self-stop-<launch-hash>.log`.
Acceptance is not Stop confirmation; inspect the retained participant proof and session
status from another authorized session. External Stop remains synchronous. `Driver.stopSelf(ref)` is optional:
the Codex implementation returns a deferred result for this owner path. A driver without
that method refuses the deferred request; the acknowledgement does not establish `stopped`.

The holder appends selected `commandExecution` start/completion, output deltas and terminal
turn events to private, fsynced JSONL under the explicit Codex state home's
`receipts/<session-key>/<launch-key>.jsonl`. `commandReceiptFile` on the record names it.
This location is outside the disposable participant `CODEX_HOME`. Each launch has an
exclusive receipt file; a duplicate writer or malformed command identity fails closed.
An executed command needs `completed` or `failed` and an actual nonnegative integer exit
code. Null or synthetic negative exits remain unresolved, including after
`backgroundTerminals/terminate` acknowledges or `backgroundTerminals/list` is empty.
A terminal turn with a pending background command does not permit shutdown.

An explicit `declined` completion can instead prove that a command never started.
It must match one `inProgress` start by item, thread, known turn, command and cwd, with
explicit null process and exit fields in both events, no output deltas and no
nonempty aggregate output. Missing, conflicting or repeated evidence stays unresolved.
The retained outcome remains `declined` with a null exit; it proves no command or test
execution. Receipt replay applies the same checks. Codex CLI 0.164.0's generated schema
includes `declined`; other unknown statuses do not establish a non-start outcome.

Only after terminal turn/command accounting does the holder close app-server stdin and
await its `close` event, including output closure and exit zero, then persist
`stop/confirmed`. The holder exits after its response; the driver confirms holder absence
and retires only the same launch with `stopConfirmed`. Stop sends no cached-PID signal
fallback and absence of a record sweeps no other participant home. `EPERM` from a process
observation remains alive. A genuine nonzero command exit can be terminal for Stop while
remaining a failed command/test outcome.

One failed audit permits graceful resource cleanup without successful Stop: the
experimental raw parser's unsupported single-call code envelope refusal. The holder
requires a settled turn request, an explicitly idle thread with a known terminal turn,
no active turn, pending command, original tool result, server request or in-flight RPC,
and the current launch. Each refused envelope must bind to that thread and terminal
turn through a nonempty, unique call ID that does not collide with a recorded call.
Only those identity fields are retained; the refused code body stays unrecorded.
The holder fsyncs a same-launch `failedStopCleanup` record before
closing app-server stdin and again after observed app-server output closure and exit.
The projection retains the audit error, terminal lifecycle snapshot, actual `appClose`
and `holderExitRequested`; it does not certify descendants or prove holder absence.
The holder then exits with failure. Stop still returns `ok: false`, `stopped: false`;
the original receipt ledger stays failed, no `stop/confirmed` is written, and the record
and private home remain. Native done and recovery still refuse this launch. Unknown
turn identities, pending work, broken streams and other audit errors do not take this
cleanup path. Record persistence failure retains the holder rather than authorizing exit.
Any additional ledger, lifecycle, output or persistence integrity failure permanently
disables this exception, while the first audit error remains unchanged.

The holder checks the shared deadline again after app-server close and after confirmation
persistence. A confirmation that cannot finish within that allowance is followed by an
unresolved record. Recovery validates the request's thread, finite ten-second-bounded
deadline and timestamps through confirmation; late app-server close or confirmation
cannot authorize retirement on a later call. Old confirmations without this deadline
binding remain unresolved rather than being upgraded into timely proof.

For a task-bound launch, retirement also preserves a nonsecret, digest-bound
`metadata.nativeStop` reference on the matching participant before removing the
session record. The actual thread, launch and task/address identities
must agree; missing or mismatched evidence prevents native CLI close or recovery.
The reserved `metadata.nativeLaunchId` is the driver's actual launch ID; mailbox
assignment changes do not replace it. A failed launch's binding undo preserves a
newer launch or a retained Stop reference under the task lock.

A Codex teamlead shares one launch between the child orchestrator and the parent
teamlead address. Stop verifies the reciprocal task link, unique teamlead address,
harness, modes, child owner, thread, session reference and any existing launch IDs
under parent, child and session locks, in that order. The child retains the original
receipt identity. The parent retains that same proof with `alias: {task, address}`
for its own seat; it does not invent a receipt for the parent task. Both references
must be published before the shared registry entry can be retired. A write failure,
including an exception after publication, keeps that entry for a repeat Stop that
revalidates the current pair. A newer binding or changed prior proof refuses recovery.
The lock waits consume the current Stop deadline.

Parent close and piece sweep validate the alias against the current child owner and
identical child proof before cleanup. The existing parent task lock stays held while
the guard takes the child and session locks; an asynchronous sweep does not retake
its own parent lock synchronously. A copied child proof without that alias is not
parent terminal evidence. The parent alias owns no additional private home, so its
driver cleanup removes none; the shared launch's owned home retires with Stop.
The same hook deliberately skips native-home removal for freshly dead abandonment
and an exact never-invoked generation. Public terminal/dead/alias guards precede
these dispositions. Allowed task-local sidecars and merged worktrees can still be
cleaned; a false hook result is neither a new native Stop nor a refusal of those
local removals. An abandoned native primary/home remains retained, and missing
registry state alone never establishes a never-invoked generation.

A same-slug native teamlead relift validates the previous terminal proof before
reserving a new launch. Both seats retain that proof and record
`nativePendingLaunchId` until the driver supplies the new thread. Pending dispatch
blocks close and another relift; an unknown invoked outcome retains the reservation.
A known failure before driver invocation releases only unchanged owned reservations.
The durable rebind intent records both previous seats and the actual new launch ID.
Publication replaces generation-specific fields on both seats, without inheriting
`nativeStop` from the previous launch. Recovery holds parent then child locks and
accepts only the reserved old or intended new generation. A newer binding refuses
replay; a completed Stop of the new generation retains its proof. Previous receipt
files remain unchanged.

Re-review checks that same launch under the task lock before publishing its diff,
assignment and snapshot. Prelaunch bind, legacy handshake and failed-bind undo
cannot replace a current native binding or retained Stop with a stale legacy plan.

Native worker, reviewer and reporter recovery share that guard. Piece cleanup
checks the same proof before its first destructive step; process absence alone
does not license deleting the private home. A known never-invoked reservation
keeps its worktree and mail and permits retry or close; its private-home sweep
removes nothing. Managed root `lead --resume` and `prepareRootLaunch` still use
their separate PID-based recovery contract. Managed root lead requires explicit
full access and is outside the restricted attached-controller profile here; these
changes do not certify that route as terminally safe.
Model input rechecks launch ownership and persistent `stopping` after the auth check,
under the existing launch transition lock through synchronous RPC enqueue.

A response near the deadline may leave a confirmed record after holder exit. A later
Stop can retire it without a socket only after validating its pinned receipt path,
complete row sequence, same launch/thread/holder/app identities, terminal commands and
app-server close, and observing both original process IDs absent. Missing, foreign or
incomplete evidence remains unresolved; an alive or permission-denied PID is never
signalled as a recovery shortcut. Retirement's transition-lock wait uses only the remaining
Stop allowance, and lock refusal returns a structured nonpassing result with state retained.
After synchronous proof parsing/replay the driver checks the current call's remaining
deadline, then checks again after digest-bound task proof retention before removing the record.
A timely old confirmation cannot authorize
knowingly late retirement under a new, shorter Stop allowance.

These are selected lifecycle receipts, not fabricated original native tool receipts or
a claim that upstream delivered complete original streams. An externally interrupted
model command that loses its final item/exit remains unresolved. The inspected upstream
model-terminal termination route can abort output readers; this Stop does not replace it
with standalone command execution, a controller model turn or broader permissions.
Successful forced termination with complete final command streams still requires a
native API that preserves readers and reports actual exit/output closure. Source fixtures
establish this implementation's accounting rules, not that missing live capability.

For a bounded fresh-thread experiment, `PROMPTOBUS_CODEX_RAW_TOOL_RECEIPTS=1` opts into
`thread/start.experimentalRawEvents`. It refuses resume rather than assuming the flag
exists there. This uses the pinned 0.163.0 [experimental internal field](https://github.com/openai/codex/blob/83086188ae0614bd882818ff1aa23f3194962012/codex-rs/app-server-protocol/src/protocol/v2/thread.rs#L158)
and [actual response-item notification](https://github.com/openai/codex/blob/83086188ae0614bd882818ff1aa23f3194962012/codex-rs/app-server/src/bespoke_event_handling.rs#L1159);
it is not a stable protocol compatibility claim. No binary, sandbox or permission change
is implied. Default sessions keep lifecycle-only capture.

The opt-in filters before payload persistence: direct `exec_command`/`write_stdin` calls,
or code-mode `exec` envelopes containing one literal `text(await tools.NAME({...}));`
call, and their matching actual outputs. Code is never evaluated. Literal non-command
calls are omitted, as are reasoning, auth and foreign-thread notifications. Unsupported
code shapes fail closed; only the fixed metadata-only Promptobus discovery expression
used by this experiment is also recognized without persistence. This is a constrained
capture profile, not a general JavaScript analyzer or a count of arbitrary inner calls.

Selected received notifications are fsynced in the same launch receipt file before
interruption and private-home removal. Their JSON values are retained; upstream removes
execution metadata and may transform media, so these are not rollout-byte copies.
Direct original output uses the producer's text header before the first `Output:`
delimiter; stdout cannot override its exit or session. Each command needs a direct raw
`function_call.call_id` matching the lifecycle `itemId`, the same turn and independently proven cwd,
and a matching actual final exit. Requested command text and displayed shell argv remain
separate evidence; neither same-turn membership nor command-string normalization supplies
an identity edge. A running exec binds its returned session to that original call and
lifecycle `processId`. Direct poll inputs/outputs have their own call IDs and capture the
owning exec at input time. A genuine final poll, including empty stdout, finalizes only
that lifetime; a delayed result cannot finalize or remove a newer use of the same session.
A custom code-mode poll remains unresolved even after another direct poll succeeds.
A foreign returned session
is retained as failed evidence and is never adopted. Missing or reused original pairs,
unknown output and mismatched lifecycle process identity remain unresolved in memory and
when replaying a retained confirmation. Nonzero exits remain valid terminal Stop evidence
while remaining failed command/test outcomes.

For implicit cwd the experimental holder supports only a fixed single-local profile.
Before child spawn it requires an actual private directory pinned by CODEX_HOME, rejects
any inherited CODEX_EXEC_SERVER_URL or CODEX_EXEC_SERVER_NOISE_REGISTRY_URL,
CODEX_EXEC_SERVER_NOISE_ENVIRONMENT_ID, CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN or
CODEX_EXEC_SERVER_NOISE_CHATGPT_ACCOUNT_ID key (even empty), and requires known absence
of that home's environments.toml. Existing files, directories, symlinks and unreadable
or unproved paths refuse admission without logging selector values. With these inputs
absent the pinned [environment manager](https://github.com/openai/codex/blob/83086188ae0614bd882818ff1aa23f3194962012/codex-rs/exec-server/src/environment.rs#L191-L216)
uses its [local-only fallback](https://github.com/openai/codex/blob/83086188ae0614bd882818ff1aa23f3194962012/codex-rs/exec-server/src/environment_provider.rs#L60-L102).
The requested stable_environment_tools=false controls advertisement; it is not executor proof.
The holder also requires accepted thread/start.cwd to equal the immutable absolute launch
cwd, and records the accepted thread and each
actual `turn/start` ID in the same receipt. Raw calls arriving before the turn response
remain unresolved until that exact ID is accepted. The default is never copied from a
command lifecycle item. Missing, JSON null and exactly empty workdir use that proven
default; whitespace is not trimmed. This follows pinned [exec default resolution](https://github.com/openai/codex/blob/83086188ae0614bd882818ff1aa23f3194962012/codex-rs/core/src/tools/handlers/unified_exec/exec_command.rs#L185-L200).
Absolute explicit workdir remains strict. Relative paths, nonlocal URIs and explicit
environment IDs are unsupported; JSON null environment ID uses the primary default.

Ordinary owner-mail turns may inherit this proof. Before forwarding a turn override,
steer/review, resume, settings/environment mutation or any other generic RPC, the holder
permanently invalidates implicit proof for the launch. The narrow supported turn input
contains only threadId, input and effort. Invalidation also withdraws earlier implicit
bindings conservatively; explicit bindings remain strict. Replay validates the same
launch/thread/turn evidence and preserves cwd provenance, including launch cwd in the
retained `nativeStop` reference. Historical receipts lacking this proof stay unresolved.
These fixtures establish source behavior; they do not retrofit a prior native Stop result.

Code-mode `exec` envelopes are provenance only: nested exec gets a fresh child call ID,
and the raw notification strips the metadata that could expose that relation. Even one
literal inner call with matching parameters cannot provide the direct identity proof.
Such command capture remains unresolved; arbitrary discovery/batch code also fails closed.
The same explicit opt-in writes the pinned
[`[features.code_mode] direct_only_tool_namespaces = ["functions"]`](https://github.com/openai/codex/blob/83086188ae0614bd882818ff1aa23f3194962012/codex-rs/features/src/feature_configs.rs#L53-L60)
into that participant's generated private `config.toml` before app-server starts.
This exposes the eligible whole `functions` namespace directly
and omits it from nested code-mode tools, even for a CodeModeOnly model. It changes tool
presentation, not sandbox/approval/network authority, and is never applied globally.
Configuration alone is not effective-runtime proof: actual direct call/output shapes must
be observed. Ordinary code-mode remains unsupported for authoritative Stop receipts.
The original-receipt wait shares the existing Stop deadline, and recovery replays the
retained selection/outcomes before accepting the confirmation. Retiring a launch copies
its actual `rawToolReceipts` flag into the task's `nativeStop` proof; `done` and recovery
must still validate that selection against the same launch receipt after the session
record is removed. Omitting or changing a strict selection refuses both operations.
Actorless fixtures do
not prove actual native delivery, persistence ordering or forced cancellation.

The live Codex check latches cancellation before awaiting its abort stop. An already
pending normal stop retains its owned reference but cannot remove the sandbox or
resume normal reporting when it returns. Abort cleanup samples the owned stream
before the exit hook removes its sandbox; see [live harness scenarios](../guides/contributing.md#live-harness-scenarios).

### Writable Git metadata

For a writable pipeline step of kind `edits-tree` or `writes-main-tree`, the driver resolves `git rev-parse --absolute-git-dir`
and `--git-common-dir` after the worktree exists and adds those exact real paths to its
sandbox roots. Codex otherwise protects Git metadata inside a writable worktree, so a
commit or squash can fail on `ORIG_HEAD.lock`. The kind comes from the validated
pipeline declaration, so a custom worker name such as `builder` receives the same
grant as `worker`. Read-only participants receive no Git
metadata write roots. This does not change the permission profile to full access.

Measured 2026-10-01 on codex-cli 0.159.2, public `spawn` and `approverLift` completed
native model turns in the default `workspace-write` profile. The worker committed only
its assigned change, ran a 1/1 gate and a failing/restored mutation, sent gate and handover
artifacts, and left main unchanged. The approver committed the squash, ran its 1/1 gate,
and fast-forwarded main through the keyed publication lease. Both returned `result` and
exited 0; owner auth and config were unchanged. The narrower read-only approver refused
a native file edit and exposed no classified project MCP write tool. This Git write
measurement covers 0.159.2; it is not a new native Git measurement on 0.158.0.
[Curated evidence](../../test/fixtures/codex-app-server/0.159.2/GitMetadataWrite-0.159.2-2026-10-01.json).

### `OPENCODE` — opencode harness driver — the fourth production bus driver

Source: `lib/driver-opencode.ts`, `OPENCODE`. Availability: `lib/model-routing/adapter-opencode.ts`.
The probe reads `opencode --version`, `opencode models`, and `opencode stats` for a local-estimate quota. A model list that is not read is `unknown`, and the previous windows stay. It does not start a session. The quota contract is [03-cli § OpenCode](03-cli.md#opencode-what-its-adapter-asks).
Registry: the harness session registry (`harnessStateHome('opencode')`), ref → record path.
An opencode session carries no CLI owner identity (`identityVar: null`).

**Stall recovery.** Status and the warden ask the OpenCode driver's `stallRoute` for
recovery instructions. For `gone` or `stale`, nobody can be woken: delivered work needs no
recovery; otherwise repeat the original lift with `--harness opencode`. For `wake-taken`,
check the session record and the holder log beside it; the bound session restores its
contact point on its next bus call. Other stalls direct you to the same record and log.
A follow-up prompt runs when the session is idle; a running turn holds queued mail until
it ends. The route does not offer an interactive attach or resume a session itself.
The deterministic driver/status/warden regression is
`node test/promptobus-opencode-stall-route.test.mjs`.

**What opencode does differently.** A participant is a `serve` holder of its own — one port,
one config, one password — plus a session in it. There is no messaging socket, so wake is a
follow-up prompt on an idle session: the contact point is the record path, handed over by the
participant's first bus call — the record names the session, so no caller names it explicitly.
Wake posts only after HTTP 200 returns a nonempty message array, either directly or in
`data`, whose newest message is `type: idle`. HTTP errors, rejected requests, malformed
responses and empty lists return `ok: false` without posting; busy turns also refuse, and
the warden retries. `node test/promptobus-opencode-wake-state.test.mjs` measures both array
envelopes and the refusal paths with stub HTTP responses. `checkWake` smokes the channel
without spending a turn. The record carries home, task and address, and the
MCP identity check proves the caller against them; the teamlead lift binds the same pointer
through its home. `inspect` and `stop` arrive ref-only and resolve the record through
the registry — the teamlead's `orchestrator` slot has no file stem of its own, so the record
path falls back to the lift ref; `sweepParticipant` reaps registry records matching both task and
participant address, record, log and entry together. An unnamed participant removes nothing.
The selected ref and native id must still match the listed generation before any
native work; a stale selection retains the replacement. Empty-record Stop also
rereads its registry entry under the lock before removing it.
Single-participant `sweep` awaits the cleanup hook under the journal lock before removing
participant files or reporting completion; a rejected hook refuses and retains those files
and the worktree. The installed OpenCode hook borrows only the exact held home/task lock;
`done` supplies its exact private home/task scope without borrowing a lock; direct cleanup
calls acquire it themselves. An empty scan returns zero only after the selected registry
entry and exact primary are both absent, using the legacy worker path when no journal
pointer exists. Present, unreadable or mismatched files retain evidence and throw.
Replacement or unknown cleanup throws rather
than returning a successful zero count that would let the caller delete retained evidence.
`done` awaits cleanup for each dead participant of a closed task. Live or unknown participants
with a cleanup hook keep the sweep pending, even without a worktree; a later `done` reaps them
after their sessions are gone. A failed hook also keeps cleanup pending: the task stays closed,
but its worktree, secrets and journal are excluded from further deletion and retention in
that pass, and `worktreesSwept` is not set. The lift starts `serve --port 0`, reads the listening
port off the holder log, waits for an answered session list, creates a session by title and
posts the first turn. The measured holder API (basic auth `opencode:<password>`):
`GET /api/session`, `POST /api/session` (`{"title"}`), `POST /api/session/:id/prompt`
(`{"text"}` — the turn runs async), `GET /api/session/:id/message?limit=N` (a trailing `idle`
outcome ends the wait), `GET /api/session/:id/permission`, `POST /api/session/:id/permission/:id/reply`
(`{"decision":"once"}`), `DELETE /api/session/:id`. The prompt names no model — the turn runs
on the config `model` default, which the plan writes. Auth failures fail the lift loudly; no
login verdict is probed. The record lands before the first holder call (pid first, then url,
then session id and the declared roots), so a crash past lift keeps a handle `stop` reaps by; a failed lift
attempts credential revocation once and retires record, log and registry entry only after
confirmed owned holder exit. Unknown revocation, exit or ownership retains references and
preserves the original failure together with cleanup errors, including rejected session
creation or first-prompt HTTP requests. The next
attempt opens a fresh log. The deterministic stub-holder check is
`node test/promptobus-opencode-lift-failure.test.mjs`. The bound lift
points the bus MCP entry and the holder env at the session record. Reviewer and approver
lift on the same holder with the deny map in config. No loop-guard hook is
installed (the holder takes no settings file) — scope enforcement is prompt rules plus the
permission map; a plugin hook cannot carry it either — measured 2026-10-06 on 2.0.20: a marker
plugin loads under `run` but never under `serve`, from neither the custom nor the project plugin
dir, so the serve-mode holder has no hook channel at all (deferred until serve loads plugins).

**Live proof.** 2026-10-06, opencode 2.0.20 ([worker fixture](../../test/fixtures/opencode-refonly-stop.json),
[teamlead transcript](../../test/fixtures/opencode-teamlead-proof.json)): a worker lift answered its
prompt on the owner's model and idled; ref-only `stop` deleted the service-side session and
emptied workers dir and registry. A reviewer lift could not write (no file created); a
follow-up prompt on its idle session was taken. A teamlead lift ([proof](../../test/fixtures/opencode-teamlead-proof.json))
sent status and result by the clean bus route and handed over its contact point; an idle wake
goes through the record path. Two holder behaviors were measured on the way: the turn model comes from the config
`model` default (create/prompt model keys are ignored). A path outside the session directory,
including a symlinked cwd, raises `external_directory`; the resource is that directory with `/*`.
OpenCode 2.0.20 types that key as an action or a pattern-to-action map, so the plan grants the
declared roots there. The lift still polls `GET /api/session/:id/permission` for 4 seconds after
the prompt returns 200.
An ask whose action is `external_directory` and whose every resource is the session cwd, an
`addDirs` entry, or a directory inside one of them, is answered with `{"decision":"once"}`.
A filesystem root is not a declared root, so it is neither granted nor answered. A wider
pattern, a different action, or an ask still listed after the reply fails the lift.
The failure names the action and the resource. `viewOf` reports that list as
`permission ask pending`. A busy session with an empty permission list stays `turn running`.
`inspect` replies for those roots when the warden takes a snapshot, at the start and then
every `WARDEN_BEAT_SEC` (30 seconds). The one-second supervisor tick reuses that snapshot,
and a knock re-inspects only the address just knocked. An ask that arrives during the
4-second lift poll is answered there; a later ask waits for the next beat.
Lifts still use real paths.
The stub holder for this route is `node test/promptobus-opencode-permission.test.mjs`.

Config travels by environment, not by worktree writes: the plan emits one opencode.json beside
the task record (`OPENCODE_CONFIG`) with the MCP set (`url` entries as remote servers, `command`
entries as local ones), the `model` default and the permission map (bus deny names in opencode
lowercase spelling, plus an `external_directory` allow for the session directory and each
`addDirs` entry at `<root>/*` and `<root>/**`; a filesystem root is omitted), and the skills canon through
`OPENCODE_CONFIG_DIR`. `launchDirs` is empty. Promptobus owns that launch file; it is not a project
config file.
Proven OpenCode 2.0.20 reads MCP servers from `mcp.servers` in both `OPENCODE_CONFIG` and
`OPENCODE_CONFIG_CONTENT`. A flat `mcp` map is the old V1 shape and is not the confirmed format.
A positive `tool_timeout_sec` rounds to the nearest millisecond and is kept only when that count
divided by 1000 is the original number. `1.001` becomes `1001`. Zero and a value that does not
round-trip are refused before a config is written.
A document whose version or shape is neither confirmed V2 nor flat V1 has undefined compatibility.
The launch resolves the binary once and passes that absolute path to `--version` and to the holder.
That path stays the launch path when it is a symlink. The owned serve image is the canonical target file and the version of that file.
It warns when that version is not proven 2.0.20 or cannot be read. The full token is kept, so `2.0.20-rc.1` is not proven `2.0.20`.
The warning does not change the written `mcp.servers` form.
Version qualification of the published 2.0.20 client is that `--version` under a private XDG
layout and the SHA-256 of the binary. Source-identical verification against Git commit `84c9be93` is not run: the npm metadata for `@opencode/cli@2.0.20` and
`@opencode/cli-darwin-arm64@2.0.20` carries no `gitHead`.
A V2 oauth object uses encoded names such as `callback_port`. `callbackPort` is not that field.
A negative timeout or `oauth.callbackPort` on a flat V1 server is diagnosed as unsupported.
A string `disabled` value is not the boolean the proven server requires. A flat V1
`oauth.callbackPort` of `0` is not a port. `protocol` must be one of the strings `legacy`, `auto`,
or `2026-07-28`. OAuth on either form is `false` or an object; `true` is neither.
A flat V1 local `command` is an array of strings, so `[42]` is not that command.
Remote entries retain caller-supplied `headers` and explicit `oauth: false`; omitting `oauth`
keeps the native default. A confirmed 2.0.20 client loads both process entries, starts a local
server from either one, passes that server's environment through, and lists its tools.
`timeout.execution` does not stop a `tools/list` that runs longer than the limit. That client
does not send `tools/call` while it is only connecting, so a tool-call abort is not visible from
the holder alone. A remote server with `oauth: false` is requested with its header and does not
open OAuth discovery. A remote server that omits `oauth` is requested, and the client then reads
the well-known OAuth documents. Header references such as `{env:TOKEN_NAME}` remain literal in
the emitted config. Claude's `headersHelper` and Cursor's `${env:TOKEN_NAME}` headers likewise
remain in their own native config files without expansion by the driver.
The holder puts only its launch-owned MCP entries into a late `OPENCODE_CONFIG_CONTENT` layer,
under the same `mcp.servers` map. Servers that belong to the launch file and not to that layer
stay in the launch file.
OpenCode reads it after project settings, including when it rebuilds an idle location. System-managed
settings and the existing project-discovery policy still apply. Before the first prompt, all owned
entries must report `connected` in the same `GET /api/mcp` response, and each exact bound grant must
have the corresponding initialized MCP connection. A refused or unverified connection stops the
lift before the prompt. Inspection and wake-up leave the holder location alone until the native
grant and its MCP connections are ready. Stop and cleanup refuse before acting on a holder that
its live launcher is still binding; retry once the launch finishes. Project files and unrelated
entries stay unchanged.
If launch failure retains the native record, the launcher writes a private release marker for
that generation. An independent Stop can then retire the failed holder without rewriting the
native evidence or waiting for the launcher process itself to exit.
Every driver's parent environment filter drops `PROMPTOBUS_OPENCODE_SESSION`,
`OPENCODE_SESSION_ID`, `OPENCODE_SERVER_PASSWORD`, `OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR` and
`OPENCODE_CONFIG_CONTENT`.
The OpenCode launch plan then sets its own contact record, holder password and config paths;
it does not inherit the parent's session id. Explicit child values merge after the filter.
Permission modes hold one value, `auto`. With `--effort xhigh`, the holder must advertise the exact
model and variant. The driver applies and reads back the selection before publishing the session for
re-review or sending the first prompt. A refusal or a different selection sends no turn. Wakes check the
same selection again. Other effort values refuse. Without `--effort` a fresh lift uses the holder
default, except for a [replacement that keeps its recorded selection](03-cli.md#review).
A new OpenCode teamlead stages its holder under the future child task. If the
launch fails, cleanup removes the empty `workers` and child directories only
when the launch created both and their filesystem identities still match.
This lets the first parent message establish its ordering boundary. A retained
task directory without a journal still blocks reconstruction.

A managed reviewer records its selection attempt before sending it to the holder. A failed or
interrupted attempt retains the exact launch and pending grant until the task journal records the
Stop receipt. If a journal write fails, repair it and retry `stop <reviewer-address> --task <task>`
as the task owner or an authorized approver.
Stop requires the same revoked review generation and confirmed holder exit. It makes no native API
call on this retry. Once Stop succeeds, repeat `review` at the same address with the desired selection.
Stop classifies the latest journal under the reservation lock and rechecks the caller's authority
and the originally selected generation before mutation, including an ordinary Stop that reuses a
reviewer's reference. Selection intent stays until the registry and participant identity have been
published and the exact native grant is bound. With a pending grant, refused-launch recovery owns
the handoff even if both identities were published; it revokes only that grant and clears only the
matching journal binding after confirming holder exit.
After confirmed launcher exit, Stop can revoke the exact pending local service grant and reap
the still-running holder only if its recorded process identity matches native admission. If the launcher exited before
releasing its reservation, Stop verifies the reservation belongs to the retained launch and removes
it after the receipt. An unconfirmed exit, changed owner binding or foreign reservation is not a Stop.
Ordinary task-scoped OpenCode Stop checks the selected launch and caller again inside the observation
writer boundary and before each native delete or signal, including escalation after the grace wait.
If the holder identity becomes unreadable after a signal, cleanup keeps checking for confirmed exit
within the existing deadline. Escalation still requires a fresh match with the live holder.
It does not wait on a busy task lock while holding the observation writer lock; retry Stop instead.
Unstarted reservation retirement rechecks Stop authority inside the lock that permits deletion.
OpenCode 2.0.20 is the historical baseline for launches without a variant.
Version labels are telemetry; actual command, auth and holder failures still refuse.
The availability adapter accepts successful old, future or unparseable version output, retaining a
parsed version when available. Missing binaries, timeouts and failed commands retain distinct
verdicts. The binary response does not establish authenticated model availability.

## Codex participant authentication

Subscription participants receive the owner's access credentials with an empty refresh token.
They cannot rotate the owner's OAuth refresh token. A lift requires a decodable access-token
expiry at least ten minutes ahead; otherwise it refuses before starting a model turn and
names the owner's Codex home and sign-in. API-key files retain their native format.

Before each model input, the holder compares the latest owner access snapshot and
its private file with the snapshot captured when the holder started.
A changed owner sign-in/access snapshot requires a fresh lift before another model turn.
This includes same-account access changes, a changed account or auth mode, and missing
credentials. Invalid or expiring owner access also refuses. The refusal persists for
the holder's lifetime, including after an active turn ends or the old file is restored.
The holder neither rewrites its private snapshot nor calls `account/read` to reload it.
Turn requests serialize the check and RPC; launch ownership, Stop and active-turn
reservations still govern admission. A delayed completion releases only its own turn,
and an idle notification cannot clear a queued turn's reservation.

The session record stores the durable owner-home path, never credentials. A host can name
`PROMPTOBUS_CODEX_OWNER_HOME` to keep that source separate from an ephemeral `CODEX_HOME`;
without it, `CODEX_HOME` or `~/.codex` supplies the source. The participant never writes there.
If the owner has no fresh access token, the ten-minute expiry guard refuses another turn;
renew the owner through its normal login, then perform a fresh lift. The mechanism does not refresh the
owner's login, interrupt an active turn to change auth, or use the internal-only
`chatgptAuthTokens` API. An inactive retained managed root can instead use `lead --resume`
with the same native identity once its holder and app-server have both exited. That supported
lift creates a new app-server from fresh access-only credentials under the PID-based resume
guard; it refuses a live holder or app-server and never restarts a running holder automatically.

On Codex 0.159.2, an initial invalid cached access failed with HTTP 401. After the disposable
owner received fresh access, the next turn returned `AUTH_RELOAD_RECOVERED` in the same
thread, holder and app-server; both owner files stayed unchanged and the private refresh
token stayed empty. [Native reload evidence](../../test/fixtures/codex-app-server/0.159.2/ParticipantAuthReload-0.159.2-2026-10-01.json).
This historical 0.159.2 run does not establish hot reload on 0.164.0.
In a synthetic 0.164.0 audit on 2026-10-26, repeated `account/read(refreshToken: false)`
retained old metadata after same-account file replacement. The app-server exited 0;
the outer fixture exited 1 because its proxy guard rejected a background CONNECT.
This bounded metadata observation does not prove a real-account model-turn failure
or actual OAuth rotation. The [0.164.0 account processor](https://github.com/openai/codex/blob/6aaac694803004a63c6f393d153c96d22521a6b9/codex-rs/app-server/src/request_processors/account_processor.rs)
does not provide an unconditional file-reload contract for that public call.
The destructive real-owner OAuth token-rotation hypothesis remains unmeasured.
The pinned 0.158.0 auth implementation reloads
before refreshing, but its refresh semaphore is process-local; copying a renewable token
to separate participant homes cannot provide shared refresh coordination.

### `reviewSandbox` — reviewer working directory: the mechanism's own, not the tree under review

Source: `lib/driver-codex.ts`, `reviewSandbox`.

A Codex reviewer used to sit in the reviewed clone, and two things followed. It got no
workspace skills — the review procedure arrives as a module skill, and copying a canon
into a foreign tree would dirty the branch a worker is still committing to. And it got
no project trust — trusting the reviewed tree would let the repository being judged put
MCP servers into the session judging it ([ADR-008](../adr/adr-008-codex-reviewer-working-directory.md)).
Seated in a directory of its own, the reviewer gets both, and the reviewed tree gains
no file from the lift: it is attached as a read through `addDirs`, the way the rule
files already are.

The directory is DETERMINISTIC, not `mkdtemp`, for the same reason the Cursor sandbox
and the participant home are: `prepare` writes and launches nothing, and `--dry-run`
must print the path a real lift will use. It sits beside the other participant files in
the task store, so `done` sweeps it with them — by the address stem, without asking a
driver.

### `sweepParticipantHomes` — remove every home of this registry that no session record names

Source: `lib/driver-codex.ts`, `sweepParticipantHomes`.

A registry scan distinguishes an absent directory (`ENOENT`) from an incomplete
observation. An unreadable directory, unreadable or malformed record, or record
without a valid absolute participant home preserves every home and reports the
incomplete state. An absent registry follows the empty-state contract. Only a
complete scan permits orphan removal; it preserves every referenced live home.
Live-cap reservation recovery also treats incomplete Codex observations as unknown.

The homes root is one directory, `$TMPDIR/promptobus-codex-homes`. A home is a direct child of it.
`removeParticipantHome` still refuses anything that is not: the owner's `~/.codex`, a nested path,
the root itself. Its lexical parent must match the declared root or that root's canonical spelling;
arbitrary parent aliases are not followed, and removing a leaf symlink does not remove its target.
The directory name ends with `_` and the sha1 of `path.resolve` of
`harnessStateHome('codex', env)` — the environment variable first, otherwise the bound host's
answer. `participantCodexHome`, `makeParticipantHome`, `sweepParticipantHomes` and
`sweepParticipant` all take that suffix from one function. The readable head and the task-address
hash are unchanged. `--dry-run` and a real lift both call `participantCodexHome`, so the printed
path is the path that will be built. A sweep deletes a child only when that suffix is its own and
no session record names its canonical path. Directory aliases in a record or in the homes root
therefore preserve the same referenced home. `makeParticipantHome` refuses a directory that does not carry it.
The plan's home is named from the environment the lift will pass — the process environment
overlaid with the host's extra environment.

A second registry has a different suffix in the same directory. A lift under it reads that root and
leaves the first registry's names in place, because the suffix is not its own. The same task and
address under two registries are two directories. The key is `path.resolve` of the canonical
registry home selected by `harnessStateHome`: filesystem aliases select the same registry,
while distinct registry directories retain distinct suffixes. Homes with an unmatched suffix
are left in place, including suffixes written from an older spelling.

A home an older version left is a direct child of that same root with no `_` in the name: the older
slug replaces every non-alphanumeric with `-`, so it cannot carry this suffix. A sweep cannot prove
which registry made it, and does not remove it. The directory stays, credentials copy included, until
an operator deletes it. Nothing in this version moves it or deletes it from the sweep. A session
record that already stores that exact path still removes it when the record is dropped — the record
is the proof, and the guard allows any direct child.

When `harnessStateHome` refuses — no environment variable and no bound host — the sweep returns
nothing and removes nothing. The lift already refuses on that same answer. Reading every child as
an orphan would empty the root.

A home holds a copy of the owner's credentials and the `http_headers` of the
canonical MCP set in the clear, and the paths that remove one all need something to
hold: `stop` needs a record, `done` needs a participant whose session is still
alive. Three ways to lose that hold are real — a holder killed outright, a lift that
died between building the home and writing the record, and a task closed while its
app-server was already dead — and in each the home is the only thing left. So the
lift and the stop of ANY Codex participant also collect what earlier ones left: a
home whose record is gone is a home whose session is over.

Deliberately not keyed on age. A home is legitimate exactly while a record names it,
and a grace period would only be a window for a secret to sit in.

`dropSession` removes the home with the record it belongs to, and it asks this
function to do it: the guard above is the only place that decides what may be
removed, and the registry must not grow a second opinion.

### Codex: the phrases a participant is addressed by

Source: `lib/driver-codex.ts`, `lib/prompts/codex.ts`.

Session and tool naming come from `lib/driver-codex.ts`. Codex role instructions
come from `lib/prompts/codex.js` through `driver.phrases`: `promptRulesFor` selects
worker, reviewer or orchestrator rules, `rootPreamble` names the managed root,
and `workerOrchestrator` identifies the task owner without assuming its harness.
The existing `promptRules` field remains the common tail for other callers.

Shared worker ownership, independent-review, acceptance and evidence forms are
rendered by `lib/prompts/roles.js`. Native planners in `lib/spawn.js`,
`lib/review.js`, `lib/approver.js`, `lib/report.js` and `lib/lead.js` supply their
runtime bindings and task context. Claude, Cursor and OpenCode instruction sources stay in their own
drivers. A Codex-only instruction edit therefore has no source dependency from
those drivers. [Source mapping](../../lib/prompts/README.md).

Codex operational instructions reuse attached persistent MCP servers and check
native thread ownership, task, mailbox address and contact routes before work.
The task reply supplies the registered native owner and the mailbox supplies its
coordinates. An independent comparison uses native context when it is supplied;
otherwise it is reported as unverified. Reviewers use no shell or
unavailable session-info tool to obtain it. A fresh root can bootstrap before its
first participant contact exists, then checks each required route before sending.
A missing owner contact blocks only a question needing the owner's answer.
Instructions retain native event delivery and turn-ending waits. Executable roles inspect
the effective sandbox, network and approval policy before a known listener-dependent
command; only an already authorized operation with a supported command-level permission
field may use that field on the first call. An unavailable permission is reported
as blocked. This guidance grants no permission and changes no holder setting.
Reviewers retain bounded reads with shell execution disabled and receive no
command-permission guidance. Captured planner fixtures compare unchanged native
instructions and unsupported managed-root refusals for the other three harnesses.

The participant's isolated Codex home.

One `CODEX_HOME` per participant, a direct child of `$TMPDIR/promptobus-codex-homes` whose name
ends with the registry suffix under `sweepParticipantHomes`, built before the lift and removed
with the session. The same task and address under two registries are two directories.
It is what makes a Codex participant's environment the mechanism's rather than the
owner's: an empty home lifts no personal MCP server, and the `[projects]` records and
the marketplace snapshot a run writes land in it instead of in `~/.codex` (measured on
codex-cli 0.146.0 by the consumer, with no paid turn).

Private install-root skill destinations resolve the system temporary-directory base to
its canonical path before appending the mechanism's home container and participant leaf.
An OS temporary-directory alias therefore works with selected-context delivery. Cleanup
uses the recorded private home rather than re-resolving the participant leaf. Managed
store and working roots follow the [trusted-root boundary](02-host.md#explicit-participant-context).
Follow-up, status and cleanup readers compare absolute store roots by physical identity,
so a retained record using an OS alias still belongs to the same store. Task, address,
session, launch and receipt identities remain exact; recorded evidence bytes are unchanged.
The context writer
still refuses symlinks in the mechanism's container or participant leaf; it never resolves
those untrusted components to authorize a write.

At lift, `config.toml` holds the mechanism's `[mcp_servers]` entries and
`[features] apps = false` for every role. Worker, reviewer and approver homes
also carry a trust record for their own working directory. The lift writes
an `auth.json` snapshot at mode 0600 when it exists, with the subscription refresh token removed; a missing file is reported
and an API key in the environment can still authenticate the participant.
With that copy, `codex login status` answered `Logged in using ChatGPT`
without a turn in the isolated-home measurement.

A linked worktree with a planned guard hooks file also gets `hooks.json` in
the participant home at lift. Codex otherwise resolves the project's hooks
file in the main checkout, which the lift does not trust. A directory that
is not a linked worktree keeps its planned hook file in its own `.codex/`.
A Codex teamlead's lift instead copies `skills/` into the home and sets
`[features] hooks = false`. Admission itself depends on the registered driver’s role and managed HTTP operations independently of this home layout ([03-cli § Spawn](03-cli.md#spawn)). App-server
may subsequently write its session rollout into the home.

Personal `~/.agents/skills` follows `HOME`, not `CODEX_HOME`. The holder reads `skills/list` before `thread/start` and suppresses only user-scoped copies whose names collide with a skill loaded from its canonical directory, using exact-path `skills.config` session overrides. The private canonical copy is retained even when it has user scope. Unrelated personal skills remain visible, and no personal file or global config is changed. On codex-cli 0.158.0 both worker and read-only reviewer turns used canonical content; their rollouts carried zero colliding personal descriptors and retained the unrelated personal descriptor. [Live evidence](../../test/fixtures/codex-app-server/0.158.0/CanonicalSkills-0.158.0-2026-10-01.json).

#### Generated system skills and selected-context reinstall

Codex can generate `skills/.system` after the mechanism installs selected skills.
A selected private-home reinstall retains this directory and its files in place,
including their bytes and filesystem identities. The selected-context receipt
still owns the surrounding container; a system marker alone cannot claim it.
Selected skills cannot occupy the reserved `.system` name. Other harnesses and
Codex worktree destinations retain their existing ownership checks.

Before provider configuration or selected files are replaced, the driver runs the
admitted launch executable as `app-server --stdio` in a fresh owned temporary
home. Executable resolution and its early refusal apply when this retained subtree
needs validation. The host may supply a bare command name. Before bootstrap, the driver resolves
it through the participant's PATH and working directory and pins its canonical
executable path in the session record. The holder launches that same path even if
PATH changes later; a cwd file is a candidate only when PATH selects it or the
host supplies a relative path. The driver rechecks the admitted executable's
identity immediately before starting the holder.
Its only request is `initialize`, followed by input closure; it starts no
thread or model turn. The bootstrap receives an isolated home, working directory
and temporary directory, without participant credentials or MCP configuration.
A successful terminal exit, one response naming that home, a generated marker
and a skill file are required. The executable's canonical path, identity and
SHA-256 must stay unchanged across generation and subsequent checks.

The reference records every relative directory, regular-file path and byte.
Reads use checked no-follow descriptors and recheck canonical file and directory
identities, so a link substituted after a type check cannot supply accepted bytes.
Symlinks, extra paths, changed types or bytes, missing files and an incomplete or
unavailable reference refuse before replacement. The writer rechecks the retained
plan and clears only the selected container's other children. It never removes
or recreates `.system`. The reference lives in memory; its temporary home is
removed after process exit, including on failure. There is no disk cache to reuse
or trust after a runtime update. A changed installed runtime must generate its own
reference, and an old home whose system bytes differ refuses without modification.

The no-model controls in `test/native-participant-context.test.mjs` cover this
ownership boundary and bootstrap cleanup. They do not establish a model's use of
the delivered skills or complete isolation from independent skill discovery.

#### The built-in `codex_apps` server stays off in the participant home

codex-cli 0.156.1 runs an MCP server of its own in any home whose `apps` feature is on, and
`codex features list` prints that feature as `stable` and `true` by default. Measured
2026-09-25 with no turn: a home built the way the lift builds it — a copy of `auth.json`, the
trust record and one MCP entry — reported a second server in the thread-scoped
`mcpServerStatus/list`: `codex_apps`, connected, with 52 tools. Some of them act on the
owner's account: `sites.delete_site`, `sites.deploy_site_version`,
`sites.update_environment_variables`, `plugin_management.uninstall_app` and more. That made
two statements false: that the participant has no MCP server but the mechanism's, and that
the reviewer's `disabled_tools` covers every server the reviewer has. The server list is in
the [enforcement record](../../test/fixtures/codex-app-server/0.156.1/DisabledToolsEnforcement-0.156.1-2026-09-25.json).

So `codexHomeConfig` writes `[features] apps = false` into every participant home, for every
role. With the key, the same probe got `apps stable false` from `codex features list`, and the
thread listed the mechanism's server and nothing else. That server came up, so the config
loaded, and the missing `codex_apps` is the key's doing rather than a failed load. The key is a
boolean, and the home's table writer produces only strings, so it goes in as a fixed block.
Whether 0.146.0 ran the same server is not known. That binary is no longer installed, and its
records name only the probe server.

The holder accepts an `mcp_tool_call` elicitation only when its `serverName` is a
`[mcp_servers]` key of that participant's home and its `environmentId` is absent or null. A non-null value identifies a different registration scope, even for the same server name. The elicitation carries the name as
`serverName`, required on `McpServerElicitationRequestParams` in the 0.156.1
[`ServerRequest` schema](../../test/fixtures/codex-app-server/0.156.1/ServerRequest.json).
The keys are the set the lift wrote, read once at holder start: whatever `codexMcpServers`
produced for that participant and `codexHomeConfig` wrote into `config.toml` before the
holder process began. The holder keeps that set for the life of the process and does not
read the file again. There is no second list on the session record. A workspace-write
participant can append a table under `$TMPDIR`, where the home lives, and a later read
would approve the server it had just named. A reviewer and a worker are different
participants, so each snapshot is that participant's own home at the moment its holder
started. A name the snapshot does not contain is declined — a built-in server, a server
a later feature adds, a missing `serverName`, a record that names no home, or a
`config.toml` that cannot be read at start — and the reason is written to the holder log
and the warden log with the other refusals. The match is the string as sent against the
table key as written, including a key the writer had to quote. A nested table such as
`[mcp_servers.<name>.env]` is not itself a server. Turning `apps` off still keeps
`codex_apps` out of the thread; this check is what refuses the elicitation if a server
arrives that the lift did not configure. Whether app-server reloads `config.toml` during
a session was not measured.

For `item/tool/requestUserInput`, the holder answers with the 0.156.1
`ToolRequestUserInputResponse` shape: `answers` maps each received question id to
`{ "answers": [] }`. It has no person to supply a choice or free text, so it records no
selection. A denied request gets an empty `answers` map. The reply is checked against the
[generated response schema](../../test/fixtures/codex-app-server/0.156.1/ToolRequestUserInputResponse.json);
whether app-server accepts an empty answer for every question at runtime has not been
measured.

## `sessionStall` — sessionStall answers null for no stall, otherwise { kind, reason }. kind is permission

Source: `lib/driver-claude.ts`, `sessionStall`.

`sessionStall` answers `null` for no stall, otherwise `{ kind, reason }`. `kind` is `permission`
— a dialog mark stands on the record — `limit`, which clears itself, or `unknown`, for which no
route is derived.

**The reason arrives in two halves.** The session list carries one: `waitingFor` exists only on a
session standing at a dialog, and a limit has nothing there. The other half is on the
background-session daemon, in `<claude config>/jobs/<id>/state.json`, field `detail`. That format
is not a contract — unreadable means there is no reason, and inventing one is forbidden.

**The parse entry is the TURN END, not the `blocked` state.** It used to sit on
`state === 'blocked'`, and on claude 2.1.251 no session that had finished a turn ever entered it:
six `claude agents --json` snapshots 20 s apart, 2026-09-02, gave both sessions `status: idle`,
`state: done`, `waitingFor: null`, and across all nine machine records the background sessions
showed exactly two pairs — `busy/working` and `idle/done`. A silent participant was therefore
invisible and its report never left; a live E2E run caught it, the verdict going red on a healthy
stand. So `unknown` opens on `status: idle` in ANY state, and `busy`/`working` without a dialog
mark is not a stall at all — a turn is running. The dialog mark does not ask for state and sits
above that gate deliberately: a session stopped at a prompt mid-turn waits for a person whatever
it is busy with. `blocked` stays an entry beside `idle`, because records from older builds arrive
with it and dropping it would change behaviour where it already worked. The only filter on
`unknown` is the silence gate `stallStands` in the state machine, which separates a normal turn
end from a real stall.

**One field carries more than one dialog, and the record does not say which.** One is a
permission prompt of the session's own work. Another is a peer message the session HELD, because
it was lifted in a mode that bypasses prompts and the sender did not attest its own — which is
what the warden's postcard becomes there. Measured 2026-09-11 on 2.1.263: the moment the postcard
was knocked into the socket of a session lifted with `--permission-mode bypassPermissions`, its
record read `status: waiting`, `state: done`, `waitingFor: "permission prompt"`, while the session
finished its shell command, answered, and reached its Stop hook. A third is a refusal that has
already returned — the auto-mode classifier declines a call and the session carries on working;
observed 2026-09-12, where `status` called a person to a session that went on to make eight
commits and run the gates. So the classification stays `permission` and is honest about it: one
field, one answer. Which of them it was is decided a layer up, on the bus's own marks, by
`stallStands`; the lift closes the second case at the source with `crossSessionInbound` in the
participant settings file; and the route printed for a person names all three and asserts none.

## A refusal that names a reset

Source: `src/driver.ts`, `namedReset`, `resetAhead`, `resetText`; `lib/driver-codex.ts`, `inspect`;
`lib/driver-claude.ts`, `sessionStall`, `sessionDetailAt`.

A stall may carry `reset: { said, at }`: the harness refused a turn and named a time to retry
after. `said` is the harness's words for that time; `at` is the ISO instant they parse to, or
`null` when they do not. The warden holds its knocks on it
([03-cli § Guard and warden](03-cli.md#guard-and-warden)).

**One fact, not a taxonomy.** `namedReset` asks only whether the refusal names a time: a `limit`
word, then `try again at <time>` or `resets [at] <time>`, read to the end of that line. Any other
refusal gets no `reset` — a failure with no named time is retried as before, and "a later turn may
succeed" stays its hint.

**Two forms of time parse, and nothing else does.** A date with a year: `Date.parse` fills a
missing year with 2001, so no year means no date, and a date without a zone is read in the local
time of the machine that runs it. The Codex refusal measured on 2026-09-17 names
`Sep 19th, 2026 12:15 PM`: the ordinal suffix is dropped and it parses in local time. The holder and
the warden run on one machine; that Codex prints the time in that machine's zone is assumed, not
measured. And a 12-hour wall time in a named IANA zone, which is how Claude says it —
`resets 6:20am (Europe/Moscow)`. That one means the next such moment after the harness wrote the
line, with the zone's offset read back through `Intl.DateTimeFormat` at the reset itself, so a
daylight-saving change in between is counted. Measured on 2026-09-25 over one machine's Claude
timelines: 17 entries carrying such a line, 2026-08-25 to 2026-09-09, six distinct times, the
weekly limit among them — each resolves to a moment 1.1 minutes to 4.5 hours after its entry. A zone `Intl` does not know, a wall
time with no zone (`resets 3pm`), or no moment the line was written: `at` stays `null`. A time
that does not parse is still a named reset, only an unknown one, and every line that prints it
quotes the harness's words instead of a date.

**The moment the line was written is the harness's, not the reader's.** Taken as the moment
`inspect` reads it, a line read after its wall time would name the same time a day later, and
the hold would roll forward each heartbeat. Claude's `sessionDetailAt` reads it from the daemon's
`jobs/<id>/timeline.jsonl`: the `at` of the latest entry carrying this `detail`, from the last
64 KiB of the file. The daemon re-logs the line while the session stays blocked, and each re-log
is a new refusal naming the next such moment, so the latest one is the right anchor. The file is
not a contract either: when it is missing or holds no entry with the line, the time stays unread.

**Who attaches it.** Codex: `inspect` reads the error of a failed `lastTurn`. While that reset is
still ahead the view is a `limit` stall carrying it, and it outranks a running turn: the turn a
knock just started fails the same way, and "the turn is running" would read an unreachable
participant as a busy one. Once the named time passes, the same record is an ordinary `failed`
stall again. Claude: `sessionStall` attaches it to a `limit` stall whose detail names a time, anchored by `sessionDetailAt`. Each
driver's `limit` route then names the hold, and the relift for a run that cannot wait. `turnErrorText`
keeps the first 400 characters of the error, so a refusal whose time sits past them is read as an
ordinary failure.

**The Codex `activate` gate did not catch the measured case.** `activate` refuses a turn when the
holder's `rateLimits` snapshot says a window is reached. The refusal of 2026-09-17 came back as a
turn error instead; the snapshot of that run is not on record, so why the gate stayed open — a
window below 100 %, or a limit the snapshot does not carry — is not known.

## A lift that fails on a spent limit

Source: `lib/driver-claude.ts`, `markLimitAtStart`.

A lift refused because the limit was spent marks the harness exhausted in the availability cache
and returns the line the refusal appends — empty when there was nothing to mark.

**That line exists because the mark is invisible otherwise.** A person whose participant refused
to start would be left with a file they never open, holding a state that neither time nor a later
probe lifts. So the refusal names the file and the way out of it.

**Which code is written is decided by the reset phrase, not by the limit phrase.** The limit
phrase is the gate — a limit refusal reads the same whether the session wrote it after a turn or
the binary wrote it instead of starting. When the refusal says the limit RESETS, the exhaustion
belongs to the subscription and is `subscription_exhausted`; otherwise nothing explains it and it
is `manual_exhaustion`. The reset phrase is checked even when a limit phrase also appears
elsewhere in the refusal.

**`resetAt` stays `null` on both, so both are the sticky kind.** The harness names its reset in a
person's words and a person's timezone — "resets 3pm" — and a timestamp parsed out of that would
be invented rather than measured. An exhaustion that expires at a made-up moment is worse than
one that waits for a person: it lifts itself, and nobody learns the account was out.

The entry goes through `markExhausted` with its reason stated rather than derived. That helper's
own derivation reads `resetAt` alone, and this branch has to be able to say "the subscription
named a reset this driver refuses to parse" — `subscription_exhausted` with no reset. One fact,
one door into the cache.

**A cache failure does not replace the lift's own refusal.** The person is about to be told why
their participant did not start, and a write error on the way there would take that diagnosis
with it.

## `awaitsUser` — whether a Claude transcript holds an open question

Source: `lib/driver-claude.ts`, `awaitsUser`.

The warden asks this before it retries a knock on unchanged mail
([hooks-and-trust § `awaitingUser`](../guides/hooks-and-trust.md#awaitinguser--whether-the-turn-waits-on-its-user)).
The transcript is Claude Code's own JSONL, and its shape is not a
contract. The reader relies on what was measured on 2.1.280 on
2026-09-25, in three probe sessions and in a live orchestrator
transcript:

- The question is an `assistant` row whose `message.content` holds a
  `tool_use` block with `name: "AskUserQuestion"` and an `id`. It is
  written when the question opens, before `PreToolUse` fires.
- While the question is open, the only rows written after it are
  `queue-operation` rows, one per knock the session queued.
- The answer is a `user` row with a `tool_result` block whose
  `tool_use_id` names the question. A decline is the same row with
  `is_error: true`, followed by a user text row.

The reader takes the last `TRANSCRIPT_TAIL` (1 MiB) and walks it from
the end. It remembers every `tool_result` id. The newest
`AskUserQuestion` decides: open if its id has no result, closed if it
does. A `user` row that is not a tool result is a human prompt and ends
the walk as "not open". A line that does not parse is skipped. Anything
else — no question in the tail, a file that cannot be read — is "not
open". The answer is cached by the file's size and mtime, so the
warden's one-second round costs one `fstat` while nothing is written.

## BB constrained Codex reviewer

For numbered reviewer reports, the BB task owner can reread an acknowledged status
by its retained message id with `promptobus_mailbox {"mode":"review-part","id":"MESSAGE_ID"}`.
The Host reads one ref in the authenticated owner's task and mailbox. It checks the regular
file's size on the open descriptor before reading: 16 KiB allows a 2400-code-unit body
even with six-byte JSON escapes and room for the review envelope. Oversized, incomplete,
invalid or mismatched records return no part. The CLI history preview
is not the body. The owner still checks assignment, sender, token, order, completeness and release.
A validated terminal release requires the owner to retire that grant before answering or resuming;
the participant's declaration alone does not change published control.

The BB integration supplies `promptobus-codex-reviewer` separately from the native
Driver registry. It uses BB's provider bridge lifecycle and one Codex app-server
per session. The built-in BB `codex` provider has no public per-role read-only
selection in BB 0.45.0 / Plugin SDK 0.6.15 and is refused for the reviewer role.

The constrained provider requests and verifies the effective Codex read-only
sandbox, approval policy never and explicit model before starting a turn.

<!-- quote:../../README.md -->

The optional plugin's constrained reviewer verifies the runtime restrictions without a numeric Codex version limit.
<!-- /quote -->

Apps, plugins and remote plugins are disabled at process startup, together with shell, unified
execution, hooks, subagents and computer use. The built-in `apply_patch` remains
exposed; the native read-only sandbox rejects its mutations. A private Codex
home receives authentication only, and the empty project sandbox receives no
workspace config or MCP servers. Its dynamic tool allowlist contains the four
`pb_review_*` bounded file reads, four authenticated bus tools and the two exact
Host bridge names. Unclassified tools and forged calls are denied
before dispatch. Effective startup configuration must confirm the private home,
disabled features and no MCP servers; unexpected managed servers refuse launch.
The checks require the effective restrictions on every build; missing or widened
capabilities refuse startup regardless of the reported Codex version.
Model and effort changes require a fresh session. Read roots come from the authenticated BB thread environment on
the local coordinator host. Remote hosts are refused.

Canonical calls use the authenticated host entry and a consumer adapter; fresh
Host write classification excludes writes before dispatch. Native MCP remains
disabled. See [Host delivery](02-host.md#bb-host-context-delivery). This provider establishes the reviewer
restriction contract only; the complete BB role workflow needs separate live
evidence. A native reviewer beside BB workers remains a mixed runtime pilot.
See [the plugin setup](../../integrations/bb/README.md) and
[ADR-029](../adr/adr-029-bb-constrained-codex-reviewer.md). Native Driver permissions
and launch paths are unchanged.

The ADR retains the original proof profile separately from current admission:

<!-- quote:../adr/adr-029-bb-constrained-codex-reviewer.md -->

The historical permission proof used BB 0.45.0, SDK 0.6.15, Codex CLI
0.162.0-alpha.2 and model gpt-6.1-sol with low effort on one local macOS host.
That provider version refused another Codex version before creating a thread.
<!-- /quote -->

## BB standard workspace profile

The optional BB adapter supplies ordinary reviewer source tools in initial and
fresh runtime context: `pb_review_read_file`, `pb_review_read_files`,
`pb_review_list_files` and `pb_review_search_text`. They read the bound review
workspace under current-control and identity checks. Selected Host rules, skills
and resources use `promptobus_host_context`; that catalog does not select ordinary
source files. Stop, ended grants and outside-root reads retain their refusals.

Participant SDK launches explicitly select `serviceTier: default`. The public
`bb promptobus coordinator storage --thread THREAD` command discovers the local
controller's actual storage without provisioning or model calls. A task-owned
coordinator checkout below that storage can share journal/control/output writes
across separate native worker environments when their existing provider roots
permit it. Prepare valid Git worktrees before provider construction; declarations
and preflight never widen sandbox permissions. Host does not execute worker
commands. See the [shared coordinator profile](../../integrations/bb/README.md#shared-coordinator-storage)
for preparation, historical Git-write diagnostics and support boundaries.

`bb promptobus message-order rebuild --environment ENVIRONMENT` selects an
existing local unmanaged coordinator through the SDK. The Host requires a
canonical bounded root and existing non-symlink store, then calls strict core
rebuild without recovery or routing. Canonical records remain unchanged. Backup,
writer quiescence and byte/ID/order verification remain operator obligations;
the command starts no actors. See [message-order maintenance](../../integrations/bb/README.md#message-order-maintenance).

These adapter commands use public `threads.storageLocation`, `environments.get`
and `system.config` contracts. The source package pins SDK 0.6.157 for its build and
declares BB `>=0.50.1` with SDK `>=0.6.157` in its app/SDK engine
declarations, with no upper bound.
The build freezes the SDK and bundles the public Host provider bridge. Historical
BB 0.45.0 / SDK 0.6.15 observations do not extend this current manifest's range.
Public type compatibility does not
establish a live acceptance run on any admitted version or upgrade the historical readiness
matrix. Real worker-native checked add, commit, final test, independent review,
approver integration, logical acceptance and Stop require their original receipts
on the exact executing generation.

## BB async lifecycle observations

BB participants use an SDK adapter outside the native synchronous Driver registry.
Environment creation and retirement have one owner: BB. The adapter awaits thread,
environment and host reads before producing a plain SessionView for decisions.
`alive` means an available resumable logical thread, with busy derived from active
or starting status; it does not assert a live native process. Pending, stopping,
error, binding mismatch and offline state remain unknown and cannot authorize cleanup.

Fresh Stop confirmation requires idle thread/runtime state, zero background agents
and an available bound host/environment. Archive additionally requires complete
preservation in the stable coordinator and archived lifecycle children. Actual SDK
path, branch, base SHA, environment and parent/lifecycle owner ids survive reload.
[Lifecycle](../../integrations/bb/README.md#lifecycle) defines retention and the
explicit BB operator-override boundary. Native Drivers keep their existing behavior.
