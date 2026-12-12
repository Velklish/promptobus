# Hooks, trust, and troubleshooting

Current project hooks run one loop guard: Stop and SessionStart on Claude Code and Codex, and stop on Cursor. It refuses to end a turn with unread mail or an owed answer. Drivers also prepare participant hook files — see [A participant's hooks are not the workspace's](#a-participants-hooks-are-not-the-workspaces). This guide is for Claude Code, Cursor, and Codex.

See [project hook installation](install.md#4-project-hooks) for cleanup of owned `PostToolUse` records. The Stop guard returns control to the turn, MCP replies report unread counts and the warden delivers notifications.

## What the installer edits

Only project files next to `promptobus.json`:

| Harness | File | Owned records |
|---|---|---|
| Claude Code | `.claude/settings.json` | `Stop` and `SessionStart` running `promptobus guard` |
| Cursor | `.cursor/hooks.json` | `stop` running `promptobus guard` only |
| Codex | `.codex/hooks.json` | `Stop` and `SessionStart` running `promptobus guard` |

`src/hooks.ts` plans the Claude-shaped settings. The installer maps that plan onto each harness file.

Standalone checks the manifest id and native callback before replacing or removing a guard. A missing receipt or an ambiguous guard stops the installation. Legacy feed cleanup verifies the executable and the runner path. A shorter `--harnesses` list removes confirmed records for the dropped harnesses. [Install ownership](install.md#ownership-of-the-install-root)

## A participant's hooks are not the workspace's

Owned managed launch hooks use the Host's current `busArgv` entry for startup,
prompt and tool admission, and Stop. The service credential and its hooks must
belong to the same runtime. Persisted project hooks use `guardArgv` and the
installed layout entry. A launch still checks foreign project records against
that persisted guard before assembling its own hooks.

`promptobus install` writes hook files at the workspace root. A worker works in its worktree, an approver in its own worktree, and a diff reviewer in a separate directory or sandbox. Teamleads and reporters work at the install root: [`planTeamlead`](../../lib/spawn.ts) and [`planReport`](../../lib/report.ts) both pass the canonical `host.workspaceRoot()` as the launch `cwd`. Drivers prepare participant hooks with that participant's identity (`--role`, `--task`, `--home`); the workspace guard carries none. A root hook can therefore also be in the project layer of a teamlead or reporter session.

For a Codex worker, reviewer or approver, that directory is also the only project the participant trusts: the lift records `[projects."<realpath of the working directory>"]` in the participant's home, and nothing else. In a reviewer sandbox the hooks file goes beside the skills copy, in `.codex/` of the working directory, under the same self-ignoring `.gitignore` that keeps a worker's diff clean. A worker's or approver's linked worktree gets it in the participant home instead, as described below. Managed Codex roots, teamleads and reporters use private homes with hooks disabled in both the home config and the thread config. Their holder and warden deliver turns through the app-server; they do not depend on project hooks at the install root.

A file on disk or a feature flag alone does not establish that a hook ran.
For app-server threads, check the effective configuration, the discovered file
and the holder events. The participant home is disposable. Do not copy the
owner's hook trust state into it or edit personal settings to authorize a lift.

**What the trust bypass trusts, and what refuses the lift.** `bypass_hook_trust` on `thread/start` trusts every project hooks file loaded from an enabled layer, not only the document this lift writes. A file at a path this lift itself writes is its own, whatever its bytes: the reviewer sandbox is that path, and a later lift rewrites it. A linked worktree discovers the main checkout's file, which this lift does not write. That file lifts the participant only when the repository's `promptobus.json` trusts every record in it ([A project's own hook records](#a-projects-own-hook-records)). Any other record refuses, including a guard whose bytes match the document this lift writes, because Codex would load it as a project layer while the home copy ran the same guard again. The refusal is made before the worktree exists, so `--dry-run` refuses too; it names the file and every record it did not accept. Remove or move the file, or lift the participant on another harness. No file lifts as before.

**Codex walks project layers from the nearest `.git` down to the working directory.** `discover_project_layers` (`codex-rs/config/src/loader/mod.rs:1634`, tag `rust-v0.156.1`) collects `cwd.ancestors()` through `project_root` and then reverses that list, so the order is from the project root down to the cwd. The default project-root marker is `.git` (`codex-rs/config/src/project_root_markers.rs:5`). A directory that contains `.codex` is a candidate layer. Loading its hooks is a second decision.

**An ancestor layer loads only when that folder is trusted.** `decision_for_dir` (`codex-rs/config/src/loader/mod.rs:1037`, tag `rust-v0.156.1`) looks up the directory in `[projects]`, then the project root, then the repo root. It is per folder, with that fallback: trusting the working directory does not trust its parents, and trusting the project root does trust a folder that has no entry of its own. `disabled_reason_for_decision` (`:1082`) disables anything that is not `TrustLevel::Trusted`. The reason names project-local config, hooks, and exec policies. Hook discovery iterates `layers_low_to_high` (`codex-rs/config/src/state.rs:548`), which omits a disabled layer, and only then reads `hooks.json` (`codex-rs/hooks/src/engine/discovery.rs:129`). `bypass_hook_trust` is applied when a handler already loaded from an enabled layer joins the runnable set (`discovery.rs:713`). It does not enable a disabled layer. The participant home sets `trust_level = "trusted"` only for `trustPath` of the working directory. A reviewer sandbox under the workspace is that directory. The workspace root is not, so the install file there is not loaded. The lift's refusal still checks the cwd layer and the main checkout of a linked worktree: those are the layers this trust record can enable, the main checkout through the linked-worktree hooks redirect.

A malformed clone-root `.codex/config.toml` can prevent app-server startup
even with an isolated home. Check the linked worktree's main checkout too.

For Codex, inspect `hook/started` and `hook/completed` for SessionStart and
Stop before `turn/completed`. The worker and approver use the participant
home's `hooks.json`. The reviewer uses the sandbox's `.codex/hooks.json`.
Verify the guard command's `--role` before stopping the session. The
[role matrix](../../test/fixtures/codex-app-server/0.164.0/README.md)
covers finished turns only. A partial journal or a turn returned for follow-up
does not establish that Stop failed.

## A project's own hook records

A project may commit agent hooks of its own in `.codex/hooks.json` and `.cursor/hooks.json` — a task tracker or another development tool installs them there — so every participant worktree carries them. A lift keeps the records the repository trusts in its own `promptobus.json` running beside its guard, and refuses or leaves out every other record ([ADR-025](../adr/adr-025-foreign-project-hook-records.md)). The tool that wrote the records needs to know nothing about Promptobus.

**Declaring trust.** The repository lists the exact commands under `trustedHooks`, by harness and by the event key that harness's hooks file uses:

```json
{
  "trustedHooks": {
    "codex": {
      "SessionStart": ["node scripts/session-note.mjs start"],
      "Stop": ["node scripts/session-note.mjs stop"]
    },
    "cursor": {
      "sessionStart": ["node scripts/session-note.mjs start"],
      "stop": ["node scripts/session-note.mjs stop"]
    }
  }
}
```

This is the repository's file, read by path beside the hooks file being judged: for Codex the main checkout's working file, the one beside the hooks file Codex runs; for Cursor the version in the worktree's index, the one its tracked hook records are merged from, so an uncommitted edit trusts nothing more. It is read as `generate` is ([03-cli § Spawn](../reference/03-cli.md#spawn)); the host is not asked. A missing file or field trusts nothing. A file that is not JSON or not a JSON object, or a `trustedHooks` entry that is not a map of event keys to arrays of command strings, also trusts nothing, and the refusal or warning names it. A file that holds only `trustedHooks`, `generate` or both does not move a standalone root, so the install root's `pipeline` still holds inside the repository; a host field in the same file makes the repository the root ([02-host § Standalone host](../reference/02-host.md#standalone-host)).

**Which records are kept.** A record is kept only when its command is byte-equal to a string listed for that harness and that event key, and the key is one a lift keeps: `SessionStart` or `Stop` for Codex, `sessionStart` or `stop` for Cursor. A Codex record is `{ "type": "command", "command": … }` inside a group that holds only `hooks`; a Cursor record is `{ "command": … }` and the file may also carry `version`. An extra key, a matcher, another handler type, another event, a command listed only for another harness or event, and a Promptobus guard command are each not kept, whatever the list says: the guard already runs from the lift's own document. A guard is any command in which a bare word `guard` follows a word naming promptobus, quoted or not, so `node /abs/promptobus.js guard` is refused as surely as the spelling `install` writes, and any command that carries the lift's own guard command after its launcher, through `guard`, compared word by word by file name — which covers a host whose guard argv names no promptobus. No tool's own configuration is read. `lib/project-hooks.js` holds the rule.

**Execution.** Each kept command runs on its declared event with the
participant's permissions. Codex uses `bypass_hook_trust`. Cursor trusts the
project hooks under `--trust`. Review the hooks file and `promptobus.json`
together before accepting changes to either.

**Codex.** Codex loads the main checkout's file alongside the participant
home guard. A rejected record blocks the lift before worktree creation.
The error names each record, the declaration file and the keys to use.
The lift never copies kept commands into the home file. Duplicating them
can run the same command twice per event, concurrently on codex-cli 0.158.0.
The dispatch rules at `rust-v0.159.2` provide no deduplication.

**Cursor.** Cursor reads `.cursor/hooks.json` at the root of the worktree it runs in, not at the main checkout. The lift writes the worktree's `.cursor/hooks.json` as a merge: the guard on `stop`, then the kept records, and nothing else. It merges from the tracked content in the index, so a relift does not read its own earlier write; every record it leaves out is named in a warning. When the path is tracked, the lift sets `git update-index --skip-worktree` on it in the worktree's own index: `git status --porcelain` stays empty and `git add -A` does not stage the merged bytes. An approver accepts that path while it still holds the tracked blob, hashed as `git add` would hash it, so a checkout conversion such as `eol=crlf` is not an edit; an edited copy and any other pre-existing file still refuse.

**Recovery with `skip-worktree` (Git 2.54.0).** A rebase or checkout across a commit that changes `.cursor/hooks.json` fails with "Your local changes to the following files would be overwritten by checkout: .cursor/hooks.json" while `git status` shows nothing. A worker's own edit of that file never reaches a commit. To recover in that worktree, run `git update-index --no-skip-worktree .cursor/hooks.json` and `git checkout -- .cursor/hooks.json`, then repeat the rebase; a relift writes the merge again.

**Verify each hook separately.** A missing dependency can fail a handler while the guard and turn succeed. Inspect `failed` on Codex and `outcome: error` on Claude. Install the pinned dependencies inside the worktree. In a nested checkout `npx --no-install` can otherwise resolve the main checkout's binary. Do not rely on offline resolution, Cursor `-p` to report handler exit codes, or a headless turn to prove persist `stop` or Claude settings discovery.

## What is never touched

- `~/.claude`, `~/.cursor`, `~/.codex` — user-level harness homes
- Foreign hook groups and unknown fields in the project files
- Hooks that are not owned by Promptobus
- The participant worktree's main tree outside the hook the driver writes

`uninstall` is the same rule in reverse: owned Promptobus records only.

## How to verify

```bash
promptobus install --check
```

`--check` does not repair. Non-zero exit means project files drifted from the last install. Re-run `promptobus install` (no flags, or the same `--harnesses` list) to write them again.

```bash
promptobus install --dry-run
```

Prints the plan. Writes nothing. Use it before the first write.

Idempotence: a second install with the same list must not change bytes. If `--check` is red after a no-op install, the merge is wrong — file a finding, do not hand-edit the matcher.

From a subdirectory of the workspace, hooks still run against the workspace root the host found. If they do not, `promptobus.json` is missing above you, or `PROMPTOBUS_HOME` points at another store.

## How to trust

The installer does not bypass harness trust. After a successful write the CLI prints `configured` and:

```text
Review: Codex requires /hooks; project hooks also depend on workspace trust.
```

**Claude Code.** Project hooks in `.claude/settings.json` run only when this workspace is trusted. Approve the project when the harness asks. The Stop hook is `promptobus guard`. A clean mailbox exits 0 and prints nothing. Unread mail exits 2 and returns the turn.

**Cursor.** Project hooks live in `.cursor/hooks.json`. Trust the workspace hooks when Cursor asks. Bus feedback reaches a Cursor participant by driver injection, not a project hook. The loop guard is `stop`. An unknown event name in `.cursor/hooks.json` silently disables every hook in the file, so do not add one by hand: the names Cursor knows are the bundle inventory in [03-cli](../reference/03-cli.md#cursor-hook-events), of which five are proven live. A name from the other sixteen already in your file installs, with a warning: it is one build's dictionary, and a build that does not know the name disables every hook in the file in silence. The installer validates the merged event map before writing and refuses an unknown event.

**Codex.** Review the new project hooks with `/hooks` before you rely on them. Project hooks also depend on trusting this workspace.

If you skip trust, spawn still works, but project hooks do not run: each harness loses its project Stop guard. The warden can still knock. `promptobus_mailbox` is still the source of truth.

## Troubleshooting

| Symptom | What to check |
|---|---|
| `promptobus help` has no `install` | Do not hand-copy hook JSON. Use the `install` command from a build that lists it in help. |
| `--harness X` refused | `X` is not in `promptobus.json` `tools`. Add it. Do not invent a `tools add` command — this CLI has none. |
| MCP tools missing | For a managed launch, check the session's HTTP descriptor and shared service status. For standalone stdio, check the `promptobus mcp` server entry and `PROMPTOBUS_HOME` against `promptobus status`. |
| Foreign mailbox header | You resolved another task. Pass `task` to the tool, or `promptobus_mailbox` with `claim: true` if this is your task and a new session. |
| Stop hook loops | Guard returns 2 at most twice on the same unread set, then warns and lets the turn end (`lib` guard). Empty the mailbox. Do not delete the Stop hook to "fix" a loop. |
| Warden silent | Check `PROMPTOBUS_WARDEN=off` and the [`self-wake` state](#the-three-self-wake-states) in `promptobus status`. Call `promptobus_mailbox` to collect unread mail. |
| Worker worktree has no Stop hook | The driver writes that hook at spawn, not `promptobus install`. Re-spawn the participant. |
| Partial hook file after a crash | The installer must refuse a malformed file and write nothing. Restore the file from git and run `promptobus install --check`. |
| Home-directory hooks changed | That is a bug. Project install never writes under `~/.<harness>`. Report it with the path and a diff. |

### The three `self-wake` states

Source: `lib/status.ts`, `SELF_WAKE_PROGNOSIS`.

`promptobus status` uses the health mark `selfWake` to explain why
a participant needs to check its mailbox.

| State | Cause | When delivery can resume |
|---|---|---|
| `starting` | No contact point yet | The first knock clears the startup state. |
| `taken` | Another session holds the contact point | The address's own session must reclaim it. If that session is gone, the state persists. |
| `refused` | The driver rejected the notification | The driver must accept a retry. |

Only `refused` names a channel (`socket` for Claude Code, `inject` for Cursor,
`rpc` for Codex). Without a recognized `selfWake` mark, a missing wake socket
implies `starting`. Otherwise status omits the prognosis.

A postcard is not a read: it names each message by its stub, never its text. Only `promptobus_mailbox` marks mail read. If a knock repeats, the mailbox still has unread items.

## Related

- Command form: [install.md](install.md)
- Host boundary: [../adr/adr-002-standalone-host-contract.md](../adr/adr-002-standalone-host-contract.md)
- Orchestrator skill: [../../skills/orchestrate/SKILL.md](../../skills/orchestrate/SKILL.md)

## When a stall is a stall

Source: `stallStands` in `src/supervisor.ts`, the one predicate behind the warden report, the `promptobus status` print and the stalled lines in a `mailbox` reply.

The warden, `promptobus status` and `mailbox` call `stallStands` with
the task and its store. A finished turn labelled “result sent; awaiting
next cycle” can still be silent on the bus. For `unknown`, check the
[last activation and reply](#stallstands--the-grace-window-before-a-participant-has-ever-spoken).
For `permission`, check [both turn and message marks](#promptstands--whether-a-dialog-mark-is-a-permission-prompt-the-participant-is-standing-at).
A `limit` clears with time, regardless of messages.

## The warden state machine: what is here and what is not

Source: `src/supervisor.ts`.

The supervisor tracks unread mail, schedules knocks and retries, chooses
message previews and suppresses duplicate stall reports. The driver renders
the notification and sends it through `activate`.

The shared workspace service owns one
package Worker for the task loops and provider reads. On macOS, the loops use
the existing abortable inbox poll because closing a directory `fs.watch`
can block in FSEvents. The one-second wait is between rounds and each round
takes its own time. Elsewhere, `fs.watch` can wake a loop before its next poll.
Task cleanup attempts watcher closure, departure-note persistence and owned seat
clear independently. A rejected cleanup stays failed, with primary and cleanup
causes preserved across the Worker channel. The coordinator retains recovery
demand and closes its Worker even after persistence failure; the owner lock is
released only after actual Worker exit. A live same-PID seat left by failure is
not accepted as a successfully stopped task or an indefinitely busy legacy owner.
`lib/warden.js` owns each loop; `lib/service-warden.js` retains its task entry
until the loop's actual cleanup has finished. Aborting one task does not stop
another, and a requested successor cannot overlap a pending activation or clear
its seat. A physically live legacy warden remains busy even if its heartbeat is
stale.

Bus writes and the `warden` command request a task loop through owner control.
The Host supplies `nodePath()` and `busArgv(...)` for service startup; its
callbacks stay in main, and the Worker never executes the consumer entry point.
Only stall formatting crosses back as a typed request to the original owner
Host. All clients must agree on the common poll environment, registry homes and
actual driver binaries; no client's environment is installed globally.

The task store retains the journal, seat and health. Private service state also
retains outstanding task demands across a crash. Owner preflight starts the
service again; it does not revive a demand already consumed by a no-work exit
merely because that journal still says `active`. Unavailable provider evidence
retains unknown managed clients, rather than declaring them dead to obtain idle
exit. Root PID/birth reads run asynchronously in main while background provider
reads run in the Worker. Explicit user `status` and mailbox inspections can
still use synchronous driver calls; no general request latency bound is claimed.
See [ADR-040](../adr/adr-040-shared-workspace-service.md) for recovery and the
common poll context.

[Supervisor timing](../../src/supervisor.ts) defines `TICK_MS`,
`KNOCK_RETRY_SEC`, `KNOCK_COALESCE_SEC`, `SILENCE_SEC`, `WARDEN_TOTAL_SEC`,
`WARDEN_ABSOLUTE_SEC`, `ROUND_FAIL_LIMIT` and `SPAWN_GRACE_SEC`. Changing
these thresholds affects live runs.

### `wakeTakenBy` — the address's contact point is held by a FOREIGN session — or null if

Source: `src/supervisor.ts`, `wakeTakenBy`.

`wakeTakenBy` returns the foreign session ID only when both IDs are known
and disagree. If either ID is missing or they match, it returns `null`.

The Stop hook prefers command arguments and falls back to the session
environment. A pre-allocated daemon session can inherit `PROMPTOBUS_*`
from another spawn and register its contact point at the wrong address.
A knock there would start a turn in the wrong session. The warden skips
that contact point until the address's own hook reclaims it.

### `promptStands` — whether a dialog mark is a permission prompt the participant is standing at,

Source: `src/supervisor.ts`, `promptStands`.

A harness can use the same dialog field for a permission prompt that
suspends a turn and for a held postcard that the session never sees.
To clear a `permission` stall, the bus requires **both** a turn end and
a sent message strictly after the last activation (`turn > since` and
`sent > since`). Missing marks or an unreadable message history keep the stall.

A send alone can precede a real prompt later in the turn. A turn end alone
does not establish that the participant answered. Even when both marks
are present, check the mailbox for an undelivered postcard.

### The warden is a process, not a state machine

Source: `lib/warden.ts`.

The task loop supplies the [supervisor](../../src/supervisor.ts) with
session views and [registered drivers](../../lib/drivers.ts). The driver
renders and delivers the notification. If activation fails, the warden
marks that participant `self-wake` and continues with the other recipients.
Only a mailbox claim marks the mail read.

### `sessionBusy` — whether the participant's session is busy with a turn

Source: `src/supervisor.ts`, `sessionBusy`.

With a session reference, only `busy: true` in the driver's snapshot
counts as busy. A missing view returns `false` without consulting turn marks.

Without a reference, the guard records each turn end with `markTurn`.
The session counts as busy only when the last activation is later than
that mark. Missing evidence returns `false`.

A queue can drop a knock without starting a turn. Once unread mail reaches
the silence threshold (`SILENCE_SEC`), the retry checks `awaitingUser`
instead of continuing to wait for a turn end.

### `awaitingUser` — whether the turn waits on its user

Source: `src/supervisor.ts`, `awaitingUser`; `lib/guard.ts`; the Claude
driver's `awaitsUser` ([05-drivers.md](../reference/05-drivers.md#awaitsuser--whether-a-claude-transcript-holds-an-open-question)).

The guard records the hook input's `transcript_path` from the session's
start and again on Stop, for its address, together with the session that
sent it (`waits/<address>.transcript.json`). The payload field is documented in
[Claude Code hooks reference](https://code.claude.com/docs/en/hooks).
Installation registers both SessionStart and Stop. The driver checks
the transcript for an open question before a `KNOCK_RETRY_SEC` retry.
An open question holds the retry. New mail still gets its first knock.

A user can dismiss `AskUserQuestion` with Esc without a `PostToolUse`
or `Stop` hook. The transcript records the declined question as a
`tool_result` with `is_error`. Relying on the opening hook alone could
suppress retries after the session is idle.

**Withholding needs positive evidence.** The answer is "open" only when
the transcript tail holds an `AskUserQuestion` `tool_use` with no
`tool_result` after it. Every doubt is "not open", and the retry goes
out as it would without the predicate:

- no recorded path;
- a path recorded by a session other than the one behind the contact point;
- an unreadable file, or lines that do not parse;
- a record shape the reader does not know;
- a tail that does not reach the question;
- a driver without the operation.

A session that died with its question open keeps its transcript open.
The hold then stays, but there is nobody to knock: the contact point is
dead, and `SILENT` has already been written once.

### `lastActivation` — when the participant was last REACHED

Source: `src/supervisor.ts`, `lastActivation`.

`lastActivation` returns the latest valid timestamp among
`metadata.started`, `knockedAt` and `deliveredAt` for the current participant.
A failed attempt (`triedAt`) does not establish contact. If none of the
three timestamps parses, the result is `null`.

### `stallStands` — the grace window before a participant has ever spoken

Source: `src/supervisor.ts`, `stallStands`.

For an `unknown` stall, `promptobus status` and the warden use the same
rule. Let `since` be the last activation and `sent` the participant's
last bus message time. A missing activation or unreadable message history
keeps the stall.

- **No messages yet.** The participant gets a 30-second grace window
  (`SPAWN_GRACE_SEC`) from `metadata.started`. A knock cannot restart it.
  `justSpawned` requires a valid timestamp and applies the same strict
  bound to clock skew in either direction.
- **At least one message.** `sent >= since` clears the stall even at
  equality. A successful re-knock after the reply advances `since` past
  `sent`, so the same finished turn counts as stalled again, even during
  the grace window.

In tests, [`untilDelivered`](contributing.md#suite-isolation) waits for
delivery. Before asserting that a reply cleared the stall, wait for and
assert `sent >= since` separately.

### `wardenRound` — one watch round

Source: `lib/warden.ts`, `wardenRound`.

`wardenRound` passes the supplied session snapshot, driver registry and
mailbox mapping to the supervisor. Tests can substitute `knock` for one round.
`participantSlots` in `lib/store.ts` groups the primary address's slots for
counts and previews. The round skips aliases served by another task's warden.
Without a mapping, each record has one slot ([ADR-028](../adr/adr-028-participant-mailbox.md)).

The loop takes the first snapshot inside the round's failure guard.
`undefined` means no attempt yet. A full snapshot can return `null`, in
which case the next full check waits for the heartbeat. The loop clears the
session-list cache before each heartbeat and before inspecting a batch of
new or changed bindings between heartbeats. An unparsed response is uncached.
A moved wake socket prompts delivery even if the session is unchanged.
See [Guard and warden](../reference/03-cli.md#guard-and-warden) for the
Claude registration check on an unchanged binding, retry timing and the
separate inspection after a knock.

Managed-client lifetime checks reset the cache before their own snapshots
on the same Worker. An unavailable result leaves liveness unknown.
After claiming the journal seat, the loop protects setup, logging and
watcher creation with `try`/`finally`. Even on setup failure it attempts
to close the watcher and clear its own seat without aborting other tasks.
