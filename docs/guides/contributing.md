# Contributing

Use Node.js 26 or newer. Run `node --version` before dependency installation, configuration upgrades, or state migrations. CI runs the full checks on Node 26 on Ubuntu. See [publication acceptance](releasing.md#publication-acceptance) for platform checks and CI evidence.

This checkout uses [backslop](https://github.com/Velklish/backslop) as its only tracker. On a fresh checkout run `npm ci`, then `npx --no-install backslop init`. Promptobus runs both for workers and approvers using the install step and the `generate` command in `promptobus.json` ([Spawn](../reference/03-cli.md#spawn)).

`package.json` pins the tag, `package-lock.json` pins the commit and `backslop.json` sets the CLI, adapters, hooks and `agents.stepOverrides`. Edit the overrides for numbered steps and keep project instructions outside the managed block. With these inputs in sync, repeated `init` leaves tracked files unchanged, including `AGENTS.md`, the `CLAUDE.md` import of `@AGENTS.md`, `.gitignore` and the config. A different generator or changed overrides can rewrite the block.

Git ignores `.claude/` and the generated `backslop-*` entries in `.cursor/rules/` and `.agents/skills/`. The checkout’s hooks live in `.claude/settings.json`. Check all configured outputs with `npx --no-install backslop lint --require-adapters`.

That automatic setup installs the root package and generates the adapters. Before running the source quality gate or the BB integration suites, install both integrations from the worktree root after the root build:

```bash
npm ci --prefix integrations/bb
npm ci --prefix integrations/bb-native-observer
```

Both integrations have their own lockfiles. The main integration also resolves the root package with `file:../..`. See the [BB integration setup](../../integrations/bb/README.md#local-task-entry-point).

## Source quality

The [Linux job](../../.github/workflows/ci.yml) builds the root package once in the named `Build` step. Its root install skips `prepare`. The BB install packs that build with `--ignore-scripts` and runs `npm rebuild --prefix integrations/bb` to install native dependencies. Only the `Test` step sets `npm_config_ignore_scripts` so `npm test` runs the full suite without repeating `pretest`. Keep the ordinary install and test commands locally.

- `npm run lint:code` runs Oxlint on JavaScript and TypeScript, then runs the Promise rules with type information on TypeScript. Use `void` only when the asynchronous operation handles its own failure. Use `_` for an intentionally unused callback argument.
- `npm run lint:unused` runs Knip on a temporary copy of the working sources. The copy includes new files and uses source equivalents for imports from `dist` and the BB test build. Package exports and manifest or host-launched commands are entry points. An export used in its own module counts as used. The import-scanner trap fixtures contain deliberate broken imports and are excluded from these checks. Other test sources count as usage.
- `npm run format` writes JavaScript and TypeScript in the repository format. `npm run format:check` verifies the format without writing. Import order and embedded fixture strings follow the authored source.

`npm run lint` runs the three checks in order. CI and release verification require all three. A local lint suppression must explain why the code needs the specific behavior. Oxlint rejects stale suppressions.

To update backslop, raise the GitHub tag in `devDependencies.backslop`, run `npm install` to update the lockfile and installed binary, then run `npx --no-install backslop upgrade` and `npm run pins`. Use `upgrade --to X.Y.Z` when the chosen tag is older than the latest release. The local CLI must report the target version before `upgrade` writes files; running it before `npm install` still invokes the old binary and refuses the update.

```bash
npx --no-install backslop status
npx --no-install backslop lint
```

The package dependency, lockfile and CI must resolve the same backslop release. `npm run pins` checks those pins and refuses a live command that calls the old `npx github:…/backslop` form instead of the installed binary. It exempts historical references in `CHANGELOG.md`, `docs/adr/**`, task cards, archive task records and journal rows. The tool-owned `docs/archive/README.md` and `docs/archive/LOG.md` header are current instructions and use the local command. The gate reads other tracked files, including those `upgrade` never opens, and can also run locally. [CI](../../.github/workflows/ci.yml) runs the pin check before generation so that a mismatched pin fails before it can rewrite the managed block.

**Pin check coverage.** The summary prints `N of M tracked file(s) read`, the count of local calls outside the config and dependency files, and the number of exempt historical GitHub refs left alone. A scan that found no local call must not pass silently. A tracked file it cannot open is a finding, not a skip. The gate reads the expected release from the package dependency rather than carrying a second literal pin, and it preserves the historical records' original commands.

**Mutation probes.** Commit your changes before running `npm run probe`. The probe lists dirty paths and refuses to edit a dirty tree. Check both runs against the intended assertion.

| Outcome | Exit | Meaning |
|---|---|---|
| Fails with the mutation, passes after restoration | 0 | Check the named failure. A build or module load error can also fail the run. The probe warns if it finds no failing check name. |
| Passes with the mutation | 1 | The check misses the change. |
| Fails both times | 1 | Check the original baseline and the restored file. |
| Refused | 2 | For example, the mutation changed no bytes or the first run stopped before reporting a verdict. |

A signal, an exit above 128 or an initial `✖ abort: process exited …` line indicates an interrupted run. The probe also detects the runner's failure to start or finish a file, timeouts, signals and explicit `notRun` verdicts. Only line starts count. Indented and mid-line quotations do not trigger this check.

The probe saves and restores the original bytes. Regex replacement decodes the input as UTF-8 and refuses invalid UTF-8 before writing. The `finally` block restores the snapshot even after a refusal or a failed spawn. If the probe receives SIGINT or SIGTERM during the mutation, it waits for the child to finish, restores the file and reports an interrupted run. Ctrl-C can also reach the child.

- Use `--run` for a shell command. Otherwise Node receives the filename as an argument and uses the suite reporter for `*.test.mjs`. Shell substitutions in a filename cannot run.
- Use `--mutate` for a JavaScript regular expression with any separator, for example `s|…|…|`. A literal `\n` in a replacement requires `--stdin-patch`. An actual newline works. The probe warns about `$&`, `$1`, `` $` `` and `$'` because `String.replace` expands them. A syntax error identifies the pattern, so check the separator if the reported pattern includes replacement text.
- Use `--stdin-patch` to preserve arbitrary bytes. The probe runs `git apply --check --numstat --summary` before applying the patch. Only content edits to the target file are allowed. The snapshot cannot undo a create, delete, rename, copy, mode change or edit to another file. Checking only the `---` and `+++` headers would miss some of these operations.

Use `node scripts/integration-preflight.mjs -- env PROMPTOBUS_TEST_POOL=1 npm test -- --files standalone-owner-recovery.test.mjs` to exercise a synthetic native process against real service restarts. Each named phase checks process identity, a new capability, successful status and refusal of the previous capability. The separate [installed consumer](../../test/role-instructions-package.test.mjs) exercises the tarball. The four [public declaration consumers](../../test/public-declarations.test.mjs) compile as independent modules in one strict TypeScript project.

Tests of instruction wording establish text contracts. Runtime claims require the production validator, engine or launcher; a second state machine in a test cannot establish them. Before removing a verdict, identify its surviving guarantee and use a semantic mutation to check the replacement. The package suite owns the token-aware source import scan and its trap fixtures. It builds its fresh source copy before reading inventory and installing from the same tarball; the separate typed role-instruction consumer keeps its own installation.

`node test/lead-startup-ownership.test.mjs` checks the owned startup listener
barrier with its real 10000 ms timer. The barrier consumes an existing durable
release at expiry before reporting a timeout. A controlled child runs the same
owned preload against a loopback listener, captures its watch callback at
registration, and delivers it after the timer handler. It records monotonic
listen, marker, release, watch and timer events; OS notifications are recorded
separately and do not determine the controlled delivery.
With a release it must listen without an error; without a release it must refuse.
The child closes its own listener and watcher, and the parent removes only its
created session file. The original publication and Stop assertions still run.
These controlled schedules establish a sufficient condition for a false timeout;
they do not reconstruct the event ordering of an untraced full-suite failure.

Package operations used by verification must not rebuild the shared runtime while
other tests import it. npm 10.8.2 runs `prepare` during `npm pack --ignore-scripts`,
including `--dry-run`; the flag does not establish a read-only operation on that
profile. Documentation inventory and the role-instruction consumer pack an owned
source/package snapshot. The snapshot preserves the manifest, build inputs,
generated package files and nested ignore rules, links existing build dependencies
without copying them, and excludes unrelated ignored state/worktrees. Preparation
may change the snapshot; original runtime bytes and timestamps remain unchanged.
The snapshot is removed when the package operation returns or throws.

Runtime TypeScript in `lib/` and `bin/` emits JavaScript and declarations beside its source after the core build. Generated counterparts are ignored individually; maintained tests and development scripts stay JavaScript. The build restores the standalone CLI executable permission, and the package check rejects unchecked runtime JavaScript in its fresh source copy. The package suite removes those counterparts from its fresh-build copy, checks runtime type-error refusal, and installs a tarball without authored TypeScript. When probing a maintained TypeScript source, include `npm run build` in the probe's run command so both the mutation and its restoration reach the tested JavaScript.

**Everything the repository tracks and ships is written in English.** Strings, comments, commit messages, checks, scripts, tests, fixtures, docs, skills, tracker records and the changelog are English, and there is no translated README. `npm run audit` reads every tracked text file and every packed entry for Cyrillic. Cyrillic stays only where it is data rather than prose, and each place says why. The snapshots are named in `AUTHORING_SNAPSHOTS` in [scripts/audit-public.mjs](../../scripts/audit-public.mjs): the transliteration table in `src/protocol.ts` and the journal of closed tasks. Outside the runtime paths `bin/`, `lib/`, `src/`, `schemas/`, `templates/` and `dist/` — in practice, in tests — a file marks its region with a comment line `english-authoring: input — <reason>` and closes it with `english-authoring: end`; a region in a runtime path is a finding of its own, and the Cyrillic inside it stays one. A region is for a deliberate input whose behaviour depends on its script — a multibyte body that proves a size counts characters, a non-ASCII file name, a pattern for a frozen log line. Ordinary scenario narration, titles, prompts and message bodies are translated, not marked. A region without a reason, a region never closed, and a region or snapshot that no longer excuses any Cyrillic are findings, so the exceptions shrink with what they excuse.

## OpenCode test listeners

Use `listenTestSocket(server, { port: 0, host: '127.0.0.1' })` for a TCP stub.
The shared helper passes these options to `server.listen`; it also accepts a
Unix socket path. Only `listen` errors with `EACCES` or `EPERM` return a skip
reason. Other errors, including invalid TCP options, reject the call.

The holder stub's refusal skips these checks, with their original names:

- `: readiness is an answered session list`
- `: session create returns the server id`
- `: the first turn posts the prompt text`
- `: the message tail carries the idle outcome`
- `: session delete answers 204`
- `: every holder call went to the measured paths with basic auth`

The activation stub's refusal skips these checks:

- `: an idle session takes the follow-up turn`
- `: the warden-shaped target wakes through its socket`
- `: a running turn refuses honestly instead of queueing blind`

The missing-record activation check and the other pure checks still run.
`node test/promptobus-driver-opencode-listen.test.mjs` injects each refusal at
each listener and at both, checks the complete ordered verdict inventory, and
requires `EADDRINUSE`, a non-`listen` `EACCES`, and an invalid TCP port to remain
failures. It retains any named skips from the uninjected run when the host
also denies listening at the other site.

`node test/promptobus-driver-opencode-listen-path.test.mjs` copies the subject
and regression into a directory with spaces and Unicode. Child entry arguments
use decoded filesystem paths; `--import` retains the fixture's file URL.

## Roles

| Role | Steps | Must not |
|---|---|---|
| Worker | 1–4: change, document, run gates | Declare the work accepted; move files in `docs/backlog/` or `docs/archive/` |
| Approver | 5–7: review, archive and fold, triage, commit to the main line | Write the worker's code |

One agent may play both roles in order. Under orchestration they are different sessions. The worker commits on the assigned branch and stops.

Start in [AGENTS.md](../../AGENTS.md). Use [Worker path](#worker-path) or [Approver path](#approver-path) below with the generated `backslop-task` or `backslop-batch` skill.

For a run the orchestrator creates each new task with `npx --no-install backslop new`, then takes the track with one `npx --no-install backslop mv N M K active`. Commit only those creations and that take together. Include a later take in the next planning or acceptance commit. Never make a separate take commit.

## Worker path

Under orchestration work only in the assigned branch or worktree. Skip task selection. Never edit, move or archive existing cards or touch `docs/archive/`. Create finding files only through the CLI.

1. **Working alone**, take the first queued task from `npx --no-install backslop status` with `npx --no-install backslop mv N active`, or create one:
   - `npx --no-install backslop new <slug> --title "…"` → triage
   - add `--queue` to put it in the queue
   - A tiny change that does not alter a contract may skip a tracker file if one pass finishes it.
2. **Change the code.** Reverse a prior decision by deleting it. Do not strike through. Use [glossary](../GLOSSARY.md) names. If a name is missing, propose a row.
3. **Document in the same pass.** Update the matching [reference](../reference/README.md) section, this guide if the workflow changed, and `CHANGELOG.md`. An architectural choice needs `npx --no-install backslop adr <slug>` and a row in [docs/README.md](../README.md). A changed decision rewrites its existing ADR. A documentation fix carries a check that fails on the old text.
4. **Gates on an unchanged tree.** Commands in `backslop.json` `gates` must exit 0: `npm test`, `npx --no-install backslop lint`, `npm run audit`, `npm run pins`, `npm run codex-schema`, and `npm run lint`. A test change needs a mutation probe: `npm run probe -- <file> (--mutate s<sep><js-regexp><sep><replacement><sep>[gi] | --stdin-patch) [--run <command>]`. Commit first: the wrapper refuses a dirty tree so the probe has a clean, committed baseline. It snapshots the file's bytes, applies the mutation, runs the check, restores from the snapshot rather than Git, and runs the check again. Confirm the intended assertion fails and passes after restoration. Probe both sides of an early cutoff where applicable. See [Source quality](#source-quality) for outcomes.

Run `npx --no-install backslop gates --require-clean --base <base>` on the unchanged branch. Use the commit before the task take. Omitting the base hides committed paths from scoped checks.

For a failure record the exact test, full assertion, commit and load. Run the file alone twice and on the base commit, recording every exit code. The [runner](../../test/run.mjs) serializes timing-sensitive files and reports load before each group and around failed files. Load and successful retries alone cannot establish cause. Investigate unresolved failures as your own.

Before sending the records, run `npm run schema-skew` (`--resolve-from` the directory of the running bus when the copy Node finds from this checkout is not the hoisted one); what it reports, and why it is not a project gate, is in [the gate record](../reference/04-protocol.md#the-gate-record).

Fix critical findings and in-scope major findings immediately. Report what changed, how you verified it (numbers and exit codes), what you left open, findings outside the task. Open a `major` finding outside the task with `npx --no-install backslop new <slug> --parent N[.M] --cost major`, then fill its `Evidence:` line. For a minor finding use `npx --no-install backslop new <slug> --parent N[.M] --minor --evidence "…"`. For a major or critical hypothesis add `--cost <level> --hypothesis` to that command. Evidence is required for every minor entry and hypothesis. Do not push. Do not edit the repository's main tree from a worktree.

Commit as `PB-N: <what was done>` when the change has a task number. Leave the tree clean. Report each gate command, exit code and the gates and green counts. List each skipped gate separately under not run. Hand off for review and stop. Publication and cleanup belong to the approver or orchestrator.

## Approver path

Under Promptobus, create a separate approver worktree from local main. Review the diff against the exact worker head and record its full SHA. Squash and run the worker gates there. Resolve review findings before acceptance.

**Choose the squash base.** Use the main tip immediately before this integration. Include a planning commit in the squash only if it took this task alone, contains only its creation and take, and `git rev-list <take>..HEAD` is empty on the integration base. In that case reset to the parent of the take. Otherwise keep the planning commit and say so in the acceptance message. Never absorb another take or earlier acceptance.

**Archive and fold in one pass.** Run `npx --no-install backslop archive N`. Complete `docs/archive/<id>-<slug>/result.md` with the outcome, work, verification, evidence for each criterion and remaining gaps. Resolve every TODO. Use Git Bash on Windows.

- Without attachments, do not commit between archive and fold. An intermediate revision would disappear in the squash.
- With attachments, first run `git add -A`, `git reset --soft <base>` and `git commit -m "PB-N: <what was done>"` with the archive directory present. The journal must retain this revision.

Replace N with the task number in commands and filenames. Save the draft outside the tree. Fold removes the directory and appends the journal entry. Stage the result.

```bash
draft="$(git rev-parse --git-dir)/BACKSLOP_DRAFT-N"
npx --no-install backslop fold N > "$draft" &&
message=$draft &&
git add -A
```

**Only without attachments**, run `git reset --soft <base>` now. In both cases set `worker` to the full SHA recorded at review. To change the subject, edit only the first line of a separate copy, keep the `PB-N:` prefix and set `message` to that copy. Confirm the intended subject and compare everything after the first line with the original before committing. Stop on any failure.

```bash
reviewed=$(git --no-replace-objects rev-parse --verify "${worker}^{commit}") &&
test "$worker" = "$reviewed" &&
tail -n +2 "$draft" > "$draft.body" &&
tail -n +2 "$message" > "$draft.input-body" &&
cmp "$draft.body" "$draft.input-body" &&
git commit --cleanup=verbatim -F "$message" --trailer "Squash-of: $worker" &&
final=$(git rev-parse HEAD)
```

Record `final` before triage. The [Squash-of trailer](../reference/03-cli.md#namedbysquash--did-an-acceptance-commit-name-the-branch-head) identifies the reviewed head. Record intentional omissions in the result before folding. A fixup loses the result. Never squash the final fold commit. Keep one acceptance commit, or two with attachments.

**Triage immediately.** Give every remaining entry a next step. Merge, clarify, queue or defer with a return condition. Ask the owner before rejection. Commit triage changes separately as `PB: triage after PB-N`.

**Verify before publication.** Run `npx --no-install backslop lint` on the final commit. Follow “Verify before publication” in `docs/archive/README.md` with the trailer adjustment below. Keep the original draft until all checks pass. Use the recorded acceptance commit even if triage moved HEAD.

Build the expected message from the verified input and the reviewed SHA. The plain draft lacks the required trailer. Compare the entire message including whitespace, the result and all folded minors. Separately compare Git’s list of Squash-of values with exactly one full SHA. Stop and report any failure before publication.

```bash
git interpret-trailers --no-divider --trailer "Squash-of: $worker" "$message" > "$draft.expected" &&
git --no-replace-objects show -s --no-notes --no-show-signature --encoding=none --format=format:%B "$final" > "$draft.committed" &&
diff -u "$draft.expected" "$draft.committed" &&
git --no-replace-objects show -s --no-notes --no-show-signature --format='format:%(trailers:key=Squash-of,valueonly)' "$final" > "$draft.trailers" &&
printf '%s\n' "$worker" > "$draft.sha" &&
cmp "$draft.sha" "$draft.trailers"
```

For a named revision also prove reachability from the acceptance commit and check the archive paths. Missing history leaves verification open. Separately inspect `npx --no-install backslop show N` and `npx --no-install backslop show N.k` for each folded minor. Retrieval alone cannot establish completeness.

Check that the clone root is on main. Publish there only with `promptobus lease --as approver:<slug> --task <id> --key <clone root> -- git -C <clone root> merge --ff-only <approver branch>`. If main moved, redo the squash on current main in the approver worktree, rerun gates and verify again before retrying. Push only after successful checks and integration.

**Cleanup.** Stop the task session, including the approver before `sweep` or `done`. Ensure no writer can move the branch. The orchestrator or bus that created a worktree owns cleanup. Do not repeat it.

Before removing either branch or worktree, retain the exact current tip and prove integration into the intended target and MR merge where applicable. For a regular merge prove ancestry. For squash or cherry-pick verify the tip still equals the reviewed head and compare the complete reviewed delta, including deletions and replacements, with the accepted result. Allow only recorded intentional resolutions. Neither `tracks` nor a trailer alone proves integration or session shutdown. On incomplete proof or unexplained differences keep both and consult the owner.

For manual cleanup after proof, use `git worktree remove <path>` without force. Immediately before each deletion attempt reread the branch tip and compare with the retained SHA. Stop and keep the branch if unreadable or changed. Try `git branch -d <branch>` first. Its upstream check cannot prove integration into the intended target. Only after refusal for a proven squash or cherry-pick and a fresh tip match may you use `git branch -D <branch>`. Otherwise stop and consult the owner.

## Integration preflight

From the repository root, with the pinned dependencies installed and `npm run build` complete, run `node scripts/integration-preflight.mjs` for a capability report only. To guard an integration gate command, put the entire wrapper (not just the suite) under the same execution permissions and, when needed, the same machine lease:

```bash
node scripts/integration-preflight.mjs -- npx --no-install backslop gates --require-clean --base <base>
```

The wrapper checks its own process birth identity through the fixture's `requireProcess`, creates a private directory in the effective `os.tmpdir()`, and exchanges data through an owned Unix socket in each temporary root used by the service fixtures. On POSIX it always probes `/tmp`, which the Codex holder socket fixture requires. It also probes the harness temporary directory when a service control socket fits its 100-byte limit there. The wrapper checks execution access to each required binary it finds on PATH, runs `node` to verify the executable and version, and validates the configured adapters with `npx --no-install backslop lint --require-adapters`. The access check refuses if real and effective user or group IDs differ. The wrapper removes only its own probe directories.

The wrapper prints a JSON capability report. For a process refusal, the report and stderr distinguish denied access to `/proc` or `ps` from an unparseable observation, using the original read or command result. If cleanup also fails, they list the original probe error first. On refusal the wrapper exits nonzero without starting the supplied command. Otherwise, it passes through that command's exit status.

For missing generated files, run the pinned `npx --no-install backslop init` in the candidate worktree. For a missing binary, restore the named dependency on the executor's PATH. For process or socket refusal, stop and keep the diagnostics: use an executor the owner has approved for both this check and the gates. Do not request automatic escalation, change identities or rerun the gates under broader permissions. A pass covers only these prerequisites; report suite results, skips and not-run gates separately.

## Skills

| Skill | When |
|---|---|
| `backslop-task` | One backlog task, take through archive |
| `backslop-batch` | Several tasks, tracks, review gate |
| `backslop-seed` | Fill glossary / roadmap / reference after `backslop init` |
| `backslop-writer` | Review documentation currency and style at release or batch close |
| `backslop-techdoc` and `backslop-humanizer` | Writing rules used by `backslop-writer` |
| [orchestrate](../../skills/orchestrate/SKILL.md) | Split work across worker sessions on this bus |
| [solo-review](../../skills/solo-review/SKILL.md) | Isolated read-only review of one diff |

### Local writer rules

Describe the current contract. Keep release history in CHANGELOG and task history
in the tracker. Omit task identifiers, private run links and obsolete behaviour.
Keep applicable client requirements, format versions, limitations and the reasons
for active decisions. Give each detailed contract one home. Link to it from
other guides while keeping setup and common examples usable on their own.
Check commands, required arguments and examples against the implementation.
Test the facts so a paraphrase passes and a missing condition fails.

The `writer.style` glob selects `lib/cli.ts`, but the style pass applies only to its human-facing `helpText` block. Refusal strings and comments elsewhere in that file are outside the style pass. Check their behaviour against code when a changed command makes them relevant.

For a release, the currency ledger also has one row for the CLI help and one row for every shipped skill under `skills/`. Each row names the behaviour change it was checked against or says `no change touches it`. Keep the upstream rows for behaviour-changing commits and the style ledger. Releases have no writer task: put both ledgers in the message body of the commit carrying the writer fixes.

For a parenthetical break, use a spaced em dash. Preserve existing em dashes; do not strip them or replace them with hyphens or en dashes.

A release follows [releasing](releasing.md).

## Journal and delivery checks

Run `npm test -- --files message-order.test.mjs message-order-rollback.test.mjs native-message-order.test.mjs pieces.test.mjs`
for committed order and assignment boundaries. A result at the boundary
does not satisfy the assignment. A missing or malformed boundary cannot
be replaced by a timestamp.

Run `npm test -- --files bus-engine.test.mjs bus-races.test.mjs races.test.mjs`
for recovery and contention. Keep the two process suites when changing
publication or locking. The engine's injected failures cannot prove that
two processes contend for the same lock.

## Local test groups

Put a new test in `test/<layer>/<domain>/<name>.test.mjs`. Choose a unique basename.
Import `../../home.mjs` before any local modules, then use `node:test` and
`node:assert/strict`. Give each case a name and run its assertions inside the test callback.
A rename also requires checking the group assignments
in `test/groups.mjs` and the serial list in `test/run.mjs`.

Use the API under test inside each case. Compare the observed value with an
independent expectation. Keep setup with the case and register cleanup with
`t.after` before using a resource. Give independently useful failures separate
names, including subtests that share a costly service. Avoid module-level
scenarios and helpers that receive a name and a precomputed boolean.

```js
import '../../home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { selectFiles } from '../../discovery.mjs';

test('a basename selects the nested file once', () => {
  const files = ['unit/store/key.test.mjs', 'unit/store/message.test.mjs'];
  const selected = selectFiles(files, ['key.test.mjs']);
  assert.deepEqual(selected, ['unit/store/key.test.mjs']);
});
```

Both `npm test -- --files` and `test:one` accept a unique basename or a path
relative to `test/`. For example, `unit/store/key.test.mjs` and `key.test.mjs`
select the same file. Pass literal names, without globs. Selecting a file twice fails. Discovery excludes fixtures,
dependencies and symlink targets. Timing records use the full relative path.

A change to `test/lead-cli.mjs` selects `lifecycle` in `test:local`. Its six consumers cover
concurrency, empty-history recovery, lifecycle, startup cleanup, startup
ownership and unbound launchers. Each file owns its service. Each scenario
owns its registry and stops its holders before restoring the sandbox.
`lead.test.mjs` and `promptobus-teamlead.test.mjs` exercise separate paths.

The dispatcher requires a complete report from named tests. A premature exit or a file without
verdicts fails even if the child returns zero. A fully skipped file records
`skip` in the ledger. A run with only skips reports `notRun` and exits with
code 1. Selected runs record `partial: true`, including local runs that select
all groups. The default suite records `partial: false`. Each file's output and
failure marker share stdout. The final failure summary goes to stderr.

Run one file with `npm run test:one -- <file.test.mjs>`. This builds both
TypeScript projects, then starts that file with the test home and environment
isolation. Raw `node test/<file>.test.mjs` does not prove build freshness.
The runtime build includes `.ts`, `.mts` and `.cts` under `lib/` and `bin/`
even if no other source imports them. It excludes generated `.d.mts` and
`.d.cts` from the root file list so a later build can replace them.
If the build fails, the command reports `Test not started: npm run build failed`.
If a checkout or rename leaves generated JavaScript or declarations without
sources, it refuses before loading the file. This covers `.js`/`.d.ts`,
`.mjs`/`.d.mts` and `.cjs`/`.d.cts` in both projects. Remove obsolete output or use a
clean worktree, then run `npm run build`. Do not change sources or rebuild in
the same worktree while this command runs. One-file execution is separate from
test coverage selection; it does not change `npm test` or certify a gate.

`npm run test:local -- --base <commit>` is an iteration check. The base is required
and resolves to one local commit; the command neither guesses a remote nor fetches.
Its input is that commit against the current tracked working tree, plus untracked,
non-ignored files. Staged and unstaged changes count. Renames retain both path names
by treating them as deletion and addition; deleted paths still select dependencies.
The printed plan includes the resolved base, HEAD, dirty state, changed paths,
selected and omitted groups, file names and file counts. `--list` prints only that
plan. A run builds `dist/`, then starts the existing isolated runner with exactly
those files. It prints each subprocess exit code and elapsed milliseconds; file
verdicts and check counts remain in the runner's complete output. File counts are
not check counts. A build failure stops before tests, and a test failure stays red.

The mapping in [test/groups.mjs](../../test/groups.mjs) is deliberately small:

| Group | Test files |
|---|---|
| `model-routing` | `model-routing.test.mjs` and every `model-routing-*.test.mjs` |
| `store` | `store.test.mjs`, `bus-engine.test.mjs`, `bus-validate.test.mjs` |
| `reviewer-files` | `reviewer-files.test.mjs`, `reviewer-files-race.test.mjs` |
| `lifecycle` | Stop and retirement, lead lifecycle, adapter boundary, scenario and documentation contract files listed in `test/groups.mjs` |
| `integration` | Every other discovered test, including CLI and source/documentation checks |

For an edit to an ordinary integration test, the plan lists that file under
`focusedFiles`. Run these files alongside any groups selected by other inputs.
`omittedGroups` lists groups that will not run in full. An edit to a test in a
named subsystem selects its whole group. Changes to lifecycle consumers in
the integration group keep both integration and lifecycle coverage.
`lib/stop.ts`, `lib/codex-retire.ts` and `lib/lead.ts` (and their emitted JavaScript)
select lifecycle: Stop and retirement affect lead recovery, while lead recovery and
the adapter boundary are checked alongside neighbouring scenarios and documentation.
Run `npm run test:local -- --base <commit> --lifecycle` to request this set directly
before full acceptance, regardless of changed paths. The automatic selection still
falls back to the full suite for unknown or shared changes. The other production paths
eligible for a reduced run are `lib/fuzzy.ts`, `lib/model-routing/render.ts` and
`lib/model-routing/history.ts`; each selects `integration`, `lifecycle` and
`model-routing`. Their emitted JavaScript paths select the same groups.
CLI entry points and fixture helpers import these transitively,
so selecting only the nearest unit test would omit consumers. The isolated store
and reviewer-file tests do not load those modules. This is an explicit conservative
map, not an automatically inferred dependency graph.

A change to `test/codex-stop-receipt.mjs` selects both `integration` and `lifecycle` to cover `native-lifecycle-closure`, `native-teamlead-stop` and `shared-service-stop-retirement`.
The six `LIFECYCLE_CONSUMERS` also run with `lifecycle` because they call `lead`, `planLead` or `stop` directly. Editing one of these files selects both groups.

Every other path requires the full suite: unmapped production, shared protocol or
transport, fixtures, test helpers, runner or selection map, scripts, configuration,
dependencies and documentation, including the archive journal. A rename to an
unmapped path also requires full coverage. No changed paths means uncertain impact
and selects the full suite. The plan names each fallback reason. An empty or invalid
runner file selection is a refusal, never a successful zero-test run.

Focused results support iteration only. `npm test`, the acceptance gates and CI
still run the full suite. A comparison uses the same committed source/test/runner
inventory for selected and complete runs and records commands, direct exit codes,
file/check counts and timings separately. Neither an omitted group nor a passing
result from another SHA certifies full acceptance. The fixtures in
[test/test-groups.test.mjs](../../test/test-groups.test.mjs) exercise selection,
Git input, the actual runner and a selected dependent assertion that fails.

### Worker and reviewer launch tests

Run each file separately from the repository root with the usual integration prerequisites.

```sh
node scripts/integration-preflight.mjs -- env PROMPTOBUS_TEST_POOL=1 npm test -- --files promptobus-spawn.test.mjs
node scripts/integration-preflight.mjs -- env PROMPTOBUS_TEST_POOL=1 npm test -- --files promptobus-review.test.mjs
```

The launch tests use local Git repositories and fixture executables. For each
role they compare the plan, dry-run output and launch output against the
ordered rule paths in the checkout and workspace. The worker socket case
creates attached owners before supplying the session contact. It checks both
tasks of that session and verifies that a different owner's task stays unchanged.

## Suite isolation

Installation and hook tests give each project a separate home. Before starting Git, the installation and worktree fixtures clear inherited repository, worktree, index and object directory overrides. The installation test stages a real commit and compares the index bytes before and after installation.

The [CLI preview tests](../../test/cli.test.mjs) create one Git repository per initial file layout. Each case copies the committed repository into an absent directory and owns its index, branch and working files.

For preview fixtures, use [`PREVIEW_COMMIT`](../../test/planning-journal.mjs) to commit with `maintenance.auto=false` for that command only. Otherwise Git can remove `.git/objects/maintenance.lock` while a test copies or hashes the repository. The snapshot includes every file under `.git`.

For worktree tests, copy only a pristine standalone repository. Ask Git to register each linked checkout in its own repository. A copied linked checkout can point at the previous repository's administrative directory. Keep both writers in separate processes for the shared exclude lock test. Check the winning patterns with Git as well as the bytes and permissions of the exclude file.

The keyed-publication fixture uses a local repository and fake publishers. Its publisher result file is a fixture artifact. The test drains the lease CLI's stderr and checks its exit outcome, publisher entry and exit stamps, and result-file presence before parsing the file. A zero-wait refusal and a missing executable exercise separate pre-entry failures without waiting for a file.

The history fixture checks canonical UTC timestamps with valid 2026 and 2027 examples and rejects invalid dates and fields. The reviewer stdio and BB permission-proof cleanup tests pass decoded filesystem paths to Node so the fixtures run in checkouts with spaces or Unicode.

The [controlled fixture schedules](../../test/fixture-order/README.md) exercise one ordering at a time. Ordinary runs use explicit release or observed completion; only the controls force the original timing window. Keep the event receipts alongside the individual assertions: a failing process exit alone does not identify a scheduling dependency.

The release publication tests copy a verified candidate into a private directory per case. Each copy owns its source repository, bare remote, receipts and command stubs. The publication smoke still drives the npm entry point and installs the real tag from the local Git remote. The negative cases call the release script directly and inspect the same Git refs and refusal evidence.

The review inventory fixture checks both the number of returned paths and a byte floor above Node's default process output buffer. POSIX uses longer basenames to reach that floor with fewer files; Windows keeps short paths.

The full orchestration fixture consumes the first result through MCP before checking its durable receipt. It also checks the committed worker edit and waits for a real stall heartbeat. The abort fixture holds a postcard connection through native stop and checks for zero MCP dispatch.

The native Teamlead Stop suite reuses one real workspace service. Each case creates a distinct parent and uses a distinct teamlead slug; relifts within a case reuse that case's slug. The service still goes through the owned fixture's shutdown check at exit.

After the native start hook, the bundled Cursor stub waits for the owner
to bind the same client and chat before opening its first HTTP session.
The [driver tests](../../test/promptobus-driver-cursor.test.mjs) check this
order for the worker and reviewer. The [Cursor HTTP test](../../test/cursor-http-auth.test.mjs)
also opens a session with a pending binding. Initialization succeeds, but a
task read must return HTTP 403 until the owner binds the client.

The Cursor fixture client (`openHttpBus` in
[test/harness-cursor.mjs](../../test/harness-cursor.mjs)) retries one identical
`initialize` request after an exact revision-drift 409 at the returned
`authenticate` fence, and one unchanged `notifications/initialized` request
after the same refusal at the returned `body` fence. The retry keeps the URL,
the resolved bearer, the session headers, the serialized body and the request
id, and it requires both the URL and the resolved bearer to be unchanged when
the refusal arrives. Every other refusal is terminal: identity and grant
failures, exhausted proof, other statuses, other fences and every tool call.
A refusal that repeats ends the handshake after the one retry.
[test/cursor-http-handshake.test.mjs](../../test/cursor-http-handshake.test.mjs)
covers these cases with a stubbed `fetch`.

The aliased-temp standalone Codex fixture uses `makeSockDir` on POSIX and
checks its socket path against the portable 103-byte limit before launch.
Its temporary alias still exercises canonical context paths; the shared
fixture helper owns cleanup independently of the runner's temporary directory.

The standalone owner recovery fixture reports separately whether owner discovery,
native readiness, or a crash checkpoint was missing. If the owned process exits
before its milestone, the test reports its exit and stderr instead of waiting for the deadline.
Only the fixture's wait for the real native ready marker uses the measured load factor,
at most four times its 5000 ms base. This does not change any product deadline.

The managed Codex cleanup fixture tests a negative shutdown reply within the normal RPC budget. A socket timeout does not count as the expected refusal.

The launch-failure fixture only sends shutdown to a responsive holder. If the holder died before publishing a socket, it confirms the recorded holder and app-server exit before removing the fixture files.

The pipeline fixture sets `PROMPTOBUS_WARDEN=off` in its explicit MCP environment. Reading the step order does not need a background warden, which could otherwise write to the task journal during fixture teardown. The pipeline and model-routing tests compare durable journal files but exclude transient `.lock` directories directly under a task. The model-routing test still compares its repository snapshot without that exclusion.

The BB owner, Codex mock and native-store fixtures wait for discovery, a reply or a hook receipt. These deadlines bound fixture orchestration, not product latency. The native-store fixture keeps its distinct seed-lock budget; a missing receipt still fails the test.

The shared warden observation fixture replaces the record atomically, as the runtime does. It keeps a link to the original inode to prove that the restored record has identical bytes but a different revision, even if both writes share one filesystem timestamp.

The process pool runs both orchestration loops and the Cursor wake test.
They check delivery, session identity and event order with bounded waits.
The Claude loop still requires a silent-turn report from a real warden heartbeat.
For both the permission dialog and the usage limit, the session can report
the stall before the warden records delivery. Before advancing, the loop
requires the expected stall, zero unread messages and a delivery timestamp
newer than the send. The same step deadline covers all three checks.

Mixed startup, standalone Codex exec and policy checks, and
[deferred Claude startup](../../test/integration/service/standalone-root-startup.test.mjs)
run in separate homes in the pool. The deferred startup fixture checks the
launcher's ready receipt before release. Its missing receipt and stalled launcher
controls start their short timers only after the launcher reports the corresponding
state. It verifies guard exit by EOF and checks that publishing a new binding
preserves an earlier generation in the same store.

Stop deadlines and native hook contention stay in the serial group. The standalone
header fixture runs up to three readers together and waits for each group before
replacing credentials or publishing a competing launch.

The [Cursor Stop fixture](../../test/cursor-stop-bounded.test.mjs) verifies that
the test server lists the expected pane PID, chat ID and workspace hash before
timing the fallback. Stop reads the native state again within its own 1500 ms
load-scaled deadline. The readiness result never supplies a Stop decision.
For the two fallback cases the shell launcher records the native refusal and
exits with code 1. This keeps Node startup out of the fixed refusal while
the fixture still checks the fallback process and its effects on the pane.

The [teamlead test](../../test/promptobus-teamlead.test.mjs) follows the child
ID recorded in the root journal after launch. A preview generates its own
timestamp and can name a different child when the second changes.
The [Cursor cleanup test](../../test/promptobus-driver-cursor.test.mjs) reads
each tool child's PID, parent PID and command in one `ps` snapshot. It checks
only children of the recorded pane. Detached workers still require the session
marker in their environment. The environment query includes the test process
as a live control, so it can confirm an empty set when every candidate has
exited. A failed query or missing control fails the test.

The Cursor cleanup fixture waits for both the native start and the persist receipt
before testing a foreign session name or an existing chat ID. It checks both
observations against the pane and still requires the fixture to stop its own pane.
In the Claude admission fixture, prompt and tool hooks read invalid input on
independent pipes. Codex shutdown tests overlap requests only for separate
holders with their own app-servers and homes. Driver Stop tests that change
the process environment run separately.

Managed launch fixtures revoke grants before stopping their service.
[Fixture shutdown](../../test/stop-test-service.mjs) retries only while the
last observations settle. It starts no new attempt after five seconds. A
live client, a warden task or another request still fails cleanup.

The Claude loop selects Claude for both roles. The mixed loop selects a Cursor
worker and a Codex reviewer. Both use the same named assertions in
[`scenario.mjs`](../../test/scenario.mjs). The live canary receives those
results through its existing report callback. The first knock can wait for
the warden heartbeat that refreshes the session snapshot. Step timings are
measurements and do not change the deadlines.

The mixed hygiene suite runs two full exchanges with isolated stub clients.
One verifies deletion after both stops with a reordered personal registry
and a process that exited between observations. The other changes the
personal config and verifies retention. Unreadable baselines fail before
sandbox creation. Other final observation faults interrupt the script at
worker spawn after warden startup. Each case requires the specific failure
and retention in addition to the nonzero exit.

The Cursor worker in these scenarios and the Codex worker in the single-driver
hygiene suite wait for a successful `spawn` exit before opening the MCP session.
This keeps initialization and the first send clear of the launcher's journal
updates. The Cursor trace must show the release before the MCP session.
The Codex trace must show the release before a successful first send.
The [mixed SIGTERM tests](../../test/live-mixed-stand.test.mjs) use a
separate release file for each launch in their shared Cursor home.
A launch that stops before the first turn leaves no stale wait for the next run.

The E2E scenario waits for persisted notification health within its existing
step deadline. A socket postcard receipt can precede the end of the warden
round that writes the channel and knock count; the receipt alone does not
establish those persisted fields.

Scripted fetch-then-send turns establish a readable delivery baseline before
fetching. Unreadable health data does not count as an absent mark. If the
baseline is still unreadable at the deadline, the fixture does not fetch.
A newer mark written during the fetch can satisfy the barrier; without one,
the fixture records the timeout and does not send the reply. The
mixed scenario records late delivery and re-knock evidence separately from
whether the turn yielded and the session remained alive. The Cursor driver
fixture checks the runtime-resolved tmux path and compares the driver record's
pane PID with both the listing and the pane record in its own home.

Native Codex fixtures use the generated HTTP configuration with their own bearer
and actual thread metadata. A completed turn alone does not prove its bus action:
the fixture checks the successful tool response in its trace. Managed launch
fixtures own a separate short private service directory. Teardown revokes only
its grants, aborts its task seats and requests owner shutdown; a refused cleanup
fails the file. It runs before exit removes a direct-file home and its sealed
PATH, so process observers remain available until shutdown is confirmed.
[test/owned-service-cleanup.test.mjs](../../test/owned-service-cleanup.test.mjs)
checks this order with an actual owned service. Fixture teardown is not a native
Stop receipt.

**Service fixtures have a separate sweep.** `makeServiceTestDirectory` uses the
harness temp root if the canonical socket path fits. Otherwise it uses `/tmp`.
The runner visits both roots once, even when they resolve to the same directory.
Register suite prefixes in `SERVICE_TEST_PREFIXES` and keep them out of the
generic sandbox and socket lists. The sentinel checks the helper's literal calls
against the inventory in both directions. Live scripts use a separate inventory
and the suite does not sweep their homes.

The allocator writes a stage marker with its path, filesystem identity, and the
creator's process birth identity. It publishes the fixture under a different name
before returning a path to the caller. The runner only removes interrupted
allocations from that unpublished staging namespace. It requires a private stage
at least an hour old, a matching marker, a confirmed allocator exit, and no other
entries. The sweep pins and isolates the stage, verifies the same evidence again,
and removes only the marker and the empty directory. If the stage changed, the
runner reports the retained path and leaves the original name alone. A failed
root read reports the path and error.

The ordinary runner reports older published homes separately from unverified
staging. Published homes stay at their original paths. A legacy marker identifies
the allocator, not all consumers of the published path. Service startup can
prepare paths before taking a lock, and no fixture-wide lock covers every
admission or recovery path.
A dead discovery PID or a closed socket cannot authorize automatic removal,
even for a nested service home. Unmarked leftovers stay at their original paths.

**Opt in to a contained Linux service fixture** when testing cleanup after a
launcher crash. Run this only as root in a disposable, preprovisioned Linux guest
with private loopback, no host directories mounted, Node, Python with pidfd
support, and util-linux `unshare`, `mount`, and `umount`. Build the checkout first
and use a dedicated non-root fixture UID and GID (replace both example IDs):

```sh
mkdir -m 0711 /pb-contained-check
node test/run.mjs --contained-service --disposable-linux \
  --work /pb-contained-check --uid 20001 --gid 20001
```

Run the containment helper's unit checks separately with `python3 test/contained-service-proof.test.py`. The ordinary test runner does not discover Python unit files.

The job runs the same service start helper as the ordinary cleanup test. The
allocator selects the short or fallback root **inside** the private mount. The
controller validates the published directory before allowing service startup.
After sealing the job, it refuses a late launch before path access. It leaves the
directory in place while the detached daemon answers on its original socket,
then confirms namespace exit and the same directory generation before removal.
An incomplete process proof or a marker copied to another directory does not
authorize removal, even after namespace exit.
Require exit `0` and `summary` with `passed: 2`. After a successful unmount, the
job removes its empty mountpoint and outer directory so you can reuse the same
empty `--work`. A refusal is not a cleanup pass; use the guest's existing
disposal procedure rather than retrying on host paths. The opt-in command exits
before the ordinary runner creates a run directory or sweeps. Plain `npm test`
does not use this job; existing published homes stay outside its scope. Forced
namespace shutdown is not a native Stop receipt.

The managed-retirement fixture holds an actual worker observation across its
last native Stop and client revocation. Teardown retries the owner's Stop only
when its refusal names pending observations, zero clients and no other requests,
and diagnostics show no task work. Observation draining is bounded to 5000 ms.
A non-draining observation fails with the original refusal as its cause; a live
client or other active work remains a refusal. The fixture records the actual
held/released observation, Stop responses and terminal service exit. Its fallback
cleanup releases only its own observation and stops only its owned child, while
retaining the failing verdict.

Scripted Claude participants retain their stdio path and read generated HTTP
descriptors through [participant-http.mjs](../../test/participant-http.mjs).
HTTP startup executes the configured SessionStart commands with the native input
before MCP initialization and tools. Hook arguments select a test script; an
authenticated mailbox reply must independently match its home, task and address.
Neither those coordinates nor `config.env` supply bearer or native authority.
The daemon environment stays hostile and may retain a previous launch's bearer.

For explicit `--mcp-config`, the configured `headersHelper` command runs in the
primary session directory, with the supplied session environment; its JSON
headers override static values. This follows the
[Claude dynamic-header contract](https://code.claude.com/docs/en/mcp#dynamic-headers).
The fixture does not establish the installed background daemon's config-load or
environment timing. Parser/protocol tests are in
[participant-http.test.mjs](../../test/participant-http.test.mjs); the controlled
native-hook test in
[participant-http-native.test.mjs](../../test/participant-http-native.test.mjs)
also requires a pending owner to deny tools when SessionStart is omitted.

Isolate each suite from personal binaries and sessions and from concurrent runs in other worktrees.

**Every sandbox and socket prefix is on the sweep list.** A run that is cut off — Ctrl-C, a file taken down at the file timeout, a crash — never reaches its own cleanup, and the leftovers are removed by the sweep at the start of the next run ([test/tmpdir-sweep.mjs](../../test/tmpdir-sweep.mjs)). Suite sandboxes use the hand-built `SUITE_PREFIXES` list in `$TMPDIR`; a two-way sentinel in `tmpdir-sweep.test.mjs` greps `test/` for every `makeSandbox('…')` and every `mkdtemp` of a temp directory, requires every literal to be covered, and rejects every list entry that covers no literal. The sentinel checks qualified and imported forms of `tmpdir` and `join`.
The sentinel reports the file and prefix when `mkdtemp` receives a bare prefix. Node resolves it against `process.cwd()`. A participant without write access to that checkout gets `EPERM` before the file can report a verdict. A literal starting with `/` passes as an absolute path. Exercise both the pattern and the refusal predicate with samples
assembled from fragments so the sentinel does not match its own fixtures. A clean
tree can contain zero bare prefixes, so the samples must independently reach the check.

The runner sweeps directories matching `SOCK_PREFIXES` under the harness temporary directory and `/tmp` after the same one-hour cutoff. It writes an owner marker with the run pid as a second line of defence, then probes each aged socket; a live listener or any unknown probe result holds the directory instead of deleting it. Adding a sandbox or socket with a new prefix means adding the prefix; the sentinels say so on the next run.

**Every suite file diverts home at module load.** The runner gives each file of a run its own home, so a run started with `npm test` never touches the operator's. A file run BY HAND has no runner, and that is the case the diversion is for: it applies the shared hygiene list — home, the warden switch, the closed list of inherited names, the `PATH` seal — from [test/home.mjs](../../test/home.mjs), and every suite file imports it before any module that is not a Node built-in, because one that resolved a home path at load would see the real one. The same boundary removes all four known harness identities before a fixture installs the one it is testing; otherwise a suite run from a participant of another harness presents two identities and turns a foreign-session check into an owner action. A built-in captures nothing, so `node:fs` above the line is not the hazard. `home.mjs` borrows nothing itself — the sandbox is written out in it rather than taken from `sandbox.mjs`, which statically imports three package modules — and the sentinel checks that too. The sentinel in `tmpdir-sweep.test.mjs` verifies the import order in every discovered suite file.

**A machine-wide read is scoped by something the run owns.** A second `npm test` on the same machine is the normal state — a worker run by tracks starts one per worktree — and per-file sandboxes do not separate two runs in the process table, on a tmux server, or in `/tmp`. Every such read must be qualified by a path, a pid or a mark that belongs to this run alone; a program name is not one. The register of the reads the suite makes today, and what each is scoped by, is in the header of [test/run.mjs](../../test/run.mjs), beside the serial group.

The Cursor test stand publishes session JSON through a sibling temporary file and atomic rename. Queue readers see the complete previous or next record, and session listings include only published `.json` files. A partial write must not make a live queue reader treat its session as stopped; `test/harness-cursor-session-atomic.test.mjs` holds a write open to check that window.

**Wait for a complete read.** Use `waitFor` with a bounded timeout for files
another process writes. A probe that parses such a file must not let a half-written file throw out of the wait: `readCompleteJson` in `test/harness.mjs` reads a missing or unfinished file as `null` so the wait retries, while a bare `JSON.parse` in the probe aborts the whole suite file. And when a wait does run out, the failure has to say so — the detail carries `TIMEOUT after <ms> waiting for <file> — the stand had not written the thread; this says nothing about the product`.

For Cursor wake delivery, take the inject lock path from `lockFile`. Wait for
the previous writer to release it and report that check separately. A warden
can acquire it again between the final poll and the delivery call.

**A stand that kills its participants waits for them to die by the clock, not by a count of polls.** `stopAll` in [test/harness.mjs](../../test/harness.mjs) sends SIGTERM to every participant and then waits for all of them to exit, up to `timeoutMs` in total, ten seconds by default, polling every 25 ms; it reports the ones still alive when the time is spent. A participant that never exits costs the whole bound. [test/harness-stop-all.test.mjs](../../test/harness-stop-all.test.mjs) checks a participant that exits 1.5 s after SIGTERM and two that ignore it, including their reported IDs and registry cleanup. A controlled clock verifies the remaining wait for the second participant when the first consumes part or all of the shared allowance.

**A window fixed in milliseconds is stretched by the load of the machine.** A stub command and a CLI call are each a Node process, so on a loaded machine the steps before an awaited event take many times their idle time while a fixed deadline or ceiling does not grow. `loadScale()` in [test/sandbox.mjs](../../test/sandbox.mjs) starts a child that burns 40 ms of CPU time and reports how long that took on the clock; the slowest of two such runs over 40 ms is the factor, between 1 and 10, kept for ten seconds. On an idle machine it is about 1, so a window keeps about its written value; a start that fails, or an answer that is not a number, counts as the cap. `cursor-stop-bounded.test.mjs` multiplies every deadline, hold and wait of a case by the factor, and `shared-service-native-store.test.mjs` multiplies the 5 s ceiling of its waits, and the lock wait of its fixture, by it up to four times; a launch that misses its hook receipt returns `code: null` with the missing receipt named, so the checks that need it go red instead of the file aborting; the wait for the service's discovery record still throws, and a later step that needs a live first launch can still stop the file. A factor above the cap of ten is not covered. [test/sandbox-load-scale.test.mjs](../../test/sandbox-load-scale.test.mjs) pins the floor, the cap, the failure paths and that the factor follows the reported time.

**A fetch-then-send pause waits for the delivery mark.** For `untilDelivered`,
[deliveryBarrier](../../test/delivery-wait.mjs) takes a readable `health.json`
baseline before fetching mail. Wait for a newer `deliveredAt` for that address
before sending. Both waits share one deadline. A timeout names the file and
stops the remaining actions. Sleeping one tick cannot guarantee this order.
Launch turns have no preceding knock and skip this wait. A scripted pause that must hold the turn, `{ wait: ms }`, stays a sleep for the whole interval: ending it on the delivery stamp would idle the session before a delivery into a busy turn. For a missing Codex binary, use the configured readiness budget and check the spawn error in the session record. A lifecycle file that reads the task journal or a thread file another process writes retries a torn or missing read. When the journal is still absent at the end of the wait, that verdict fails and names the wait, and the file goes on to the checks below it.

**The rule covers temporary tooling as well as suite code.** `pgrep -f "test/run.mjs"` matches a command-line substring, including the same runner in a neighboring checkout. A waiter can outlive the run it was meant to observe. Wait on a process this run started or a receipt it owns instead.

**PATH is sealed; an unstubbed binary name resolves to nothing.** Sandboxing `HOME` and `TMPDIR` seals nothing by itself — a child process escapes through `PATH`. The runner hands every suite file a `PATH` of one directory, holding a symlink per binary in `REACHABLE_BINARIES` ([test/hygiene.mjs](../../test/hygiene.mjs)): `ast-grep`, `env`, `git`, `gzip`, `mkfifo`, `node`, `npm`, `pgrep`, `ps`, `sh`, `sleep`, `tar`. Nothing else is reachable, and in particular no harness binary is — `claude`, `cursor`, `cursor-agent`, `agent`, `codex` and `tmux` are absent on purpose. A file that needs one stubs it (`stubCommand` + `withStubPath` in [test/sandbox.mjs](../../test/sandbox.mjs), which prepend to the sealed value rather than replacing it); a file that forgot gets ENOENT naming the command, which is the outcome the seal exists for. Adding a name to the list means saying in the comment beside it which check needs it.

An unstubbed Cursor `tmux` lookup exercises the "not found in PATH" refusal.

**A fixture that starts a copy of the Node executable copies it with `copyNodeExecutable` from [test/sandbox.mjs](../../test/sandbox.mjs).** A Node build linked against a shared libnode, such as the Homebrew build on macOS (`@rpath/libnode.147.dylib`), loads the library from beside the executable, so a bare copy does not start and the file fails on a `dyld` error or on an unrelated timeout. On macOS, the helper asks `/bin/cp -c` to clone the executable into a new file. It falls back to an ordinary copy if the command fails. The helper lists the executable's `@rpath` libraries with `/usr/bin/otool` and puts a symlink beside the copy to each one it finds in the executable's own rpath directories. Both tools use absolute paths because the sealed `PATH` does not provide them. Outside macOS, the helper uses an ordinary copy with no library lookup. [test/sandbox-node-copy.test.mjs](../../test/sandbox-node-copy.test.mjs) starts the copy, checks that its file identity differs from the original and, on a build that links such a library, requires the symlink.

Owned process fixtures publish JSON readiness with a same-directory atomic rename. The incomplete-write barrier in [root-process.test.mjs](../../test/root-process.test.mjs) checks that readiness stays hidden until the complete packet is published.

CI runs `npm test` with the job-owned `runner.temp` as `TMPDIR`. Local acceptance uses a canonical temporary root. This makes fixture setup explicit while tests retain their own link and alias cases. Product compatibility with arbitrary root aliases remains a separate boundary.

The Linux job sets `PROMPTOBUS_TEST_POOL` to 4. On four-core GitHub runners, four files in parallel finished the full suite faster than two, five or six. The serial group still runs alone after the pool.

**The environment is closed the same way: a suite file inherits a list of names, not everything minus a list.** The runner builds each file's environment from `INHERITED_VARS` in [test/hygiene.mjs](../../test/hygiene.mjs) — locale, terminal, time zone, the OS user, the temp directory, the Windows system names and `PROMPTOBUS_DOCS_REV` — and `RUN_VARS`, the names the run issues itself: home, the sealed `PATH`, the Claude config directory, the warden switch and the run's three traces, the lease directory, the Cursor install list and the seal marker `PROMPTOBUS_TEST_PATH_SEAL`, which lets a nested apply keep the built seal instead of building a second. Every other ambient name is dropped, and [test/home.mjs](../../test/home.mjs) applies the same filter at module load, so a file run by hand is covered too. The session that starts `npm test` carries whatever its host and its harness put there, and a list of names to drop covers only the names someone has already found. A tool's location — `GIT_DIR`, `npm_config_userconfig` — and a credential get past such a list the same way. [test/runner.test.mjs](../../test/runner.test.mjs) starts a runner copy with names no list knows — a fictional service's lever and home, a product location override, two tools' locations — and requires that a suite file sees none of them, sees no name off the two lists, and still sees the inherited `TZ`; without that last check an emptied environment would pass as a closed one. macOS writes `__CF_USER_TEXT_ENCODING` into every process it starts, whatever the parent passed, so that name is on the list. A name is added with the reason its value cannot point at a person's state, written beside it. A consumer whose own suite calls its own hooks or services asserts there which of its variables those must not inherit: this suite drops such a variable because no list names it, not because it knows the variable.

The shared-service authority fixtures keep request refusal and lifecycle cleanup distinct. The native binding fixture holds only its owned service housekeeping callback while invalid launch metadata is checked against the full state snapshot, restores the metadata, and releases the callback. A separate owner-status case warms a fresh actor, keeps the metadata invalid and checks that the grant, session and replay subtree are removed without a bus mutation or a new outcome. The operation authority fixture warms a fresh actor for every negative publication and runs owner status before restoring its metadata, so retirement of one grant cannot prevent a later variant from reaching its dispatch fence. These checks are in `test/shared-service-native-binding.test.mjs` and `test/shared-service-operation-authority.test.mjs`.

**A standalone file has its own watchdog.** [test/home.mjs](../../test/home.mjs)
starts an unreferenced 240 s timer. It lets an empty event loop exit and names
active handles with `getActiveResourcesInfo()` if the deadline expires. Under
the runner the 300 s file deadline remains a separate backstop.

The watchdog cannot distinguish a leaked handle from legitimate work.
A file that legitimately needs longer is split, moved to the serial group, or given a larger `WATCHDOG_MS`. **The limit, stated rather than discovered:** a file spinning inside synchronous work never returns to its event loop and runs no timer of its own, so the watchdog does not catch that shape at all. Only the runner's `SIGKILL` reaches it, and only under a run. What the suite files leave in `$TMPDIR` on a hand run is a different question and is answered by the sweep above, not here.

**A file that finished its checks does not hold its lane.** A bounded wait on a child, `Promise.race([child.done, <timer>])`, settles when the child exits, but the losing timer still holds the event loop until it fires: the file has printed its last verdict and keeps a pool lane, or the serial slot, for the rest of the timer. Such a timer is `unref()`'d, as the stands do; a timer that is the only thing a wait depends on stays referenced, or the file exits mid-wait with code 13. The runner names the shape it cannot prevent: [test/verdict.mjs](../../test/verdict.mjs) prints `⏸ idle N s after the last verdict` when a file that finished naturally did so at least `IDLE_REPORT_MS` (5 s) after its last verdict, and the end summary lists those files without failing the run.

**A fixture built from the checkout copies what git lists, not the directory.** [test/promptobus-package.test.mjs](../../test/promptobus-package.test.mjs) packs a copy of the repository, and the copy is the output of `git ls-files --cached --others --exclude-standard`: tracked files with their working-tree content and new files git does not ignore. Ignored trees — `dist/`, generated `lib/` and `bin/` output, agent worktrees under `.promptobus-worktrees` and `.claude/worktrees` — stay out, and a verdict checks that the copy holds exactly the listed files.

**The runner keeps a time ledger and hands the longest files out first.** Every run appends one JSON line per file — `kind: "file"`, the run id, `outcome` `pass` or `fail`, `ms` — and one `kind: "run"` line with the wall time, the file and failure counts, the pool width and whether `--files` made it partial, to `node_modules/.cache/promptobus-test-ledger.jsonl`, or to the path in `PROMPTOBUS_TEST_LEDGER`; an interrupted run writes nothing. A checkout without `node_modules`, such as a fixture repository that plants the runner, keeps no ledger. The pool takes files by descending median over the passing lines of the last eight runs, a file without history first and ties by name, because a long file handed out late stretches the tail of the pool. The end summary prints the run's wall time and names every file that took at least twice its median and 5 s more, given three passing samples; the section does not fail the run. `PROMPTOBUS_TEST_POOL` sets the pool width — a whole number from 1 to 99, anything else refuses before a file starts — so another width can be measured without editing the runner.

**Process-group cleanup.** The runner starts files with `detached` and
signals the negative PID at the deadline. Signalling only the child would
leave its descendants alive. [The runner fixture](../../test/runner.test.mjs)
identifies a child by its unique command-line marker, never by program name.

A child that detaches into its own group survives that signal. This includes
the warden, the Codex holder and long-lived stands. Detached files rely on
the runner to relay terminal signals. If the runner dies, the watchdog still
requires a responsive event loop.

The [OpenCode cleanup fixture](../../test/promptobus-opencode-cleanup.test.mjs)
waits for the replacement child's `exit` event before restoring the old record.
The OS can report a zombie as dead while the PID still exists.

Two further run-level gates at the tail of [test/run.mjs](../../test/run.mjs) watch what a run may LIFT, and they are mirror images. A warden may not be auto-lifted at all, so that gate judges the ACT: the lift point appends a line to the run's warden trace, and any line is a failure. A Codex holder is started on purpose — the Codex file lifts real participants — so its gate judges the MOMENT: the driver appends the pid and the session file at every holder start, and the tail refuses a holder still alive when the run ends, matching the pid against the session file in its live argv because the system reuses process numbers. A holder reaps itself once its session record goes, and the record goes with the run directory, so a red gate means a holder was still holding a live session. Neither gate kills anything; both name what is left.

**Warden environment.** `PROMPTOBUS_WARDEN=off` prevents a lift and `PROMPTOBUS_WARDEN_TRACE` records one. Children that inherit the environment receive both settings. When building a child environment explicitly, forward both variables if set. For example, `mcpConfig` in [lib/driver-codex.ts](../../lib/driver-codex.ts) writes the participant MCP server's `env`.
The stand does not verify how a native harness propagates its environment.

The seal is watched, not assumed. Every command the package launches through `run` is appended to the run's resolve trace ([lib/exec.ts](../../lib/exec.ts), variable `PROMPTOBUS_EXEC_TRACE`), and the runner refuses a run in which any of those paths lies outside its own run directory. A name that resolved to nothing is not counted — that is the seal working. The boundary is `run` itself: a test file that calls `spawnSync` on its own does not pass through it and is not traced; those calls are `process.execPath` and stub binaries inside the file's own sandbox, and the route the gate exists for is the one through the bus boundary.

**Native driver tests require readable process lists.** Their test-only process
probe accepts status 0, including an empty successful result, and `pgrep` status 1
only when no spawn error or signal occurred. A failed `ps` command is never a
no-match result. Probe failures retain the exact command and arguments, status,
signal, original spawn error and untrimmed stderr, and produce a named failed
verdict. The native tests retain `null` for an unmeasured process list, keep their
positive liveness and cleanup assertions red, and continue teardown. Run these
tests in an environment that permits their process measurements; changing global
permissions or skipping a failed measurement does not verify cleanup.

When a session record has several publication stages, wait for the stage the
assertion checks. In `promptobus-driver-codex.test.mjs`, the unresolved-request
check waits for both `pendingRequest` and `lastEvent: holder-reply:<method>`.
The earlier request record alone does not establish that the holder has replied.
See [the Codex holder](../reference/03-cli.md#the-codex-holder).

## What the stands prove, and what they cannot

The routing adapter tests use local protocol fixtures. Static Claude and Cursor
answers use executable shell fixtures on POSIX. The deadline and pipe tests
exercise child processes. The routing matrix checks eligibility without starting
a participant. A passing fixture cannot certify a model's quality for a role.

**A live measurement without its executing copy recorded is not attributable.** The lift line
and holder journal header record the resolved CLI entry path, the executing Promptobus package
path and version from `import.meta.url`, and the host version separately; the participant binary
version is recorded when the host already read it. A precheck for this class has three parts: the
state under test, the participant home state, and the version and path of the copy that raised the
process. A stand shape or a changed output line cannot substitute for that provenance. A version
without the package path is insufficient when tree and installed copies share a version. These
fields identify a location and reported release, not exact code identity: different revisions at
the same path and version remain indistinguishable. Two consequences for whoever writes the check.
A verdict that runs from the tree and asserts the tree's own path proves nothing about the
discriminator — it is true for any resolution, including a wrong one taken from `cwd`; the copy has
to be run from a second path and name itself. And a header rebuilt from a record that carries no
package field says `unresolved`, never the reading copy's path: a record written by another copy
signed by its reader is the same false attribution in a quieter form.

A harness stand is a stub binary, not the tool. It answers the protocol the driver speaks
and does nothing else, so a check written against one proves the mechanism's half of an
exchange and never the harness's. Where the two are confused, a probe comes back green on
a broken mechanism.

On POSIX the fixture launcher can answer a version probe, print a published
session list or return the stand's model catalog without starting Node.
An injected Codex catalog fault still goes through the JavaScript stand. Cursor reuses a single rendered row only
while the session file still matches and the process is live. Other requests
use the JavaScript stand. The driver still starts a process and reads its output.

The Codex stand loads its request and response validators on the first approval
exchange. It validates the request before sending it and the reply before
resolving it. An empty service fixture needs no cleanup process. Anything
besides its owner marker, or a failed directory read, requires the helper.

The standalone root tests exercise invalid policy versions, checkout boundaries
and refusal variants through `standaloneRootExecPlan`. They also run the CLI
preview from a symlink outside the checkout and exercise both preview and
actual launch with a disabled harness. Each refusal must leave service and
launch state untouched.

The Codex stand records `cwd` on `thread/start` without entering it. Check
that the plan creates the reviewer directory on disk before launch. A
successful stub reply cannot verify the directory exists.

The general rule that follows: when a mutation probe leaves the suite green, ask what the
stand observes before concluding the code is unnecessary. Two outcomes are legitimate — the
code is genuinely dead and goes, or the property is real and must be re-expressed where the
suite can see it. "The probe was silent" is not a third one.

**Verify the MCP child separately.** Claude Code can merge the launch
environment. Codex and Cursor can replace it. A variable visible to the
harness need not reach its MCP child. Use an isolated sentinel to verify
propagation without collecting the child's environment.

Check both conditional branches with a distinct sentinel. Verify absence
with `in` to distinguish an omitted environment variable from an explicit
`undefined`. Include rows without optional fields to exercise fallback.
Compare `self-wake` outcomes separately from their reason strings.

Select a participant's status line by the complete address and the following
`·` separator. A prefix can match a neighbour and an updated record can move to
the tail. Fail a missing selection with the actual output for diagnosis.
Never run the assertion on the entire output as a fallback.

## Live harness scenarios

Four scripts in `scripts/` drive the package against real harness binaries. They are the package's own live checks of its drivers: no consumer copy is needed, and no run against a real binary is in `npm test` or in the gates. Each run spends an account limit, so a person starts one by hand.

| Script | Lineup | Flags |
| --- | --- | --- |
| `live-codex.mjs` | one Codex worker, read-only | `--model <id>` |
| `live-cursor.mjs` | a Cursor worker and a Cursor reviewer | `--model <id>` |
| `live-mixed.mjs` | a Cursor worker and a Codex reviewer | `--cursor-model <id>`, `--codex-model <id>` |
| `live-e2e.mjs` | the E2E scenario of `test/scenario.mjs` on Claude Code | none |

`node scripts/<script> --help` prints the purpose, the flags and the price, and starts nothing. An unknown flag, or a flag without its value, exits 1 and names the known flags. Both happen before any sandbox, task or session exists.

A syntax check is `node --check scripts/<script>.mjs`. It parses the file and runs nothing. Importing the file throws `LIVE_SCRIPT_IMPORT` and starts no session. The live route is the documented `node scripts/<script>.mjs` command: that process is the entry point, and it leaves `PROMPTOBUS_STUB_BIN` unset.

A stand is the approved stub entry. Before the stand spawns the script, it proves each harness name is a stub in one directory and each state home is that stand's directory, outside the user harness homes (`.cursor`, `.codex`, `.claude`, `.promptobus`). The spawn sets `PROMPTOBUS_STUB_BIN` to that directory. The script then resolves those names only inside it. A missing stub refuses with `refusing to search PATH`. A home under a user harness directory refuses as well. The refusal does not select an installed binary. After the proof, the script sets `PATH` to that directory and sets `PROMPTOBUS_CURSOR_INSTALL_DIRS` empty, so a later raise of `cursor-agent`, `agent`, `cursor`, `tmux`, `codex` or `claude` does not use an inherited `PATH` entry or a Cursor install directory. The suite path seal is the only entry that may follow the stub directory.

A run that names a Codex model the binary's own catalog does not know exits 1 the same way — before any sandbox, task or session exists ([codex-models.mjs](../../scripts/codex-models.mjs)). The catalog is the binary's local `codex debug models`, read once before the first raise in `live-codex.mjs` and `live-mixed.mjs`, from the owner home the lift authenticates from — `ownerCodexHome`, the durable host override over `CODEX_HOME`, so the preflight and the raise see one account even when the ambient `CODEX_HOME` names another home; when the catalog cannot be read, the run refuses too, because a session started on an unverified model is spent on a refusal. A hidden catalog entry is still a named model: visibility does not gate naming. Whatever model reaches a raise — named or the driver's default — is one the catalog knows.

Each run builds its own workspace in a sandbox under `$TMPDIR` on the standalone host (`promptobus.json`), drives the package from this checkout (`PROMPTOBUS_E2E_ROOT` names another tree), and strips the session identity variables of the shell it runs from. The CLI, drivers and shared-service fixture use that same mechanism root. It ends with a verdict count and exits 0 only when every verdict passed.

The Codex, Cursor, mixed and E2E scripts set `PROMPTOBUS_ROUTING_STATE_DIR` to `<sandbox>/model-routing` for their Promptobus commands, replacing any inherited value. The package canary sets it for the installed CLI, and its E2E child selects its own sandbox. Preflight and late-start limit marks update `<sandbox>/model-routing/cache.json`; `done` appends eligible records to the sibling `<sandbox>/model-routing/telemetry.jsonl`. This does not isolate the user overlay, authentication or harness registries. To verify file placement without a provider, run `node test/model-routing-standalone.test.mjs` after the build.

**Every run has its own task id, stamped to the second, and prints it** (`▸ task:`, or the `loop task` trace line of the E2E scenario). The E2E loop task is `e2ebus-` plus a random suffix and that stamp. Its participant titles carry the full identity too, because the readable stamp in a session name stops at minutes: two runs in one UTC minute would otherwise lift sessions with the same name, and the session registry of a harness is shared by the whole machine. A stale session of a run that was cut off would then answer in the new run's place.

**A run cut off by `SIGINT`, `SIGTERM` or `SIGHUP` runs the cleanup of its `finally` and exits `128 + signal`.** `finally` itself never runs on a signal. The cleanup is prepended to the signal's listeners ([live-abort.mjs](../../scripts/live-abort.mjs)): the sandbox helper of `test/sandbox.mjs` registers its own handler first, removes the sandbox and exits 130, and an appended cleanup would never run. Cursor, mixed and Codex use its awaited form — `onAbort` waits for a thenable cleanup up to a bound and then exits with the signal's code — and their sandboxes opt out of the sandbox helper's signal cleanup (`makeSandbox` with `signalCleanup: false`): that handler would remove the sandbox and exit 130 before an awaited cleanup ends, and the stops need the records under it until they return. E2E uses the awaited handler in [live-run.mjs](../../scripts/live-run.mjs) and keeps its stand outside the sandbox exit hook. Cleanup touches only what the run started:

- Cursor: the run uses a private task/service owner fixture. One memoized cleanup starts both owned participant Stops with remaining time from a single 5000 ms deadline, awaits their outcomes, and then uses scoped task/service controls. The former warden CLI process group is not an owner. Service closure has its separate existing boundary and physical PID/birth proof; this fixture never stops a workspace owner containing foreign tasks.
- Claude Code: a fresh registry read binds the full session id, task participant, cwd and PID birth before `claude stop`. E2E awaits the stop and process cleanup; uncertainty preserves the stand and leaves the run unsuccessful.
- Codex and mixed: the cleanup awaits the drivers' stops — `stop` takes `{ timeoutMs }`, bounding the shutdown ask and the death wait, and the Cursor persist stop runs as a cancellable awaited command under the SAME deadline as the polling after it, so a hung harness command is cut off at the budget instead of waited out. `live-mixed.mjs` starts both raised participants' stops with the remaining deadline, then closes its task seat and owned shared service alongside them. Service inspection cannot prevent either native stop attempt. A failed service close reports unconfirmed cleanup; a successful one returns the validated owner PID and birth for the pre-exit physical-death check. Each cut-off run prints its own pre-exit liveness sample of the PIDs it stopped, taken while the sandbox still exists: once the exit hook takes them, a reader cannot tell a real stop from the teardown, because the holder's 5 s record watch ends the thread either way.

The mixed abort sample takes the worker pane PID from its lift record, without a
synchronous tmux query before either Stop. Cursor Stop yields during tmux and process
tree preflight, every pre-confirmation tmux poll and the named fallback, with each
awaited command consuming the original remaining deadline. Unknown observation or
fallback retains the record; only confirmed absence permits residual orphan/tool
reaping. The
mixed stand holds its real tmux stub until the native holder records `stop/requested`;
the unchanged participant-success checks require both Stops to complete. Selected
Codex command JSONL is copied with the turn logs before sandbox cleanup and after
Stop, including unresolved outcomes. Failure details retain that fixture JSONL so a
later missing PID cannot replace the native lifecycle evidence.

<!-- quote:../reference/03-cli.md -->
Normal mixed cleanup starts both native Stops before awaiting either, with one
5000 ms deadline established at cleanup entry. Each driver receives the remaining
allowance from that same deadline. Service closure has a separate boundary.
<!-- /quote -->

The whole cleanup is not claimed to finish in five seconds. The abort
caller's 5000 ms allowance and its Codex share are unchanged. Normal and abort
cleanup reuse each participant's first Stop promise, including refusal or rejection;
a signal cannot initiate a concurrent Stop or renew the existing allowance.

The [mixed cancellation fixture](../../test/live-mixed-cancel.test.mjs) injects a
clock into the production cleanup block. Retaining the sandbox advances it by
1250 ms; entering Cursor Stop advances it by another 1500 ms before Cursor is
held. The fixture checks that Cursor receives 3750 ms and Codex receives 2250 ms,
and separately checks that both drivers enter before Cursor is released.

Cursor and mixed transfer their registered sandbox out of exit cleanup and mark
it unresolved before the first cleanup await. A signal-handler timeout therefore
retains pending native records, participant homes and the sandbox. Successful
abort cleanup copies receipts and prints its pre-exit sample before explicitly
removing the owned sandbox. Normal cleanup removes it only after confirmed native
and service outcomes; a signal joins the same memoized cleanup. The 30000 ms
abort wait and native Stop allowances are unchanged.

Before removing the sandbox, mixed cleanup checks the task's warden seat at
`<bus home>/tasks/<task>/supervisor.json` and requires `ENOENT`. The pre-exit
receipt records the seat path and whether it is absent, present, or unknown.
A remaining seat or a failed observation retains the sandbox, even if the
service has exited.

`live-mixed-timeout-retention.test.mjs` holds the native Stop past the abort wait
in two modes, and only the abort mode waits the real 30000 ms: it requires the
`did not end in 30000 ms` line and an exit no earlier than that wait after the
signal. The normal cleanup transfer mode checks a state, not the deadline: one
Stop call, exit 143, the pending record, home and unresolved sandbox, the held
sweep and the closed service owner. It runs on its mechanism copy with the wait
rewritten to 5000 ms times `loadScale()`, capped at 30000 ms, and the copy refuses
to start unless the real wait occurs exactly once in the script. The limit is
that a transfer is never observed under the full 30 s wait; the abort path that
fires it is the same in both modes.

The confirmed-abort control releases the held Cursor Stop, then checks that the same pane exited and only its registry record disappeared. The Cursor-only fixture also holds Stop past a shortened abort wait and checks the unresolved stand after scoped sweep. Both use isolated fake providers. The fake package canary tests a parent-only signal separately from a signal to its process group; its normal run still checks the installed path, session environment, home snapshot and cleanup verdicts.

The normal mixed scenario confirms the Codex reviewer with `stop` before
`done` closes the task and stops the Cursor worker. The Cursor-only scenario
compares its session-directory entries against a baseline and keeps the stand
if a final read fails or finds an additional record. See
[Live Codex and mixed verification](../reference/03-cli.md#live-codex-and-mixed-verification)
for the three mixed registry verdicts.

The Cursor-only fixture in [promptobus-live-cursor.test.mjs](../../test/promptobus-live-cursor.test.mjs)
executes the startup list check and the final scenario verdict with injected
command results. Only a successful final list can establish absence; the tmux
and registry verdicts are independent. The fixture starts no Cursor session.

<!-- quote:../reference/03-cli.md -->
A failed registry baseline read stops the mixed run before it creates the stand.
A failed final registry verdict leaves the stand available for inspection.
<!-- /quote -->

Codex and mixed also keep the stand if their final process observation is unavailable or finds new
app-server processes.

<!-- quote:../reference/03-cli.md -->
Mixed runs may share a `TMPDIR`. Final cleanup removes only the current run's
stand after confirming its own cleanup; an unconfirmed result retains it.
<!-- /quote -->

The prefix or creation time of a neighboring stand is not cleanup evidence for
this run. The [pre-start sweep](#sweeping-run-directories) and the session
registry snapshots follow their own rules.

Normal mixed cleanup collects native Stop refusals, unconfirmed attempted Stops and
service-close errors, and still attempts service closure. An existing no-record
scoped no-op does not claim physical Stop. Any collected failure prevents hygiene
and sandbox removal and fails the run with the collected errors. Retention removes
only this process's registered sandbox from its exit/signal cleanup and sets its
own run marker's cleanup state to `unresolved`. Subsequent live-run sweep diagnoses
and preserves a marker with any cleanup field, including an incomplete state.
Abort cleanup also retains its registered sandbox after an unconfirmed native Stop
or service error. Other dead-owned and unmarked runs keep their existing cleanup
rules. An unreadable or mismatched owner marker does not establish a dead owner.

Resolve the retained participant through its driver and verify the same owned
process has exited, including required native terminal receipts. The owner can then
explicitly remove that one retained run directory. Automatic sweep does not clear
the cleanup field. This protection relies on the retained marker; arbitrary marker
edits are not a resolution of native Stop.

Mixed cancellation is latched synchronously before cleanup yields. The abort handler is registered before task creation and cold service startup. After the synchronous warden command, the script crosses the next native event-loop poll before lifting a participant, so a queued signal reaches cleanup first. Pending waits stop probing and reject the scenario after cancellation; later commits, lifts and bus messages are guarded. Each synchronous lift records its owned session reference before the event loop can deliver a signal. The abort handler keeps cleanup ownership and the sandbox until its stops complete; normal teardown and hygiene do not run alongside it. Normal and abort cleanup share one service-close promise, including its rejection. Once abort owns cleanup, normal teardown leaves that rejection to its unconfirmed-cleanup report; without abort, service-close failure still fails the run. `test/live-mixed-cancel.test.mjs` executes the production scenario block with held worker hello and stop barriers, releasing both a result and a timeout outcome while the abort stop is held, and checks successful and rejected service closure at the cleanup handover. The mixed stand also signals a real parent while its cold warden CLI is held with a live owned service, then verifies the same owner's physical exit before any native lift.

Codex cancellation is latched synchronously, including when a normal stop or normal cleanup stop is already awaiting. Pending hello and idle waits reject the scenario after cancellation. The existing owned session reference remains available to abort cleanup; completing an earlier normal stop cannot resume verdicts, remove the sandbox or start hygiene. Abort cleanup samples Stop while the sandbox exists. It removes the sandbox after confirming Stop, an empty owned registry and final hygiene. `test/live-codex-cancel.test.mjs` executes the entire production script with injected dependencies and held waits and stops; it releases the normal stop while abort stop remains pending.

`onAbort` reads and invokes a returned thenable under fault handling and adopts promises it resolves to. A throwing `then` getter or invocation is diagnosed, and a timeout or repeated settlement preserves the first signal code and one exit. `test/live-abort-thenable.test.mjs` covers these non-native thenables, including cleanup, getter and invocation exceptions that throw `null`, `0`, `false`, `undefined` or an empty string. The stop deadline bounds awaited command and polling work; synchronous `tmux`, process discovery and filesystem calls remain outside a hard wall-clock guarantee.

`SIGKILL` cannot be handled. What it leaves is swept by the next run of the same script: Cursor, mixed and Codex sandboxes carry the owner marker the suite runner writes (`RUN_OWNER_FILE` in [canary-runs.mjs](../../scripts/canary-runs.mjs)), and at start a script sweeps the earlier sandboxes of its own prefix only. One whose owner pid is gone is removed at once. One whose owner is alive is held. An unmarked one is removed when it is older than an hour. A reused pid holds a dead run's sandbox until that pid is free, and never makes a live run's sandbox removable. E2E uses its recorded process births and groups instead: missing or uncertain ancestry evidence holds the stand even when the owner has died.

The E2E sweep indexes both owned and watched process groups once per previous stand. It still compares individual process IDs with their recorded birth. Session cleanup checks registry shape at the read boundary and preserves the stand if a read is invalid.

The detached-child fixture requires the stand to survive an incomplete ancestry read. The native Stop case requires a live detached descendant. The signal case also permits cleanup to reap the descendant if it recorded the exact child under the owned parent before the parent exited.

### Live release canary

`node scripts/live-canary.mjs` installs the tarball into a fresh workspace and runs the shared Claude Code scenario against that installation. The canary checks the installed version and the mechanism root reported by the child; resolving a path in the parent would not prove which package the child used. It strips inherited bus identity from each child, without changing the parent environment. Otherwise a child could address the invoking session's task or store instead of the temporary workspace.

The child reports whether the scenario returned, its passed and total checks,
and its cleanup evidence. A completed scenario with all checks passing earns
its functional result even when a registered child exits and its descendants
can no longer be observed. In that case the wrapper reports unconfirmed
cleanup, retains the stand, and exits 1. A partial run cannot qualify through
a passing tally printed before it stopped.

<!-- quote:../reference/03-cli.md -->
The canary compares only the marketplace names in two snapshots of
`~/.claude/plugins/known_marketplaces.json`: before the installed version check
and after the live loop, even if the loop fails. Name order and changes to
values under an existing name do not affect this verdict; a name added or
removed between the snapshots does.
<!-- /quote -->

<!-- quote:../reference/03-cli.md -->
Only `ENOENT` counts as an absent marketplace file, which contributes an empty
set of names. Other read errors, invalid JSON, and an invalid marketplace map
make the observation fail.
<!-- /quote -->

The [home observation](../reference/03-cli.md#claude-package-canary-verification)
covers selected settings and plugin state, not the entire home or changes
between snapshots. It reports differences rather than repairing them. Teardown
reads sessions with the installed package's registry parser. An unreadable
session registry or a process listing without the checker's own PID leaves
teardown unconfirmed. The install tree identifies the run's processes; matches
outside it are reported separately.

### Sweeping run directories

[The shared sweep](../../scripts/canary-runs.mjs) scopes candidates by prefix and excludes the current run. The release canary and transcript sweeps keep the three newest previous directories for comparison and do not remove unmarked candidates younger than an hour. Root modification time can stop advancing while a run is still working in nested directories; position among the newest is not proof of liveness. Callers with ownership evidence can hold live or unresolved runs and remove confirmed dead ones ahead of the age limit. The sweep tests socket liveness out of process so the synchronous walker cannot block its own probe. An unknown result holds the directory. Reports distinguish successful deletions from refusals or holds and give both applicable thresholds when nothing was swept.

**The person's `~/.codex/config.toml` is hashed before and after a Codex run, without the `last_updated` and `last_revision` lines of `[marketplaces.*]` tables** ([codex-config.mjs](../../scripts/codex-config.mjs)). The person's own Codex rewrites those two lines in the background. A run has no writer on that file, because each participant runs under its own Codex home. Any other change reddens the verdict: an added trust entry, a changed MCP server, hook hash or marketplace source.

Both Codex live scripts refuse an unavailable config or process baseline before launch and fail on an unavailable final snapshot after cleanup. They accept `ENOENT` for missing config and a normal `pgrep` exit 1 for no matches, and subtract foreign PIDs from the matching baseline. The [single-driver hygiene tests](../../test/live-codex-hygiene.test.mjs), [mixed hygiene tests](../../test/live-mixed-hygiene.test.mjs) and [mixed registry tests](../../test/live-mixed-registry-hygiene.test.mjs) run the entrypoints with fake providers, inject failed observations and check the exit status and sandbox ownership marker. See the [observation contract](../reference/03-cli.md#live-codex-and-mixed-verification).

A review round in `live-mixed.mjs` is answered by the reviewer's next result that was not in the orchestrator's mailbox before the round, and a separate verdict requires that result to name the round's diff file. In `live-cursor.mjs` the review subject carries its own marker, the round's diff file has to carry it, and the reviewer's report has to name that diff file. Persist-session and process verdicts refuse when `tmux` or `ps` cannot be read, rather than reading an empty list, and `live-cursor.mjs` and `live-mixed.mjs` exit 1 with the reason before they raise anything when the `tmux` list cannot be read at start.

What the suite proves about these scripts without a harness: `test/live-codex-stand.test.mjs` refuses a model the stub catalog does not know and a catalog the stub cannot read, with nothing raised, drives `live-codex.mjs` whole against the stub `codex app-server` on a model the catalog knows, then cuts a third run off after the participant is up: the verdict is the child's own — the stop's note read off the stream's line, and a pre-exit sample of the holder and app-server taken while the sandbox still existed — while the parent observes only after the holder's record watch, as insurance. `test/integration/live/mixed-startup.test.mjs` checks refusal of an unknown reviewer model before the Cursor worker is raised and interrupts warden startup with valid and malformed seats. `test/live-mixed-stand.test.mjs` cuts a started run off after both participants are up — each stop's note read off that participant's own line, both gone in the child's pre-exit sample, the parent's insurance view polled for up to 6 s, past the holder's record watch — and gives another run a worker whose `agent persist stop` sleeps a minute past every budget: the run must still end inside the awaited-cleanup bound, with both stops and the warden attempted. `test/codex-models.test.mjs` reads the catalog from the owner home the lift authenticates from, on distinct owner and ambient homes with distinct catalogs. `test/live-abort.test.mjs` sends real signals to a fixture that raises a sandbox before its cleanup, covers the awaited cleanup with and without the sandbox signal cleanup, runs every script with `--help` and an unknown flag, and pins by source the fixes no stand reaches. It also releases a queued postcard while native stop is held: normal control dispatches the mailbox/body/answer flow and edits the worker note; abort must dispatch no MCP call and leave that note absent. `test/live-verdicts.test.mjs` covers the sweep, the `tmux` and review verdicts and the config hash on fixtures, and `test/scenario-identity.test.mjs` covers task identity for two runs in one UTC minute. `test/live-e2e-abort.test.mjs` drives E2E against a stub through interruption. The Cursor cleanup stand runs the entrypoint against fake native tools. The hygiene stand completes both mixed review rounds with fake providers. Live runs exercise the installed binaries.

## Inline comments, and moving one into the documentation

Keep inline comments to two lines. Move longer explanations into the
relevant guide, reference or ADR and link to it from the code. Preserve
unique measurements and constraints. Remove change history and explanations
that only repeat the code.

### The sweep

A comment run starts with consecutive lines beginning with `//` or `/*`.
Inside an open block, every line counts, even without a leading `*`.
Outside a block, code or a blank line ends the run. A trailing comment
after code does not start one.

[The scanner](../../test/comment-scan.mjs) tracks open blocks, strings,
regular expressions and nested template expressions across lines.
It handles comments that continue after a closing `*/` on the same line.

[The length gate](../../test/comment-length.test.mjs) compares long runs
by file, text and number of copies. It rejects new runs, changed text,
extra copies and stale entries in the pending list. It checks each tree
has tracked code, compares the number of files examined with the tracked
inventory and checks the total long runs. Fixtures exercise each refusal
through the scanner and independently count the expected findings.

**What it does not catch.** It judges tracked JavaScript and TypeScript in `lib/`, `src/`, `bin/` and `scripts/`. Ignored build output and dependencies are outside the walk; comments elsewhere, including `test/`, still rest on the author. It says nothing about whether a comment is true, useful or in the right place. The pending list may only lose entries. Two literal ceilings cap the listed files and runs; lower them as debt is paid. A swap at the same count still needs review of the list itself. The lexer reads a `/` after `)`, `]`, `}`, `++`, `--`, an identifier, a number or a literal as division. A regex in a position like `if (x) /re/.test(s)` can therefore be misread when its body contains a quote or a comment marker. Prefix `!` before a regex, as in `lib/exec.js`, is covered.

**What the link gate catches.** A markdown link inside a comment whose file does not resolve, or whose `#anchor` names no heading. A pointer that a section binds to a symbol, where the comment stands above no declaration and sits inside no symbol, or above a different one — `if (…)`, a bare call and a property are not declarations. A `Source:` line the gate cannot read is a refusal and not a silent skip. Every pointer lands in exactly one counted class and the classes are held against a baseline, so the gate reports a change in coverage. Per-file pointer targets are a multiset: removing one of two identical targets in one file is a loss.

[The link tests](../../test/comment-links.test.mjs) exercise binding and
refusal cases through `pointersIn`. Review the prose separately, especially
for classes where the gate cannot verify the symbol.

| Class | Baseline count | Scope |
|---|---:|---|
| `fileLevel` | 47 | A prose heading binds only the file, even if `Source:` names a symbol. |
| `crossFile` | 6 | The section describes a different source file. Check the target manually. |

Use `§` in the link text to cite a section without claiming that it documents
the adjacent symbol. A binding link must name the correct symbol. The gate
reports added targets separately and checks the total for each class against
[the baseline](../../test/fixtures/comment-links-baseline.json).

**Check the Codex operations used by the holder.** Run `npm run codex-schema`.
The gate always validates the offline examples in [test/codex-protocol.mjs](../../test/codex-protocol.mjs)
with the holder requests, approval replies, responses and notifications. Only a
missing binary skips the installed comparison, explicitly as `notRun`.

See the [consumed schema contract](../reference/04-protocol.md#consumed-codex-schema-contract)
for workspace-root and response validation limits.

The gate calls `codex --version` for telemetry and
`codex app-server generate-json-schema --out <temporary>` for local schemas.
Each command has a 20-second timeout and a 2 MiB output budget. The gate removes
the temporary directory after success or failure. Both commands run in a fresh directory
with isolated `HOME` and `CODEX_HOME` and inherit only `PATH`. Raw output stays private.
The checker reads only the consumed files and reachable local definitions.
It starts no model session.
Generator failure, malformed output, incompatible consumed fields or unknown
server-request methods fail the check. Descriptions, field order and unrelated
additions can change without updating a version constant or committing schemas.

When the holder uses a new operation, add an independent wire example and a failing
case for an incompatible change. Exercise both sources with the same validator.
Check actual mock output separately. The gate covers a finite set of operations.
`currentTime/read` remains an extension. Review every change to approval operations
and kinds. The holder omits `requiredHumanApproval` and declines `humanCommand`
before dispatch. Probe both refusal and non-advertisement with a contained worker request.

Native evidence is version-scoped. The [0.164.0 capture record](../../test/fixtures/codex-app-server/0.164.0/README.md)
also records live worker, reviewer and approver hook events, a named hidden-model turn,
an MCP child environment probe and the full rate-limit notification payload. Keep the
binary version with each fixture.

**Moving a block changes the base of every relative link in it, and that is the likeliest way to lose content in this work.** A comment in `lib/model-routing/cache.js` writes `](catalog.js)` and `](../store.js)`; the same text in `docs/guides/` must say `](../../lib/model-routing/catalog.js)` and `](../../lib/store.js)`. Resolve each link against the source file's directory and re-relativize against the destination's — pattern matching on the prefix misses the bare forms.

Replace references such as "below" and "above" with the actual symbol or
section name. Link checks cannot catch a misplaced relative instruction.

Compare each removed comment line against the additions in its destination.
Account for intentional deletions separately. A passing build and valid links
cannot detect a lost constraint.

## Participant live scenarios

Run these from a source checkout with built dependencies:

```sh
node scripts/live-e2e.mjs
node scripts/live-cursor.mjs --model <cursor-model>
node scripts/live-codex.mjs --model <codex-model>
node scripts/live-mixed.mjs --cursor-model <cursor-model> --codex-model <codex-model>
```

These scripts belong to the package and import only its own scenario and helpers.
A consumer may wrap them to measure its layout; it keeps its wrapper until this source
revision is accepted and delivered. They launch native sessions and spend account limits.
The owner runs account probes; Node fixture results do not establish native acceptance.
Cursor reads its registry through `cursorStateHome`, using the explicit
`PROMPTOBUS_CURSOR_HOME` route.

Every participant live run uses `newTaskIdentity` with a random run slug. The visible
work title includes that identity, including in the worker launch and subsequent reviewer
name. Runs within the same clock second cannot be confused by their title or task journal.

The E2E script handles SIGINT, SIGTERM and SIGHUP by awaiting the same cleanup as normal
completion. It records direct child PID, process group and start identity, plus exact
full native session identities from its private task binding and matching worktree cwd.
Stop failures, unreadable registries or process discovery, changed bindings and surviving
processes preserve the sandbox and socket directory. A recorded process disappearing
including after this run delivers a stop or signal makes ancestry incomplete and
also holds the stand: a detached descendant may already have escaped into a new
process group. Stop success does not prove absence of unobserved descendants.
Elapsed time never makes an uncertain lifecycle eligible for removal.
PID/group snapshots prove only the recorded identities, not the absence of arbitrary
unobserved descendants. Shared native daemons are never
killed; a recorded native PID that stays alive conservatively holds the stand. The
cleanup report includes `safe`, `livePids`, failures and whether the sandbox was removed.

SIGKILL cannot run cleanup. The next run uses a fresh identity and its sweep holds an
old stand without confirmed death, even after its parent dies. The private
lifecycle record describes the observed processes and sessions; deletion requires recorded
confirmation and a fresh process check. It has no automatic fallback to killing processes
whose command line merely mentions a run path. Unverified stands require diagnosis; a held stand leaves the run unsuccessful.
[Node abort fixtures](../../test/live-run.test.mjs) cover signal cleanup, unrelated
processes, interrupted runs and the next-run sweep without a native account.

## Public surface

Do not add internal product names, private package scopes, or links into another repository's `docs/`. Examples in tests and docs use a fictional workspace. `npm run audit` runs `scripts/audit-public.mjs`, which scans tracked files and the packed tarball for forbidden strings and checks tracked links for repository leaks.

The tarball includes compiled output that Git does not track. The audit keeps its banned strings in fragments so it can scan itself without an exemption. Its link check reads prose rather than Markdown code spans, code fences, or non-comment source lines. [The refusal test](../../test/audit-public.test.mjs) invokes the real CLI with a tiny tracked tree and tarball, requires exit 1 and the named leaks from both surfaces, and also checks a clean run. It substitutes the build and pack commands, not Git discovery, tar extraction or the audit verdict.

**The development tracker stays in this checkout.** The README, the two process skills and the package manifest reach every consumer, and none of them is a place for backslop: its commands, `backslop.json`, its task ids and this guide stay in the source checkout. `npm run audit` builds the real tarball and refuses the word `backslop` and a task id (`PB-` followed by a number, or `PB-N`) in every packed entry. In a packed skill it also refuses any reference to `docs/guides/contributing.md`, `docs/backlog/`, `docs/archive/` or `docs/ROLES.md`. In every other packed entry, including a comment in `lib/`, `src/` or `bin/`, the compiled `dist/` and the README, it refuses those paths unless they follow the release prefix `https://github.com/Velklish/promptobus/blob/v<version>/`. A relative `../docs/guides/contributing.md` from a shipped comment resolves to nothing in the tarball. The rules are in the `Tracker boundary` part of [scripts/audit-public.mjs](../../scripts/audit-public.mjs). They do not read tracked files, because this guide, the cards and `AGENTS.md` are where the tracker belongs. Comments in `lib/`, `src/` and `bin/` and the schema descriptions ship too, so a task id cannot stay in them ([Comments](../../AGENTS.md#comments) already forbids provenance in comments). The README may point a contributor to this guide through that release link. An installed skill may not: the agent that reads it works in the consumer's repository. A packed `package.json` that does not parse is a finding of its own, not a crash of the audit.

**One tracker field ships, and the check names it.** `devDependencies.backslop` stays in the package manifest. `npm ci` installs the tracker from it, `npm run pins` reads it, and consumers install a GitHub release tag, for which npm packs the committed `package.json` unchanged. A git dependency runs only `prepare` and never `prepack` or `postpack` (npm 11.6.2, `pacote/lib/dir.js`). A pack-time rewrite would therefore clean `npm pack` output, which nobody installs, and leave the installed manifest unchanged. `MANIFEST_REMAINDER` in the audit exempts that one field path. The same name under `dependencies`, a script that calls the tracker, and any other field that names it are findings. Removing the field needs a release that is not the source tree, either a tagged side commit with its own manifest or a packed tarball as the release asset. That is a change to the release procedure, not to this check.

**Organization identifiers.** The `ORGANIZATION` list in [scripts/audit-public.mjs](../../scripts/audit-public.mjs) holds the brand — as a word, a camelCase prefix or a snake_case prefix — the organization's team namespace, its service name, its forge group, its tracker ids and its tracker and wiki products. The audit reads it in every tracked text file and every packed entry: tests, scripts, docs, the changelog and tracker records alike, and no directory is exempt. A fixture that needs a repository uses the fictional `demo_team/orders-api`. A detector test that must hold one of these strings builds it from fragments, and no fragment is the brand word alone, because the audit reads that test too. The provenance of an organization integration — its names, reproductions and measurements — stays with the consumer that owns it; evidence here is a neutral scenario.

**Public provenance.** When transferring a finding from a consumer's tracker, describe whose tracker it was, the date and where the consumer archived the copy. Remove internal CLI names and task identifiers. [The publicity audit](../../scripts/audit-public.mjs) rejects them under `organization brand` and `origin tracker ids`. Run `npm run audit` to check this boundary. `backslop lint` does not check it.

## Documentation links

`test/docs-links.test.mjs` checks every tracked Markdown file. It runs inside `npm test`, so it is not a separate gate. It reads inline links, reference-style links and HTML `href`s, and it ignores that shape inside a fence, an inline code span or an HTML comment. A fence closes only on a line of the same character at least as long as the opening line. A heading anchor is GitHub's slug: punctuation is removed, letters are kept, each space becomes a hyphen, and a repeated heading takes `-1`, then `-2`. The check prints how many files and how many links it read. An empty inventory fails. This section's own [heading][docs-link-section] is one of those anchors.

Each local link is resolved in the source checkout. The same link is also resolved in two delivery layouts: the files `npm pack` ships, launched through the shared process runner so a hung npm stops at 60 seconds, `package.json` included and a file a nested ignore drops left out, and the skill files `promptobus install` copies into `.claude/skills`, `.cursor/skills` and `.codex/skills`. A link that resolves in the checkout and not in a delivery layout is a delivery miss. A repeated reference definition keeps the first destination. A heading inside an HTML comment is not an anchor, and it does not take a duplicate suffix. A badge's image and its outer destination are both links.

Links from a consumer document into `docs/backlog/` or `docs/archive/`, and links from one onto a file that exists but is not tracked, are task dependencies. Consumer documents are `README.md`, `skills/`, `docs/` other than the backlog and the archive, and the `[Unreleased]` section of `CHANGELOG.md`. The backlog, the archive and released changelog sections are not consumer documents. The link gate requires zero task dependencies and zero missing delivery links.

`npm run docs-links:external` requests each `http` and `https` URL outside CI. A response of 401, 403 or 429, a 5xx response, and a transport failure are `unverified`. They are not dead links and they are not a pass. A 404 or 410 is dead. The command exits 0 only when every URL is confirmed.

[docs-link-section]: #documentation-links
