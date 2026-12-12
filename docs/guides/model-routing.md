# Native model selection

Run `promptobus models --role worker --refresh` to see the inventory, exclusions and evidence before a launch. Add `--json` for the decision document. Use `--no-probe` to read cached data without contacting clients or importing history. BB continues to require explicit selection.

## The overlay to copy

Save a policy in `~/.promptobus/model-routing.json` or the workspace's `<promptobusHome>/model-routing.json`. Replace the example ID with a model your subscription covers. Run `promptobus models validate`.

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

See the [Host example](../reference/02-host.md#model-routing-paths) to diagnose a policy or validate it from a consumer.

## Starting and learning

Automatic selection tries confirmed evidence, a saved starting choice and then a unique eligible client default, in that order. If none resolves the choice, choose once with `promptobus models initial --harness codex --model example --effort high`. The CLI remembers the starting choice per project and step. Explicit choices apply to one launch. For an explicitly named Claude or OpenCode model without a per-model list, you may request a driver-supported effort. OpenCode also verifies the variant with the holder before sending a prompt. Automatic selection can reuse that explicit initial choice. Without one it never fills in an unreported level. A selection alone carries no quality evidence.

The first successful inventory establishes a baseline per harness. Later discoveries appear first in the offer. Reordering, outages and additional efforts do not reset it. Accept on a terminal to use that choice once. Silence, the five-second timeout and unattended runs keep the known choice. An explicit no suppresses further offers of that model. A decline also removes it from automatic selection. An explicit `models initial` can restore it. Use a model ID from your inventory in both commands. Decline with `promptobus models decline --harness codex --model example`. The CLI never launches an extra trial.

Use `promptobus models history` to inspect attempts. `done` records participant generations automatically. Record a confirmed decision for a task with the participant address, work ID and reviewed revision.

```sh
promptobus models feedback --task example --participant worker:edit --work change --revision a --outcome changes
promptobus models feedback --attempt ID --work change --revision b --outcome corrected --previous EARLIER_ID
```

Use `first` for acceptance on the first attempt, `rejected` for a quality refusal and `unknown` to withdraw a judgement. Use the original `--attempt` to correct a decision. A second turn by the same performer cannot add another vote for that work, revision and role in the same project and task. Feedback retains the step and the role it performed. A linked correction credits the performer of the new revision. Supply the earlier `changes` attempt for the same project, task, work, step and role with a distinct revision. Withdrawing the earlier verdict unlinks its correction. BB logical acceptance records verified changes and acceptance for a bound producer. A result, delivery, cancellation or infrastructure failure alone leaves quality unknown. Assess reviews only from a separate decision about the review.

## Comparing candidates

The CLI matches the exact harness, model, effort and step, plus `--complexity low|medium|high` when supplied. Within 90 days each 30 days halves the influence of a result. Five confirmed local observations for a candidate switch its comparison to this project. Ranking requires at least three confirmed observations and more evidence of first-pass success than of changes and refusals. First-pass acceptance counts more than a correction. Changes and quality refusals count against the attempt. The resolver adds two neutral observations to reduce the influence of small samples. It prints counts and scope instead of a predicted probability.

`--prefer reliability` keeps the strongest evidence first. The default compares completion time then allowance among reliable near ties. `--prefer speed` prefers shorter completion and `--prefer economy` considers remaining allowance until reset first. The internal comparison includes peers at or above 0.6 within 0.05 of the leader. Time and tokens use medians for accepted work, including each earlier `changes` attempt in the chain. A missing component makes that total unknown. Compare time only when all peers have it. For cost, compare remaining capacity per day until reset when every peer has a pace. Otherwise, or on equal pace, compare tokens only if all peers have totals on the same labelled subscription. The subscription key includes the harness. A change of subscription within a correction chain invalidates its token total. A shared account delta cannot measure a participant's spend.

| Account evidence | End percentage for the recorded window | Token comparison |
|---|---|---|
| Same label, fresh matching window | Measured | Requires complete totals |
| Same label, stale window | Unknown | Requires complete totals |
| Different label | Unknown | Unavailable |
| No label at either end, fresh matching window | Measured | Unavailable |

## Connecting local sources

Connect only with the user’s permission. Run `promptobus models connect --source codex` once per machine for each source you choose. Use `disconnect` with the same flag to stop reading it. Disconnecting leaves existing observations in place. Routing and history commands collect increments locally. Attempts and import cursors older than 90 days expire. A write persists the cleanup. No daemon reads conversations. The readers parse structured records, ignore prose and code and retain opaque project and session keys. No learned data is uploaded.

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

The [Claude probe](../reference/03-cli.md#claude-code-what-its-adapter-asks) checks authentication and usage without a turn. See the [inventory rules](#claudeavailability--the-adapter-a-driver-declares-as-availability) for the distinction between a listed model and one the client accepts.

### Cursor adapter: what the probe reads

Source: `lib/model-routing/adapter-cursor.ts`.

Check [Cursor status and usage](../reference/03-cli.md#cursor) separately. A successful login can leave quota unknown. Inspect the model's pool before concluding that a spent window rules it out.

### Codex adapter: what the probe reads

Source: `lib/model-routing/adapter-codex.ts`.

The [Codex probe](../reference/03-cli.md#codex-availability) requests limits and models without starting a thread. Check the duration of a window before interpreting its label. The [0.164.0 fixture](../../test/fixtures/codex-app-server/0.164.0/README.md) documents a hidden-model turn. Hidden rows remain excluded by the resolver.

### OpenCode adapter: what the probe reads

[OpenCode](../reference/03-cli.md#opencode-what-its-adapter-asks) marks local usage windows with `local-estimate`. Set `account.opencode.allowance.monthlyTokens` for percentages. A binary version confirms neither login nor quota.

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

The normalized Codex usage records are fixtures of [0.146.0](../../test/fixtures/codex-app-server/0.146.0/TokenUsage-0.146.0-2026-09-12.json) and [0.156.1](../../test/fixtures/codex-app-server/0.156.1/TokenUsage-0.156.1-2026-09-25.json). On codex-cli 0.156.1, `token_usage_record` also carries output tokens and `task_complete` carries `duration_ms` and `time_to_first_token_ms`. Turn duration includes tool waits. Neither subtracting time to first token nor dividing output tokens by wall time establishes model-active throughput. Claude lacks that timing too, and Cursor supplies output tokens without generation duration.

See [Participant telemetry](../reference/03-cli.md#participant-telemetry) for timing coverage, subscription matching and the limits of account data. A record retains the step and its role at launch. Readers use the recorded role when the step is absent.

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

**`--dry-run` never probes, even with `--refresh`.** It keeps a live timed
exhaustion from the cache even when a routed lift would recheck that exhaustion.
A dry run answers without starting harness binaries or waiting on probes.
A harness with no live entry then reports `unknown` /
`stale_cache` — reported, never silently taken as available.

Flags are the CLI's words; this module takes `refresh` and `dryRun` as options
and knows nothing about argv.

#### Killing a probe's child: why three lines and not one

A descendant can keep inherited stdio open after the child exits. At the deadline the Claude Code, Cursor and Codex adapters settle the probe, destroy the pipes, unref the child and send `SIGKILL`. Only the adapter's own timer sets `timedOut`. An external signal does not count as a timeout.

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

Writes use mode `0600` and atomic rename. `snapshotEntry` projects the fields in [the snapshot schema](../../schemas/model-routing/snapshot.schema.json), excluding credentials and open account identifiers.

The Host selects the cache with `routingPaths().cacheFile`. The standalone default is `~/.promptobus/model-routing/cache.json`. Within a harness, `accountEntry` matches the opaque subscription key, including its absence. `replaceAccount` preserves live entries for other subscriptions under `otherAccounts`. See [account policy](#the-overlay-to-copy) before switching logins.

After expiry, a cache-only read cannot confirm availability. The resolver can still use the last measured percentage. Check the timestamps on the inventory and each window in the cache. A failed probe can leave those readings older than the harness entry. Run `promptobus models --refresh` to probe again.

This example compares one stored harness entry with the result of reading it after expiry without a probe.

| Field | Stored entry | Expired, no probe |
| --- | --- | --- |
| `state` | `available` | `unknown` |
| `reason` | `null` | `stale_cache` |
| `source` | `probe` | `cache` |
| `checkedAt` | `2025-01-01T10:00:00.000Z` | `2025-01-01T10:00:00.000Z` |
| `models[0].model` | `example` | `example` |
| `inventorySource` | `probe` | `cache` |
| `inventoryCheckedAt` | `2025-01-01T09:55:00.000Z` | `2025-01-01T09:55:00.000Z` |
| `windows[0].usedPercent` | `40` | `40` |
| `windows[0].source` | `probe` | `cache` |
| `windows[0].checkedAt` | `2025-01-01T09:58:00.000Z` | `2025-01-01T09:58:00.000Z` |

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
matches by exact id, so it never guesses a family. An `auto` pool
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
them (`cursor-grok-4.6-xhigh-fast`). The adapter expands families to exact inventory IDs before the resolver compares them.

Two ways an id joins the pool through the bucket list, and the rule says
which: the id is a bucket name, or it starts with a bucket
name followed by a hyphen. The hyphen is the whole of the second rule — without
it `vega` would claim `vegabond-3` — and a bucket name that matches no id
contributes nothing rather than being carried as a guess.

The pool also includes exact IDs from [usage events](#autotiermodels--the-ids-cursor-billed-to-the-auto-pool-this-cycle-off-getaggregatedusageevents). Missing events never remove an ID supplied by the bucket list.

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
The snapshot requires `lengthSec` and the adapter does not invent it.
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

Only `session` and `weekly_all` can exhaust the account. A nonblank `locked_reason` suffices even on an inactive row. Otherwise the percentage must reach 100 and `is_active` must not be `false`. A `weekly_scoped` window applies only to matching models.

Each example supplies one row to `usageWindows` and `spentWindow`. The scoped example names Opus. A null result in the last column means no account exhaustion.

| `kind` | `percent` | `is_active` | `locked_reason` | `usedPercent` | `spentWindow.id` |
|---|---|---|---|---|---|
| `session` | 100 | false | null | 100 | null |
| `session` | 3 | false | plan_paused | 3 | session |
| `weekly_all` | 100 | true | null | 100 | weekly |
| `weekly_all` | 100 | absent | null | 100 | weekly |
| `weekly_scoped` | 100 | true | null | 100 | null |

### `usageWindows` — Claude usage windows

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

The resolver compares the highest applicable unexpired percentage with the exclusion threshold, even for an inactive row. A projected window can therefore exclude a candidate without marking the account `exhausted`.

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

After login the adapter calls `inventoryOf` with the binary version. The probe and lift share the driver's dictionary.

| Claude inventory | Source or effect |
|---|---|
| Static entries | `MODEL_IDS`, `MODEL_ALIASES`, `DEFAULT_MODEL` |
| Version filter | No |
| `DEFAULT_MODEL` implies client preference | No |
| Unavailable-model conflict | CLI/API refusal wins |

`scopeIds` is the second half of that dictionary: the display names the harness
prints on a model-scoped limit row, and the ids each resolves to. It travels the
same way and for the same reason — a copy inside this file would outlive a
repin of the driver's own tables and go on naming an id nobody points at.

`deps` supplies credential and HTTP access. Tests inject both to avoid the network and the user's keychain. See the [request examples](../reference/03-cli.md#claude-code-what-its-adapter-asks).

### `scopeModels` — resolving a scope display name to model ids

Source: `lib/model-routing/adapter-claude.ts`, `scopeModels`.

The model ids a scope's display name resolves to, or `null` when it resolves to
none.

The driver maps a `weekly_scoped` display name to exact inventory IDs. If the mapping is absent, the adapter returns `null`. The snapshot retains the window for display and it binds no candidate.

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

The adapter requests `GetAggregatedUsageEvents` with `{}` for the current cycle before constructing windows. A missing or unreadable response leaves only bucket membership. A timeout can consume the remaining preflight budget and prevent the optional policy request. The usage answer still supplies the windows.


### `autoTierModels` — the ids Cursor BILLED to the auto pool this cycle, off `GetAggregatedUsageEvents`

Source: `lib/model-routing/adapter-cursor.ts`, `autoTierModels`.

Each aggregation row names a complete model ID. Tier 2 adds that exact ID to the auto pool, without inferring a family. Tier 1 denotes API usage. An ID in neither the expanded bucket list nor the tier 2 set belongs to the API pool.
