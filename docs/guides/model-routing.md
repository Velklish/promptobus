# Native model selection

Run `promptobus models --role worker --refresh` to see the inventory, exclusions and evidence before a launch. Add `--json` for the decision document. Use `--no-probe` to read cached data without contacting clients or importing history. BB continues to require explicit selection.

<a id="the-catalog-file"></a>

## The overlay to copy

Save a policy in `~/.promptobus/model-routing.json` or the workspace's `.promptobus/model-routing.json`. Replace the example ID with a model your subscription covers. Run `promptobus models validate`.

```json
{
  "schemaVersion": 2,
  "account": {
    "codex": { "covered": ["example"], "subscription": "work" }
  },
  "caps": { "liveParticipants": { "codex": 2 } }
}
```

`covered: true` confirms all models for that client, including future discoveries. An array confirms exact IDs. A subscription label separates cached inventory, usage and exhaustion for each client. After a switch, `--no-probe` shows only readings for the selected label. Returning to a label restores its unexpired readings and any uncleared exhaustion. `--clear-exhausted` applies only to the selected account. OpenCode also checks the workspace and allowance before reusing local percentages. An unlabelled account has no comparable token history. Conflicting labels fail validation. When an overlay introduces a label, confirm coverage for that account. Review policy when switching logins because clients may expose only the plan. Unknown charges require `--allow-payg` for this launch or an explicit `payg.allow` policy. A layer that forbids standing permission cancels it. An off-allowance model remains excluded.

## Routed roles and the schema boundary

The step kinds map to the worker, reviewer and approver roles in the registry. A declared routed step inherits the restrictions on its catalog role and can have its own restrictions. Owners and teamleads use worker restrictions, reporters use reviewer restrictions. Each retains its own outcome history.

## The layers

Allow lists intersect and deny lists accumulate. For each limit threshold the lowest explicit value applies. Use `allow` or `deny` with arrays named `harnesses`, `models`, `efforts`, `tuples`, `flags` or `pools`. Copy the exact `tupleId` from `models --json`, including punctuation. Legacy catalog IDs and noncanonical strings fail validation even under `byRole`. Pool names use `cursor:auto` or `cursor:api`. Put step-specific rules under `byRole`. A named model or effort must survive all these checks. Claude aliases share policy and windows with the exact ID supplied by the driver. Cursor variant IDs in inventory bind both the full ID and the split model and effort. An expired window stops influencing the choice at reset. A reading without a reset still applies. A failed launch never authorizes switching models.

Each client has its own `account` settings. Coverage lists intersect. OpenCode combines `denySuffixes` across layers and accepts a positive integer `allowance.monthlyTokens`. Relative `capacity` values merge by window kind (session, weekly, monthly). Each multiplier must be positive and at most one billion. The smallest live cap for each harness applies. Each fresh launch reserves a seat under the task lock for every new assignment with a configured cap. The default `nearLimit.usedPercent` warns at 80 and `nearLimit.excludeAtUsedPercent` blocks at 90.

Validate a policy layer through the host. Import `routingDiagnosis` from `promptobus/integration` and call `await routingDiagnosis(host)`, or import `runPromptobus` from `promptobus/cli` and call `await runPromptobus(['models', 'validate'], { host })`. The package does not export a pure validator.

<a id="re-rating-a-row"></a>

## Starting and learning

A permitted client default starts the first assignment. When several clients qualify or the default is missing, choose once with `promptobus models initial --harness codex --model example --effort high`. The CLI remembers the starting choice per project and step. Explicit choices apply to one launch. For an explicitly named Claude or OpenCode model without a per-model list, you may request a driver-supported effort. OpenCode also verifies the variant with the holder before sending a prompt. Automatic selection can reuse that explicit initial choice. Without one it never fills in an unreported level. A selection alone carries no quality evidence.

The first successful inventory establishes a baseline. Later discoveries appear first in the offer. Reordering, outages and additional efforts do not reset it. Accept on a terminal to use that choice once. Silence and unattended runs keep the known choice. Decline with `promptobus models decline --harness codex --model example`. The CLI never launches an extra trial.

Use `promptobus models history` to inspect attempts. `done` records participant generations automatically. Record a confirmed decision for a task with the participant address, work ID and reviewed revision.

```sh
promptobus models feedback --task example --participant worker:edit --work change --revision a --outcome changes
promptobus models feedback --attempt ID --work change --revision b --outcome corrected --previous EARLIER_ID
```

Use `first` for acceptance on the first attempt, `rejected` for a quality refusal and `unknown` to withdraw a judgement. Use the original `--attempt` to correct a decision. A second turn by the same performer cannot add another vote for that work, revision and role in the same project and task. Feedback retains the step and the role it performed. A linked correction credits the performer of the new revision. BB logical acceptance records verified changes and acceptance for a bound producer. A result, delivery, cancellation or infrastructure failure alone leaves quality unknown. Assess reviews only from a separate decision about the review.

<a id="the-resolver-one-decision-and-the-three-rules-that-shape-it"></a>

## Comparing candidates

The CLI matches the exact harness, model, effort and step, plus `--complexity low|medium|high` when supplied. Within 90 days each 30 days halves the influence of a result. Five confirmed local observations for a candidate switch its comparison to this project. Ranking requires at least three confirmed observations and more evidence of first-pass success than of changes and refusals. First-pass acceptance counts more than a correction. Changes and quality refusals count against the attempt. The resolver adds two neutral observations to reduce the influence of small samples. It prints counts and scope instead of a predicted probability.

`--prefer reliability` keeps the strongest evidence first. The default compares completion time then allowance among reliable near ties. `--prefer speed` prefers shorter completion and `--prefer economy` considers remaining allowance until reset first. The internal comparison includes peers at or above 0.6 within 0.05 of the leader. Time and tokens use medians through linked corrections. Missing measurements stay unknown. Token comparisons require the same labelled subscription. A shared account delta cannot measure a participant's spend.

## Connecting local sources

Run `promptobus models connect --source codex` once per machine for each source you choose. Use `disconnect` with the same flag to stop reading it. Routing and history commands collect increments locally. No daemon reads conversations. The readers parse structured records, ignore prose and code and retain opaque project and session keys. No learned data is uploaded.

| Source | Local input | Evidence boundary |
|---|---|---|
| `codex` | `CODEX_HOME/sessions` rollout JSONL | Turn context and per-step token counts. A missing counter leaves the total unknown. |
| `bb` | `bb thread list` and paged `bb thread log` | The unique local ID from `bb machine list --json` must match the connection and each thread’s `environmentHostId`. At most two log pages per invocation. Scope identifies the turn. Provider snapshots or fallback events identify models. A request alone cannot do so. |
| `claude` | `CLAUDE_CONFIG_DIR/projects` assistant messages | Message ID and model. Unresolved aliases carry no model-specific quality. |
| `cursor` | `CURSOR_CONFIG_DIR/projects/*/agent-transcripts/*/*.jsonl` | Undated rows are skipped. Missing model or effort prevents an exact match to a named variant. |
| `opencode` | `XDG_DATA_HOME/opencode/opencode.db`, read only | Assistant messages, provider/model, variant and available per-message totals. |

With no environment override the readers use the client's standard home. Existing conversations supply no quality without linked feedback. Supply `--role` when classifying external work. `promptobus models history --clear` clears learning and sets a cutoff so reconnecting cannot restore older observations. Source permissions survive. Use `models history --no-probe` to see stored observations without contacting any client. The separate descriptive journal remains available to `promptobus stats`.

## Adapters and telemetry

### Claude Code adapter: what the probe reads

Source: `lib/model-routing/adapter-claude.ts`.

Claude Code availability adapter: what the account can do with the `claude`
binary on this machine, right now. The verdict shape and the rules it answers
under are the contract ([model-routing.ts](../../src/model-routing.ts)); this
file is only the harness half of it.

The probe takes two reads and no model turn. Binary and version come from the host
(`resolveToolBin`) — ADR-005 says an adapter reports `binary_missing` from its
verdict rather than searching `PATH` itself — and auth comes from `claude auth
status --json`, the one non-interactive check the binary offers today.
Measured 2026-09-05 on `claude` 2.1.251: three runs, 0.86 / 1.17 / 1.36 s wall,
exit 0, a JSON object whose `loggedIn` boolean is the one field the adapter reads.

**The auth check is spawned asynchronously.**
The preflight runs the adapters together and holds ONE budget beside them, as a
timer racing their promises. A `spawnSync` here would block the event loop for
its whole run, so that timer could not fire while this adapter worked and each
blocking adapter would get the full budget again after its neighbours — the
ceiling of the run would become their sum, which is the opposite of what
`timeoutMs` promises. So: `spawn`, a deadline taken as the first line of the
probe, and a kill of our own when it passes. The suite watches this with a
check that a timer scheduled beside the probe still fires while it runs.

**Nothing here runs `claude` with a bare word.** An unrecognised word after the
binary name is not an unknown subcommand — it is taken as a PROMPT, and a probe
that guessed at one would start a paid turn on the person's plan. So the argv is
a subcommand `claude --help` lists with flags `claude auth status --help` lists,
and a probe that wants a new fact reads those helps first.

**The inventory is not a binary listing.** The binary publishes no model list at
all: no `models` subcommand and no `--list-models` (measured 2026-09-05 by the
catalog track on the same build). Its help text publishes `--model` aliases;
the driver supplies the full model IDs it accepts and those aliases. Its lift
default does not establish a client preference. The static inventory is independent of the binary's version label;
actual CLI/API unavailable-model errors remain authoritative.
These facts arrive as an argument because the driver owns them beside its
lift default; the adapter cannot import the private driver through the registry
([promptobus-adapter.test.mjs](../../test/promptobus-adapter.test.mjs)).

The host's version field has the same telemetry boundary:

<!-- quote:../reference/02-host.md -->
```markdown
The version label is telemetry; it does not filter Claude's static inventory or admit requested effort.
```
<!-- /quote -->

**Where the tier and the windows come from, measured 2026-09-06 on 2.1.251.**
[ADR-005](../adr/adr-005-ten-point-scale-absolute-bands-calibrate.md): the
source Claude Code's own `/usage` command reads is reachable with the
credentials the CLI already holds, and costs no turn. Measured 2026-09-06.

  • **the tier is offline.** The credential record — a keychain generic
    password on macOS, `~/.claude/.credentials.json` elsewhere — carries
    `rateLimitTier` beside the token, so `{ name, source: 'credentials' }` needs
    no request at all. `/api/oauth/profile` is asked for it ONLY when the record
    names none, and then the source is `probe`;
  • **the windows are one GET.** `/api/oauth/usage` answers `limits[]`, whose
    rows are `session`, `weekly_all` and `weekly_scoped` — the last one a
    per-model weekly row that names its model by DISPLAY name. The lengths are
    the kinds' own (five hours, seven days) and `percent` is the used share.

So `available` is reachable now, and the word keeps its meaning: auth, model AND
limit confirmed. A logged-in account whose limit could not be read is still
`unknown` / `quota_unknown`, which leaves the remaining allowance unknown. An unreadable login check returns `probe_failed`. Cached inventory cannot confirm a login.

**The token is read, used once as a header, and never written or refreshed.**
`refreshToken` is not even parsed out of the record — `credentialRecord` below
picks three fields and no more — and a token past its `expiresAt` answers
`quota_unknown` with the tier still
reported — never a refresh, because refreshing rotates the person's credentials
under Claude Code's feet. Nothing token-shaped reaches a verdict, a message or
the cache.

**The keychain read and the HTTP call arrive as parameters**, the way the Codex
adapter takes its launch context: `claudeAvailability` defaults them to the live
implementations, and the suite hands in its own — so no test touches the network
or the person's keychain, and the seam is the same one the binaries already use.

What of the auth answer reaches the verdict is ONE boolean. The same JSON also
carries an email address, an organisation id and its name, and none of them may
travel: `message` is the only free-text field that reaches disk, and the cache
promises to hold no email and no open account id.

### Cursor adapter: what the probe reads

Source: `lib/model-routing/adapter-cursor.ts`.

Cursor availability adapter: what the locally logged-in Cursor account can do
right now. The driver ([driver-cursor.ts](../../lib/driver-cursor.ts)) declares it as
`availability`, the preflight ([preflight.ts](../../lib/model-routing/preflight.ts)) runs it, and the
verdict it answers is one harness entry of the availability snapshot.

Two binary calls and nothing else: `status` for auth, `models` for the
inventory. Neither starts a session, neither writes, and neither touches the
availability cache — the cache is read and written around this module.
Everything about a RUNNING Cursor participant — the tmux pane, `persist`, the
transcript — lives one floor below in [cursor-persist.ts](../../lib/cursor-persist.ts)
and is none of this file's business: an adapter answers about the ACCOUNT,
before any session exists.

**The quota source is not the binary — it is the dashboard's own call.** The
binary names no limit. A spike on 2026-09-06, recorded in
[ADR-005](../adr/adr-005-ten-point-scale-absolute-bands-calibrate.md), showed
`POST <backendUrl>/aiserver.v1.DashboardService/GetCurrentPeriodUsage`
answers the account's billing cycle with the CLI's own token, and costs no turn.
So a successful probe is `available` now — auth, model AND limit confirmed — and
every path where the limit could not be read is still `unknown` /
`quota_unknown`, which leaves the remaining allowance unknown.

**One cycle, two pools, and that is the shape the harness has.** The answer
carries ONE window — `billingCycleStart` to `billingCycleEnd` — and two
percentages inside it: `autoPercentUsed` for Cursor's own models, which the
answer lists in `autoBucketModels`, and `apiPercentUsed` for named third-party
models. ADR-005 writes that as two windows of the same length with a pool
scope each: the `auto` pool names the ids it covers, and the `api` pool names
none because it is the complement and a list of everything else is not a fact
any harness stated.

**`autoBucketModels` is not the only place Cursor says which pool a model is
billed to, and it is not the current one.** Measured on the owner's account on
2026-09-06: one turn on `cursor-grok-4.6-medium` moved `autoPercentUsed` and
not `apiPercentUsed`, while the bucket list named `grok-4.5` and no `grok-4.6`
before or after. `POST <backendUrl>/aiserver.v1.DashboardService/GetAggregatedUsageEvents`
states the same thing per model — `tier: 2` is the Auto bucket, `tier: 1` the
api pool — for every model with an event this cycle, so the `auto` scope is the
UNION of the two, and a model with neither a row nor a bucket entry stays in
`api`. That third call is optional in the way the policy call is: without it
the bucket list is the whole answer, which is what this adapter did before —
though a live hang on it drains the shared budget and costs the policy call's
note as well.

**The token is read and never written.** `cursor-access-token` in the keychain
FIRST — that is the credential the spike measured this call answering — and
`CURSOR_API_KEY` in the environment only as a fallback, because nothing
measured says DashboardService accepts an API key at all. Which of the two was
used travels with the token, and it decides what a refusal means.
`cursor-refresh-token` is never asked for. `~/.cursor/cli-config.json` is read for ONE field, the backend URL — the
same file carries the account's address and ids, and nothing here parses them.
The token reaches one `Authorization` header and no verdict, message or cache
file.

**The keychain read and the POSTs arrive as parameters**, the way the Codex
adapter takes its launch context: `cursorAvailability` defaults them to the live
implementations, and the suite hands in its own, so no test touches the network
or the person's keychain.

Both commands print ANSI colour even when stdout is not a terminal (measured
2026-09-05 on `cursor-agent` 2026.09.02-c22c1a3), so everything is stripped
before it is looked at.

**Nothing read here reaches `message`.** `status` prints the account address
on success; the adapter counts and classifies, and writes its own diagnosis.
The verdict `message` is the only free-text field that reaches the cache file.

### Codex adapter: what the probe reads

Source: `lib/model-routing/adapter-codex.ts`.

Codex availability adapter: what the account can do with `codex` right now,
answered from a fresh `codex app-server --stdio` that is closed again without a
thread and without a turn.

**Why a second gate at all.** The start path in [codex-session.ts](../../lib/codex-session.ts)
already refuses a lift on a spent limit, but it refuses INSIDE the lift, after
the holder process, the socket and the thread are being set up. The resolver
needs the same fact BEFORE it picks a harness, and it must be able to ask about
three harnesses at once for less than the price of one lift. So the two gates
stay two, and what they share is the reading of the protocol
(`rateLimitReached`, `listedModels`), not a copy of it.

**Where the limit comes from, measured on codex-cli 0.146.0.** The
`account/rateLimits/updated` notification the start path waits for does NOT
arrive after `initialize` alone — waits of 10 s and 30 s on a live account saw
only `remoteControl/status/changed`. It is a request that answers:
`account/rateLimits/read` is in the binary's own method list and replies at once
with the same snapshot. So the request is the source, and the bounded wait for
the notification stays as the path for a binary that does not have the method —
the shape the brief for this task described, kept where it still applies.

When the fallback notification does arrive, the holder's debug journal records `debug event account/rateLimits/updated payload=<full JSON>`, while the session record keeps the latest payload as `rateLimits`. A live 0.164.0 worker notification carried nested `rateLimits.primary.windowDurationMins: 10080` ([captured payload](../../test/fixtures/codex-app-server/0.164.0/README.md)); the missing-method fallback itself remains unmeasured because this binary supports `account/rateLimits/read`.

**Two neighbouring methods this file must never call.** `getAuthStatus` answers
`{ authMethod, authToken, requiresOpenaiAuth }` — it would be a crisper auth
signal and it hands back a TOKEN, and this module's `message` is the one free
text that reaches disk. `account/read` answers the account E-MAIL beside the
plan. The verdict is built from limits and model names, and neither of those
two is asked.

**That is why the tier is read where it is.**
`account/read` would name `planType`, but the same
field is already inside the answer to `account/rateLimits/read`, which this
probe makes anyway (measured on codex-cli 0.146.0, and the spike document has
the shape). So the tier is taken from the call already being made, and the call
that would hand over an address is still not made at all: one fewer request,
one fewer thing that could put an identity in front of a module whose whole job
is to keep one off the disk. A snapshot that names no `planType` reports no
tier, which is what "the harness names no plan" means.

**Stderr is not a channel here.** app-server writes
`ERROR codex_models_manager::cache: failed to load models cache: missing field
'base_instructions'` on a perfectly good run, so a probe that read stderr as a
verdict would call a working account broken. The child gets no stderr pipe at
all: what is not connected cannot be misread.

### OpenCode adapter: what the probe reads

`opencodeAvailability` (`lib/model-routing/adapter-opencode.js`) reads the binary, the model list, and local usage. It does not start a session, and it does not read a server quota. Auth stays with the lift: a version line still means the binary answered.

**The windows are a local estimate against an allowance you declare.** `opencode stats` has no 5-hour flag. The probe asks `--days 0` for today and `--days 7` for the week, both with `--models --json`. The text table truncates ids (measured on opencode 2.0.20, 2026-10-29), so JSON is the parse. Token totals are input, output, reasoning, and both cache fields, which matches the tokens column of the text table. A named row with a missing or non-numeric part fails the parse. Each model gets a `session` window of 18000 seconds and a `weekly` window of 604800 seconds. Used percent is the period's tokens over 20 percent of `account.opencode.allowance.monthlyTokens` for the short window, and over 50 percent for the week. There is no default allowance. Missing percentages remain unknown. A local-estimate window has no confirmed reset, so it cannot enter pace comparisons.

**Free and contributor ids are excluded even when named.** A model id ending in `-free` or `-contributor` carries `off-allowance`. The resolver denies that flag even when the overlay does not name it. `account.opencode.denySuffixes` adds further suffixes.

### Participant telemetry: the collecting half

Source: `lib/model-routing/telemetry.ts`.

<!-- quote:../../README.md -->
`promptobus done` writes one local telemetry record per recorded harness generation of a participant with a model, plus teamleads and the root orchestrator with a recorded session identity or model.
<!-- /quote -->

The file stores one JSON Lines record per harness generation under those conditions.
A re-bound participant contributes its closed generations and its current
generation; an explicit unrouted `--model` lift also contributes a record.

The journal records the measured duration, tokens, review rounds and shared windows. A participant needs a separate judgement before it contributes quality.

**This file is the second disk boundary of routing, and it obeys the first
one's rules** ([cache.ts](../../lib/model-routing/cache.ts)). It writes into the same account-scoped
directory, mode `0600`, and it PROJECTS field by field onto a closed shape
(`schemas/model-routing/telemetry.schema.json`) rather than spreading anything
it was handed. That matters more here than in the cache: the source is not an
adapter's verdict but a participant record and a task journal, and those hold
a repository path, a worktree, a session ref, a branch name and every message
body of the run. None of them is a field below, and a record carrying one
stops validating.

An end-of-run window delta needs a fresh window reading. A failed or timed-out
probe can leave old windows visible for routing, but telemetry does not treat
those retained percentages as a new end measurement.

The Codex rollout is not a throughput-sidecar producer. At close, telemetry reads usage only from the exact recorded session log: Codex cumulative `event_msg.token_count.info.total_token_usage`, or Claude's distinct `assistant.message.usage` records. A Codex teamlead's root address uses its child orchestrator's registry entry after reciprocal journal and exact session ownership checks. Same-harness relifts preserve distinct session identities in private telemetry history, including both linked teamlead records; a reviewer rebind freezes that history on its own generation. Missing identities, logs or boundaries leave counts null with a sanitized reason. See [Participant telemetry](../reference/03-cli.md#participant-telemetry) for the token fields and `stats` report.

The normalized Codex usage records are fixtures of [0.146.0](../../test/fixtures/codex-app-server/0.146.0/TokenUsage-0.146.0-2026-09-12.json) and [0.156.1](../../test/fixtures/codex-app-server/0.156.1/TokenUsage-0.156.1-2026-09-25.json). On codex-cli 0.156.1, `token_usage_record` also carries output tokens and `task_complete` carries `duration_ms` and `time_to_first_token_ms`. A fresh one-response turn on 2026-09-25 had 10 output tokens, 4717 ms duration and 4329 ms to first token. A second fresh turn had 39 output tokens, 12142 ms duration and 3850 ms to first token; the 8292 ms difference included a measured 2881 ms wait for a `sleep 3` command and a later model response. Neither the full duration nor the difference is model-active generation time, so usage logs remain excluded as throughput evidence. Claude's usage records have the same gap; Cursor supplies output tokens without a generation duration. A rate computed from turn wall time is not a model-active throughput observation. No stable bus-facing observation supplies model-active time or a direct rate.

At close, `telemetryRecords` projects the journal-only timing before cleanup: `idleSec` covers mailbox wait intervals and `deliveryLatencySec` covers canonical message timestamp to mailbox-taken delivery. The typed `promptobus/telemetry` entry exposes `telemetryStats(host).summary`, which groups persisted rows by opaque task key and role, reports wall-clock time and bus traffic as `busMessages`, and names the role with the largest wall-clock total as `bottleneckRole`. Run-wide quota deltas stay in `quotaEvidence` with harness/window coverage; `quotaCostPercent` remains null for every role, with `ambiguous`/`unavailable` state when overlap or incomplete evidence prevents attribution, and `ambiguous` is derived only from validated measured quota coverage; a same-harness record without a matching window counts as unavailable, malformed windows contribute no quota evidence, and an absent or invalid scope is never treated as account-wide. Per-role numeric fields require complete record coverage, and an incomplete wall-clock field leaves `bottleneckRole` null.

Each new record names the step beside its catalog role. A saved routed role survives a later change to the step's kind. Older records without `step` use the recorded role.

These fields are descriptive run evidence, not model-active time or money. Missing timing or quota evidence is `null`/`unavailable`, and the summary does not invent a model-turn count or attached-session spend; rows survive task-journal pruning.

Task and participant keys are opaque digests, not session identities. The task key exists so
records of one run can be told from records of another, and the slug a
person typed does not travel. It is a truncated SHA-256 with no salt — stable
across installs of one account, which is what makes the grouping work, and
therefore NOT a claim that the id cannot be guessed back: a task id is short
and low-entropy, and anyone holding both the file and the workspace could
match one against the other. The claim is the narrow one — the id is not IN
the file — and the file is the account's, mode 0600, exactly as the cache is.

**Written at `done`, and not at `dismiss`.** A dismissal can precede another
assignment to the same address, so it does not append telemetry. At `done`, each
closed harness generation with a model contributes a row, followed by the current
generation. The current row's `dismissedBeforeDone` records whether that
participant was dismissed when the task closed.

**No lock, unlike the cache.** The cache write is a read-merge-write and loses
a neighbour's entries without one; this is an append of whole lines, which is
what JSON Lines is for. Two `done` calls at once interleave records and lose
nothing.


### `limit-hit-at-start`: when a lift fails on a limit spent since the preflight

Source: `lib/liftoff.ts`, `liftoffParticipant`.

`persist(session, state, sessionId)` — write the participant into the journal. Called
on ANY check outcome, including a dead spawn: a repeat lift at the same address is a
normal restart, and without a write it would hit "directory taken, and the participant
is not in the journal". The check outcome goes as the second argument:
`applyParticipant` replaces the record whole, and without the outcome a "no session"
refusal would clear the reviewer's `pending` mark. Third — the FULL session identifier
(review note): the address-ownership gate checks equality against it, while the short
id is parsed from free-text output and is only good as a prefix. `launchFailNote` and
`deadNote` are refusal routes, different per role; `awaitOptions` is a test seam.
`sayLimit(output)` — the late-start hook. A lift can fail because the account's
limit was spent between the availability preflight and this launch, and the only
evidence of that is the harness's own words in `output`. The hook is called on
the two branches that HAVE those words — a non-zero exit and a session that never
came up — and on no other: a lift that worked said nothing about a limit.

It RETURNS the line to append to the refusal, or `''` when it marked nothing. The
preflight reads this cache mark on the next routing decision. A mark with a readable
reset expires at its reset time; `promptobus models --clear-exhausted <harness>` clears a
reset-less mark. The refusal names the mark so the person knows which state the
next decision will read; the words are the driver's, because the file and the
command are its own.

It has to be called from HERE rather than by a caller catching a refusal, because
`fail` ends the process: past that line there is no caller left to classify
anything. The classification itself is not here — this file knows the lift, and
what counts as a limit refusal is the driver's own pattern.

**A refusal the hook classified leaves as a typed error, not through `fail`.**
`limit-hit-at-start` is a published routing code ([03-cli](../reference/03-cli.md)),
and a code nothing raises is a vocabulary a consumer cannot branch on.
So the two branches that HAVE the harness's words throw a `PromptobusError` with
that code — and they throw it on exactly the condition the hook reports: a
non-empty line, which the hook returns only after the cache mark was WRITTEN.

That is what the code means, both halves at once: the limit was hit AND the
harness is now marked exhausted. A limit refusal whose mark could not be written
— an unreadable routing path, a directory that refuses — returns `''` from the
hook and leaves through `fail` with no code, which is the honest reading: there
is no mark for a consumer to act on, and the person gets the same diagnosis
either way. The CLI catch prints a `PromptobusError` as one line and exits 1,
exactly as `fail` does; what the code adds is on the way past a consumer.


### Preflight: running the adapters together under one budget

Source: `lib/model-routing/preflight.ts`.

Availability preflight: ask every declared harness what the account can do
right now, all at once, under one budget, and hand back the availability
snapshot the resolver reads.

Four decisions shape this file.

**The binaries are resolved here, before the race, not inside each probe.**
`resolveToolBin` is synchronous by contract and a host may start a process in it,
so a probe that called it would hold the event loop and stop the very timer that
bounds the run. One resolve per declared binary, up front, under the same
deadline, and each adapter is handed its answer ([model-routing.ts](../../src/model-routing.ts)
`ProbeRequest.toolBin`).

**One budget for the whole run, not one per harness.** Adapters run in
parallel, so each is given the whole budget as its own ceiling and the run ends
when the budget does. A harness that has not answered by then is `unknown` /
`probe_timeout` and does not hold the command: a person waiting on `spawn` pays
once for the slowest harness, not once per harness.

**The cache is consulted before the adapters, not after.** A live entry means no
probe at all unless `--refresh` is set. A routed lift rechecks a held exhaustion
with a known reset time, so a plan upgrade can restore availability before that
time. A failed recheck keeps the exhaustion. A reset-less exhaustion is sticky
([cache.ts](../../lib/model-routing/cache.ts)).

**`--dry-run` without `--refresh` never probes.** It keeps a live timed
exhaustion from the cache even when a routed lift would recheck that exhaustion.
A dry run answers without starting harness binaries or waiting on probes.
A harness with no live entry then reports `unknown` /
`stale_cache` — reported, never silently taken as available.

Flags are the CLI's words; this module takes `refresh` and `dryRun` as options
and knows nothing about argv.

#### Killing a probe's child: why three lines and not one

The Claude Code, Cursor and Codex adapters end a timed-out launch the same way.
**The kill alone does not end the wait.** `close` fires when the last
stdio pipe closes, not when the child dies, so a grandchild holding the inherited
pipe keeps the probe pending long after the signal. Measured live on 2026-09-05
against a `#!/bin/sh` wrapper whose `sleep 5` held the pipe: a 300 ms deadline gave
the right verdict 5.2 s late — exactly the overshoot the deadline exists to prevent.

So each adapter does three things, and they are three different jobs. It ANSWERS at
the deadline, which is the timing the check is about. It `destroy`s the pipes and
`unref`s the child handle, so a process the harness left behind cannot hold the
event loop open after the run is over. And the signal is `SIGKILL`, not `SIGTERM`:
the budget is already spent by the time the timer fires, and a child that ignores a
polite signal would spend the rest of the run's ceiling on top of it. Either of the
first two would incidentally unstick the other's symptom, which is why deleting one
as redundant reads as safe and is not.

A signal the mechanism did not send is a different fact again: a crash or a person's
`kill`, never the budget. Reporting it as `probe_timeout` would hide a harness that
dies on every probe behind a code that reads as "the machine was busy", so the
adapters carry their own `timedOut` flag, set by their own timer and by nothing else.

<!-- quote:../reference/03-cli.md -->
The Codex and Cursor timeout fixtures require a descendant's readiness receipt
after a successful write to inherited stdout and before advancing the adapter's
deadline.
<!-- /quote -->

Each fixture bounds readiness on a real clock. Its negative control confirms that
the descendant started but withholds the receipt from the same readiness gate.
After advancing the 700 ms adapter budget on a controlled clock, the test gives the
caller the remaining time under its 2000 ms ceiling on a real clock. It samples
pipe handles before releasing the descendant. Teardown waits up to 10 seconds for
the descendant to confirm that it closed stdout, even if readiness failed. This
checks the adapter's timeout and cleanup paths, not provider startup speed.

### The availability cache: the first disk boundary of routing

Source: `lib/model-routing/cache.ts`.

The availability cache keeps the last snapshot between commands so that a routed
`spawn` does not have to re-probe every harness each time.

**This file is the disk boundary of routing, and it is the one new file that can
leak.** Two rules hold it, and both are gates rather than intentions:

  • mode `0600` and a temp-file-plus-rename write — a parallel reader never sees
    a truncated file, and a process that dies mid-write leaves the previous one;
  • a verdict is PROJECTED onto the closed snapshot shape before it reaches
    disk. `snapshotEntry` copies the declared fields and nothing else, so a
    token, an email or an open account id an adapter put beside them does not
    travel. The shape is not this file's invention — it is
    `schemas/model-routing/snapshot.schema.json`, whose every object is closed
    precisely so that a document carrying such a field stops validating.

The file is named by the host (`routingPaths().cacheFile`) and is account-scoped:
auth, model inventory and the remaining limit belong to the account the harness
binary is logged into, and the same account is reached from every checkout on
the machine. `promptobusHome()` — the per-workspace task store — is not used
here at all.

It carries no account key. v1 assumes ONE locally authenticated account per
harness (ADR-005), so there is nothing to tell apart; the snapshot schema keeps
a `fingerprint` slot for the day that changes, and the rule that comes with it
is that the key must be opaque and one-way.

**Expiry makes availability unknown but preserves the readings.** If the cache
entry expires and no probe runs, preflight returns `unknown` / `stale_cache`.
It retains the last model inventory and window readings, where present, with
their original `checkedAt` timestamps (and thus their original age), and labels
their source `cache`, not `probe`. The resolver can still use a retained measured
percentage; it is a last-known reading, not fresh telemetry or confirmation of
current availability.

To check the age of a reading, inspect the harness entry’s `checkedAt` in
`cache.json`. Run `models --refresh` to request a new reading. If the probe
fails, check the timestamp before relying on any retained usage data.





### The routing contract types

Source: `src/model-routing.ts`.

Availability adapter contract: how ONE harness answers "can this account run
right now". The preflight ([preflight.ts](../../lib/model-routing/preflight.ts)) runs every adapter
in parallel under one budget and turns their verdicts into the availability
snapshot the resolver reads; the cache keeps that snapshot between commands.

The contract is declared here rather than inside the driver contract because it
is a different question with a different lifetime: `Driver` is about a session —
start it, look at it, wake it, stop it — while an adapter answers about the
ACCOUNT, before any session exists. A driver carries its adapter (`availability`
in [driver.ts](../../src/driver.ts)) and both go out of the same entry point, so an author
implementing a harness still reads one import.

What is not here, on purpose: the shape on disk. The snapshot is pinned by
`schemas/model-routing/snapshot.schema.json`, and that schema — not this file —
is what a written cache is validated against. Every object it declares is
CLOSED, which is the mechanism that keeps a token off disk: the writer projects
a verdict onto the declared fields, and anything an adapter added beside them
never reaches the file.


### `markExhausted` — marking a harness exhausted when a lift fails on a spent limit

Source: `lib/model-routing/cache.ts`, `markExhausted`.

Late-start hook: a driver whose session failed to start on a limit reports it
here, and the harness is exhausted from that moment.

The evidence chooses the code, and `reason` is how a caller states evidence this
function cannot see. Left out, it is derived as it always was: a reset the harness
named makes it `subscription_exhausted`, and the entry expires by itself at that
time; no reset makes it `manual_exhaustion`, the sticky kind, which only
`--clear-exhausted` lifts.

**The derivation is not the whole vocabulary, which is why the argument exists.**
A harness can say the limit RESETS and name the time in a person's words and a
person's timezone ("resets at 3pm"): that is a subscription limit with a reset
nothing may parse, and it is `subscription_exhausted` with `resetAt: null` — a
combination the derivation cannot express. Without the argument the one caller
with that evidence wrote its entry through `writeEntries` instead, and one fact
had two doors into the cache.

A `resetAt` that IS readable still expires the entry by itself, whichever reason
carries it; with none, both reasons are the sticky kind, and the reason then says
who the limit belongs to rather than when it comes back.

`source` is `probe`: the harness itself said so — it was asked to start and
answered — even though nothing here started a preflight.

The mark is per HARNESS, not per tuple: the availability snapshot has no tuple
dimension, and a limit is an account fact rather than a model one. A tuple the
run must avoid for another reason is the resolver's business.

### `scopeOf` — what a window binds, projected onto the closed scope shapes, or undefined

Source: `lib/model-routing/cache.ts`, `scopeOf`.

What a window binds, projected onto the closed scope shapes, or `undefined`
when the value is present and is none of them.

`undefined` rather than `null`, and the difference is the whole point: `null`
is a CLAIM — this window binds the whole account — and an unreadable scope is
not evidence for it. So a garbled scope takes its window with it (see
`windowOf`) instead of being quietly widened into an account-wide limit, which
would make the resolver apply somebody's per-model weekly cap to every tuple
of that harness.

A model scope may arrive without `models`: the adapter holds the driver's
dictionary and could not resolve the harness's display name to ids. That
window stays — it is printed for a person and binds nothing — and the resolver
matches by exact id, so it never guesses a family (ADR-005). An `auto` pool
without its list is the other way round: the harness publishes that list, so
its absence is an adapter fault and the window goes. An `api` pool carries no
list at all, being the complement, and one attached to it is dropped with the
window rather than kept as a second, quieter claim.

Exported for the same reason `modelList` is: the telemetry record carries a
window's scope into a second file, and a second projection of one schema shape
is a second set of rules about it.


### `autoPoolModels` — the inventory ids the auto pool covers

Source: `lib/model-routing/adapter-cursor.ts`, `autoPoolModels`.

The inventory ids the `auto` pool covers.

`autoBucketModels` names FAMILIES — `composer-2.5`, `cursor-grok-4.6` — while
the inventory names ids with the effort level and the speed tier baked into
them (`cursor-grok-4.6-xhigh-fast`). ADR-005 requires a scope that covers
models to name them by id, because the resolver matches exactly and infers
no family; so the family inference happens here, in the module that holds both
lists, and what travels is ids.

Two ways an id joins the pool through the bucket list, and the rule says
which: the id is a bucket name, or it starts with a bucket
name followed by a hyphen. The hyphen is the whole of the second rule — without
it `vega` would claim `vegabond-3` — and a bucket name that matches no id
contributes nothing rather than being carried as a guess.

**And a third way, because the bucket list lags Cursor's own billing.**
`tiered` is the set `autoTierModels` read off the aggregation, and an id in it
joins the pool whatever the bucket list says. It is a UNION and never a
subtraction: a model the bucket list names stays in the pool even with no event
this cycle, because that list is the harness's own statement about the pool and
an absent row is an absent measurement rather than a denial.

An empty answer means no `auto` window at all: the schema requires the list on
that pool, the harness publishes it, and its absence is this adapter's fault
rather than a limit to report.

### `rateLimitWindows` — the subscription windows of a snapshot, normalised

Source: `lib/model-routing/adapter-codex.ts`, `rateLimitWindows`.

`id` is the name the payload gives the window — `primary` and `secondary` — and
nothing here renames them into hours and days. The adapter reads the length from
`windowDurationMins` × 60, or from `lengthSec` when the minutes are absent.
A window whose `usedPercent` is not a number is left out.

The length determines `kind`: seven days or longer is `weekly`; a shorter
positive length is `session`. The `primary` and `secondary` names are retained as
ids, not used to override a supplied duration. A window without a usable duration is left out of the snapshot:
ADR-005 requires `lengthSec` for pace, and the adapter does not invent it.
Neither kind binds a model, so `scope` is `null`, the account.

A snapshot that names no window at all but carries the numbers at its own top
level is one window, and it is `primary`. That shape is not invented here:
`rateLimitReached` counts the snapshot itself among the windows it checks, and
`rateLimitNote` reads `snap.primary?.usedPercent ?? snap.usedPercent` — the
flat form has always been the primary window written without its name. Losing
it would discard a usable limit measurement. A lengthless flat form is omitted
from `windows`, while `reachedResetAt` still carries the exhaustion's reset.

### `spentWindow` — the account-wide row that is spent, or none

Source: `lib/model-routing/adapter-claude.ts`, `spentWindow`.

The account-wide row that is spent, or `null` when none is.

**Account-wide only**, and that is a reading of ADR-005 rather than of the sentence "a window at 100 %". `exhausted` is a statement about the
HARNESS — it takes every tuple on it out of routing — and a `weekly_scoped` row
at 100 % says one model family is spent while the rest of the account runs. A
spent scope travels as the window's own `usedPercent`, which is where the
resolver reads it per tuple; a spent session or weekly-all window is the
account, and that is this verdict.

**`is_active: false` on a percentage is not an exhaustion**, and this is the one
place the flag is read. The paragraph above says the flag adds nothing to a
WINDOW, and it does not — every window is carried and the pace is computed per
tuple. It says something here: a row the harness marks inactive is one that is
not binding the account right now, and reading a spent inactive row as
`exhausted` would take every Claude tuple out of routing on a limit that is not
being enforced. So a percentage exhausts only a row the harness has not marked
inactive.

`locked_reason` is a separate fact and is NOT qualified by the flag: it is the
endpoint saying the account may not spend that row at all, which is a state
rather than a moment, and an inactive locked row is still locked.

### `usageWindows` — the usage answer as ADR-005 windows

Source: `lib/model-routing/adapter-claude.ts`, `usageWindows`.

`limits[]` is the general shape and the only one read: the top-level `five_hour`
and `seven_day` objects duplicate two of its rows, and the neighbouring keys with
odd names are experiments. A row whose `percent` is not a number is not a window
and is left out — the snapshot projection would drop it anyway, and dropping it
here is what keeps the count in the message honest.

`usedPercent` is capped at 100 rather than dropped above it. The schema's range
ends there, and "spent" is what a value past the end means; losing the window
would lose the fact along with the number.

A `weekly_scoped` row takes its id from the model's display name, because two
scoped rows would otherwise collide on `weekly` and the second would be dropped
as a duplicate.

**`is_active` is read by nothing here, and that is not an oversight.** It marks
the row that binds RIGHT NOW, which is a question the snapshot does not ask an
adapter: every window is carried. ADR-005 takes `remaining` as the largest
`usedPercent` over the applicable windows and names the binding window per
candidate tuple. A flag saying which row binds the account as a whole would be a
second, coarser answer to a question two consumers already answer per tuple.

### `resolveBins` — resolve the binary of every harness about to be probed, BEFORE any adapter

Source: `lib/model-routing/preflight.ts`, `resolveBins`.

Resolve the binary of every harness about to be probed, BEFORE any adapter
starts, and hand each one its answer.

**This is why the call is here and not in the adapters.** `resolveToolBin` is
synchronous by contract and a host is free to start a process inside it — this
package's own Cursor driver says its host asks `--version` with a 15 s ceiling.
Called from inside a probe, such a resolve holds the event loop: the budget timer
below cannot fire, the neighbouring adapters cannot make progress, and each
adapter's own kill timer is stopped too, so the ceiling of the run becomes the sum
of the resolves instead of one budget. No adapter can fix that from its own side.
Resolved here, the cost is paid once per binary, in one place, outside the race.

It is paid under the SAME deadline, and that is the second half of the fix: a
resolve that spends the budget stops the loop from resolving any more, and the
harnesses it never reached are reported rather than waited for. The one resolve
already in flight cannot be interrupted — nothing interrupts a synchronous call —
so the run may outlive its budget by that one resolve and by no more.

The answer is memoised by tool NAME: two harnesses that name one binary cost one
resolve. A host that throws is not a verdict here — `null` travels to the adapter,
which says what a missing resolve means in its own words.

When that answer carries no `version` and the adapter declares `readsVersion`,
`resolveBins` calls the optional `readToolVersion(name, bin)` once for the
binary. Claude's adapter declares it; Cursor's and Codex's do not. The
standalone host does not switch on the name: one `<bin> --version`, a 5 s
ceiling, and the raw line or nothing. A timeout, a non-zero exit, or empty
stdout leaves `version` absent and is not remembered. A usable line is
remembered, so a later resolve in the same process does not ask again. A host
that already filled `version` is not called.


### `claudeAvailability` — the adapter a driver declares as availability

Source: `lib/model-routing/adapter-claude.ts`, `claudeAvailability`.

The adapter a driver declares as `availability`.

`inventoryOf` returns the driver's static dictionary when the account is logged
in. It lists full IDs and aliases independent of the binary's version
label. The adapter passes the resolved version as an argument, but the shipped
dictionary does not filter on it. Actual CLI/API unavailable-model errors remain
authoritative. The driver supplies the function so the lift and probe read one
dictionary.

`scopeIds` is the second half of that dictionary: the display names the harness
prints on a model-scoped limit row, and the ids each resolves to. It travels the
same way and for the same reason — a copy inside this file would outlive a
repin of the driver's own tables and go on naming an id nobody points at.

`deps` is the seam for everything that leaves this process without being the
harness binary: the keychain read and the two GETs. It defaults to the live
implementations, so the driver declares the adapter exactly as it did; the suite
passes its own, which is what lets every branch above be checked without a
network or a person's keychain.

### `scopeModels` — resolving a scope display name to model ids

Source: `lib/model-routing/adapter-claude.ts`, `scopeModels`.

The model ids a scope's display name resolves to, or `null` when it resolves to
none.

A `weekly_scoped` row names its model the way a person reads it — "Fable" — and
ADR-005 asks the adapter to resolve that into ids, because the resolver matches
by exact id and infers no family. The table is the driver's and arrives as
an argument, beside the inventory and for the same reason: it is one more
reading of the dictionary the driver owns, and a copy of it here would go on
naming an id nobody points at after a repin — silently, because a scope
resolving to a stale id binds no row and prints no complaint.

A name the table does not carry resolves to `null`: the window then stays in
the snapshot, is printed for a person, and binds nothing, which is ADR-005's
own rule and why the table may be short without being wrong.

The answer is a fresh array on every call: it travels into a verdict, and a
shared one would let a caller edit the driver's table.

### `snapshotEntry` — one harness entry, projected onto the closed snapshot shape

Source: `lib/model-routing/cache.ts`, `snapshotEntry`.

Field by field on purpose, never a spread: a spread is exactly how a `token`, a
`rawOutput` or an `account` field an adapter attached would reach the file. The
only free text that survives is `message`, and the contract says what it may
hold — a human diagnosis, never harness output verbatim.

The projection is by VALUE as well as by field, and it drops rather than
repairs: an element of `models` or `windows` that is not one is left out, and
the rest of the verdict stands. Nothing here invents a number — the file
promises to validate against the snapshot schema, and a repaired value would
validate while saying something the harness never said.

A `checkedAt` that cannot be read becomes `NEVER_CHECKED`, never "now". Now is
the one value that would make an unreadable stamp look freshly measured and
hold it live for a whole TTL; the epoch makes the same entry read as expired,
which sends the next run back to the adapter.


### `events` — which pool a model is billed to, and why the bucket list is not the only source

Source: `lib/model-routing/adapter-cursor.ts`, `events`.

The pool a model is billed to is a fact the harness states, and the bucket
list is not the only place it states it — measured 2026-09-06, that list lags
Cursor's own billing by a model family. The aggregation states it per model
for every model with an event this cycle, so it is asked BEFORE the windows
are built: the ids it names join the `auto` scope. It is optional in the way
the policy call is — a refusal, a non-200, an unparsable body or an empty
budget costs the second route and leaves the bucket list as the whole answer,
which is the behaviour this adapter had before.

A TIMEOUT here costs more than the route, and the shared budget is why: the
call is aborted at `left()`, so an endpoint that hangs drains what remains of
the preflight and the policy call below is never made — the tier route and the
near-limit note go together. The windows are unaffected: they are built from
the usage answer already in hand. Nothing caps this call below `left()`,
because a cap invented here would be a budget nobody measured.
The body is the same empty object every method here
is asked with: measured 2026-09-06, `{}` answers 200 and the `aggregations`
it returns cover the current billing cycle, so no date range is sent.

### `autoTierModels` — the ids Cursor BILLED to the auto pool this cycle, off `GetAggregatedUsageEvents`

Source: `lib/model-routing/adapter-cursor.ts`, `autoTierModels`.

The bucket list is a list Cursor maintains and it lags Cursor's own billing:
measured on the owner's account on 2026-09-06, one turn on
`cursor-grok-4.6-medium` moved `autoPercentUsed` (86.1025 → 86.105) and left
`apiPercentUsed` untouched, while `autoBucketModels` named no `grok-4.6` before
or after. The aggregation is where the same answer is stated per model:
`tier: 2` is the Auto bucket and `tier: 1` is the api pool, and a row is a fact
the harness published about a turn that was really billed.

A row names a WHOLE id (`cursor-grok-4.6-medium`), which is the id the
inventory prints, so this route matches exactly and infers no family — the rule
ADR-005 fixed for the resolver. A model with no row is not in the pool: no
events this cycle and no bucket entry leaves it in `api`, which is the
conservative reading, the api pool being the fuller one.
