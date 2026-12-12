# Contributing

Use Node.js 26 or newer. Run `node --version` before dependency installation, configuration upgrades, or state migrations. CI runs the full checks on Node 26 on Ubuntu. Run macOS validation locally. Remote macOS CI is not a release requirement.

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

- `npm run lint:code` runs Oxlint on JavaScript and TypeScript, then runs the Promise rules with type information on TypeScript. Use `void` only when the asynchronous operation handles its own failure. Use `_` for an intentionally unused callback argument.
- `npm run lint:unused` runs Knip on a temporary copy of the working sources. The copy includes new files and uses source equivalents for imports from `dist` and the BB test build. Package exports and manifest or host-launched commands are entry points. An export used in its own module counts as used. The import-scanner trap fixtures contain deliberate broken imports and are excluded from these checks. Other test sources count as usage.
- `npm run format` writes JavaScript and TypeScript in the repository format. `npm run format:check` verifies the format without writing. Import order and embedded fixture strings follow the authored source.

`npm run lint` runs the three checks in order. CI and release verification require all three. A local lint suppression must explain why the code needs the specific behavior. Oxlint rejects stale suppressions.

To update backslop, raise the GitHub tag in `devDependencies.backslop`, run `npm install` to update the lockfile and installed binary, then run `npx --no-install backslop upgrade` and `npm run pins`. Use `upgrade --to X.Y.Z` when the chosen tag is older than the latest release. The local CLI must report the target version before `upgrade` writes files; running it before `npm install` still invokes the old binary and refuses the update.

```bash
npx --no-install backslop status
npx --no-install backslop lint
```

The package dependency, lockfile and CI must resolve the same backslop release. `npm run pins` checks those pins and refuses a live command that calls the old `npx github:…/backslop` form instead of the installed binary. It exempts historical references in `CHANGELOG.md`, `docs/adr/**`, task cards, archive task records and journal rows. The tool-owned `docs/archive/README.md` and `docs/archive/LOG.md` header are current instructions and use the local command. The gate reads other tracked files, including those `upgrade` never opens, and runs by hand and in CI before `backslop init`. The order gives a legible failure: CI commits nothing, so an `AGENTS.md` rewritten by `init` at a stale pin disappears with the runner. No CI run has been made to confirm that ordering.

The previous GitHub-form setup had the same blind spot across files. Since v0.8.0, `backslop upgrade` rewrote live Markdown, `package.json` and CI files but not tests. Measured at v0.9.0 → v0.10.0, it changed `backslop.json`, `package.json`, `.github/workflows/ci.yml`, `docs/**` and root `*.md`, and left `test/gate-record.test.mjs` on the old tag. That test pin was raised by hand in the same pass. The historical measurement explains why the separate pin gate remains.

**The gate says what it looked at, and the source pin cannot satisfy its own floor.** Green prints the counts because a pin gate that matched nothing would pass in silence. The old gate printed `43 live pin(s) in 10 file(s), 148 historical pin(s) in 134 record(s) left alone, 41 of them outside backslop.json` at the time of that measurement. It discounted `backslop.json` from the floor: an earlier version counted the config's own `cli` and, when pointed at a ref no other file carried, reported `1 live pin(s) in 1 file(s)` and exited 0. The expected ref now comes from `package.json` and the lockfile; their agreement alone cannot show that the scan reached another live command or pin.

**The gate reads any ref, not only a version.** `#main`, a truncated `#v0.6` and a commit sha are divergences exactly as a wrong version is; an earlier gate that matched only semver passed all three. That mattered because the package test beside it (`test/promptobus-package.test.mjs`) compared the package and CI refs with each other: moving both to `#main` passed that comparison. Measured after widening the old gate, `#main` in `package.json` produced `✖ package.json:27: names github:…/backslop#main, expected #v0.6.0 from backslop.json “cli”`, exit 1. The old gate and package test were complementary. The current pin gate also refuses the obsolete GitHub-form invocation in live instructions.

**A tracked file the gate cannot open is a finding, not a skip.** It cannot vouch for a file it did not read, and a silent skip is the exact shape of the divergence it exists to catch. The summary line therefore counts what was read rather than what `git ls-files` listed: `777 of 777 tracked file(s) read` on a clean tree, `776 of 777` with one file unreadable, and the unreadable path is named above the verdict.

**Write a literal GitHub spec in backticks when documenting a historical run.** The old gate read the ref through whitespace, a quote, a backtick, `)`, `]`, `,` or `;`; a period and a colon were not terminators. A sentence ending `… npx github:…/backslop#v0.6.0.` outside backticks was read as `v0.6.0.` and failed (measured: `✖ docs/ROADMAP.md:18: names github:…/backslop#v0.6.0., expected #v0.6.0`). The closing backtick kept the version boundary unambiguous. A generic `#<version>` or `#<sha>` was not exempted either: the one such definition left the tree when it was folded into the archive journal. The examples here abbreviate the owner segment so they cannot be mistaken for a current project command.

**An example of a wrong ref cannot be written as a live one.** The historical pin gate did not distinguish examples from facts. At the recorded merge it passed 47 then-current live refs and rejected three written-out examples of wrong refs (`#main`, `v0.6.0.`), so the examples above abbreviate the owner segment. The same technique in `scripts/audit-public.mjs` names a forbidden shape without assembling the string.

**Green says what it looked at.** The summary prints `N of M tracked file(s) read`, the count of local calls outside the config and dependency files, and the number of exempt historical GitHub refs left alone. A scan that found no local call must not pass silently. A tracked file it cannot open is a finding, not a skip. The gate reads the expected release from the package dependency rather than carrying a second literal pin, and it preserves the historical records' original commands.

The probe saves and restores the original bytes. Regex replacement decodes the input as UTF-8 and refuses invalid UTF-8. Use `--stdin-patch` for a byte-preserving patch.

**`npm run probe` keeps four outcomes apart, and three of them are ones a person cannot be trusted to notice by hand.** Red with the mutation and green without it is the only pass. A mutation that changed nothing is a refusal — the probe proved nothing, and that is not green. A check that stays GREEN with the mutation in place is reported as not seeing the file, which is the shape this repository kept finding by eye. A dirty tree is refused before anything is touched, and what is dirty is named. When the mutated run is red but no line of its output names a failing check, the tool warns before the verdict: no failing check was named, and a run that stops before the suite — a build step, a module that fails to load — reads as red. A mutated run that was cut off before its verdicts is refused with exit 2 and is not counted as the red: one killed by a signal, one that exits above 128 — how a shell reports a signal, and how this suite's files and runner exit on one — and one whose output carries, at the start of a line, the suite's abort line (`✖ abort: process exited …`) or the runner's line for a file it took down by a signal or at its timeout or could not start. An indented or mid-line copy is a quote — a report that prints another probe's output — and does not count. Such a run stopped; it did not redden a verdict. The restore uses a byte snapshot taken before the mutation, not Git, and puts back every byte of the file. `--mutate` decodes the file as UTF-8 to apply its regexp, and a decode replaces invalid bytes, so a file that is not valid UTF-8 is refused before anything is written; `--stdin-patch` goes through `git apply` and probes it. The wrapper attempts restoration in a `finally`, including after a refusal or a failed spawn with the mutation in place. A SIGINT or SIGTERM sent to the probe while the mutation is in place is held, not obeyed — dying there would skip the `finally` — and the run is then refused as cut off once the file is back; the run uses an asynchronous spawn, so the probe records the signal while the child is running and waits for it to end before restoring the file. A terminal's Ctrl-C reaches the run as well. The snapshot holds the content of one file, so `--stdin-patch` asks git how it would apply the patch — `git apply --check --numstat --summary` — and refuses it before applying unless all it does is change the content of the probed file: a patch that touches another file, or deletes, creates, renames, copies or changes the mode of any file, the probed one included, leaves a change the restore cannot undo. Reading only the `---` and `+++` lines misses most of these: a delete names the probed file beside `/dev/null`, a pure rename or copy has neither line, and a mode change sits on headers of its own. `--run` is why it is not a test-only tool: the loss that forced the script into existence happened while probing a GATE, where a refusal inside a test-shaped probe would never have been called. `--run` is shell text, the command a person writes; without it Node runs the file directly, adding the suite reporter for `*.test.mjs`, with its name passed as an argument, never through a shell, where a `$(…)` or a backtick in a file name would run. And `--mutate` takes a JavaScript regexp rather than a `sed` expression, applied in node — `sed -i` differs between BSD and GNU and the suite's own PATH has no `sed` at all, so the first version died `spawnSync sed ENOENT` on three of four cases the moment a check ran it. The separator is arbitrary (`s|…|…|`). A replacement containing the `\n` escape is refused by name and the message names `--stdin-patch`, because `String.replace` writes that escape as a backslash and an `n`, while a replacement that already holds a real newline passes; `$&`, `$1`, `` $` `` and `$'` are warned about and not refused — a person may mean them. The regexp error names only the pattern half, never the separator: `s/x(/a/b/` parses the pattern as `x(/a` and the error blames `( ) | { }`.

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

<a id="init-rewrite-at-another-pin"></a>Why it matters is an inference, not a measurement. Measured: `init` at a given pin rewrites the `AGENTS.md` backslop block and the adapter output to that version — at v0.6.0 it changed fourteen lines of `AGENTS.md`. Inferred from that: the workflow runs `init` at the pin it names before `npx --no-install backslop lint`, so one left on the old pin would be expected to regenerate the old block on every push and undo the raise. No CI run has been made to confirm it.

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
two writers actually contend.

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

A changed test selects its whole group; an integration test also selects lifecycle.
`lib/stop.ts`, `lib/codex-retire.ts` and `lib/lead.ts` (and their emitted JavaScript)
select lifecycle: Stop and retirement affect lead recovery, while lead recovery and
the adapter boundary are checked alongside neighbouring scenarios and documentation.
Run `npm run test:local -- --base <commit> --lifecycle` to request this set directly
before full acceptance, regardless of changed paths. The automatic selection still
falls back to the full suite for unknown or shared changes. The other production paths
eligible for a reduced run are `lib/fuzzy.ts`, `lib/model-routing/render.ts` and
`lib/model-routing/calibrate.ts`; each selects `integration`, `lifecycle` and
`model-routing`. Their emitted JavaScript paths select the same groups.
CLI entry points and fixture helpers import these transitively,
so selecting only the nearest unit test would omit consumers. The isolated store
and reviewer-file tests do not load those modules. This is an explicit conservative
map, not an automatically inferred dependency graph.

A change to `test/codex-stop-receipt.mjs` selects both `integration` and `lifecycle` to cover `native-lifecycle-closure`, `native-teamlead-stop` and `shared-service-stop-retirement`.
The six `LIFECYCLE_CONSUMERS` also run with `lifecycle` because they call `lead`, `planLead` or `stop` directly. Editing one of these files still selects its whole `integration` group.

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

For worktree tests, copy only a pristine standalone repository. Ask Git to register each linked checkout in its own repository. A copied linked checkout can point at the previous repository's administrative directory. Keep both writers in separate processes for the shared exclude lock test. Check the winning patterns with Git as well as the bytes and permissions of the exclude file.

The keyed-publication fixture uses a local repository and fake publishers. Its publisher result file is a fixture artifact. The test drains the lease CLI's stderr and checks its exit outcome, publisher entry and exit stamps, and result-file presence before parsing the file. A zero-wait refusal and a missing executable exercise separate pre-entry failures without waiting for a file. These controls do not identify the cause of the historical missing result.

The history fixture checks canonical UTC timestamps with valid 2026 and 2027 examples and rejects invalid dates and fields. The reviewer stdio and BB permission-proof cleanup tests pass decoded filesystem paths to Node so the fixtures run in checkouts with spaces or Unicode.

The [controlled fixture schedules](../../test/fixture-order/README.md) exercise one ordering at a time. Ordinary runs use explicit release or observed completion; only the controls force the original timing window. Keep the event receipts alongside the individual assertions: a failing process exit alone does not identify a scheduling dependency.

The release publication tests copy a verified candidate into a private directory per case. Each copy owns its source repository, bare remote, receipts and command stubs. The publication smoke still drives the npm entry point and installs the real tag from the local Git remote. The negative cases call the release script directly and inspect the same Git refs and refusal evidence.

The review inventory fixture checks both the number of returned paths and a byte floor above Node's default process output buffer. POSIX uses longer basenames to reach that floor with fewer files; Windows keeps short paths.

The full orchestration fixture consumes the first result through MCP before checking its durable receipt. It also checks the committed worker edit and waits for a real stall heartbeat. The abort fixture holds a postcard connection through native stop and checks for zero MCP dispatch.

The native Teamlead Stop suite reuses one real workspace service. Each case creates a distinct parent and uses a distinct teamlead slug; relifts within a case reuse that case's slug. The service still goes through the owned fixture's shutdown check at exit.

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

The suite runs on a machine that is not its own: a person's binaries and sessions are there, and a second `npm test` — a worker run by tracks puts one per worktree — may be going at the same moment. The rules below keep a run from reading or touching anything but itself. Each is enforced by a check, because each was broken in silence first.

**Every sandbox and socket prefix is on the sweep list.** A run that is cut off — Ctrl-C, a file taken down at the file timeout, a crash — never reaches its own cleanup, and the leftovers are removed by the sweep at the start of the next run ([test/tmpdir-sweep.mjs](../../test/tmpdir-sweep.mjs)). Suite sandboxes use the hand-built `SUITE_PREFIXES` list in `$TMPDIR`; a two-way sentinel in `tmpdir-sweep.test.mjs` greps `test/` for every `makeSandbox('…')` and every `mkdtemp` of a temp directory, requires every literal to be covered, and rejects every list entry that covers no literal. The grep takes both spellings of the directory — `os.tmpdir()` and an imported `tmpdir()`, `path.join` and a bare `join` — because while it demanded the qualified one, a file that imported `tmpdir` was invisible to it and its prefix leaked past the sweep with the check green. The same walk also refuses a `mkdtemp` whose first argument is a BARE prefix, by name and file: that is not a temp path at all — Node resolves it against `process.cwd()`, so the directory is made in the checked-out tree, and a bus participant, whose shell cannot write its own worktree, gets `EPERM` and no verdicts from that file. A literal beginning with `/` is an absolute path and passes. The check exists because the fixtures of `tmpdir-sweep.test.mjs` itself did this while the file asserted the opposite of production code four lines above; being absent today is not being impossible. **That sentinel is built in three parts on purpose, and each part is a place it went blind.** The pattern is lifted out of the walk into a named constant, because the walk's own floor comes from the two neighbouring greps: a drift in this one alone would leave the verdict green having examined nothing. The rule that decides a literal IS a defect is lifted out beside it for the same reason — left inline in the loop, no sample can arrive at it, and inverting the predicate emptied the list with the check still green (measured on the shape before that change). And the samples that exercise both are assembled from fragments rather than written out, because this file is itself inside the walk and a sample written whole would be caught by the very sentinel it exists to prove — the technique [scripts/audit-public.mjs](../../scripts/audit-public.mjs) uses on itself. Its verdict carries no floor of its own by design: zero calls examined is the lawful answer today, and the floor is the sample check. The runner sweeps directories matching `SOCK_PREFIXES` under the harness temporary directory and `/tmp` after the same one-hour cutoff. It writes an owner marker with the run pid as a second line of defence, then probes each aged socket; a live listener or any unknown probe result holds the directory instead of deleting it. Adding a sandbox or socket with a new prefix means adding the prefix; the sentinels say so on the next run.

**Every suite file diverts home at module load.** The runner gives each file of a run its own home, so a run started with `npm test` never touches the operator's. A file run BY HAND has no runner, and that is the case the diversion is for: it applies the shared hygiene list — home, the warden switch, the closed list of inherited names, the `PATH` seal — from [test/home.mjs](../../test/home.mjs), and every suite file imports it before any module that is not a Node built-in, because one that resolved a home path at load would see the real one. The same boundary removes all four known harness identities before a fixture installs the one it is testing; otherwise a suite run from a participant of another harness presents two identities and turns a foreign-session check into an owner action. A built-in captures nothing, so `node:fs` above the line is not the hazard. `home.mjs` borrows nothing itself — the sandbox is written out in it rather than taken from `sandbox.mjs`, which statically imports three package modules — and the sentinel checks that too. The sentinel in `tmpdir-sweep.test.mjs` verifies the import order in every discovered suite file.

**A machine-wide read is scoped by something the run owns.** A second `npm test` on the same machine is the normal state — a worker run by tracks starts one per worktree — and per-file sandboxes do not separate two runs in the process table, on a tmux server, or in `/tmp`. Every such read must be qualified by a path, a pid or a mark that belongs to this run alone; a program name is not one. The register of the reads the suite makes today, and what each is scoped by, is in the header of [test/run.mjs](../../test/run.mjs), beside the serial group.

**A check must not depend on how fast the machine is, and the commonest way it comes to depend on that is a single read of a file another process writes.** `promptobus-driver-codex` reddened twice at `load ≈ 40` with different counters — `126/140` and `136/139` — and was green twice at `load ≈ 10` and on the base, `186/186` each. The cause was not a timeout budget: seven places read a stand thread file once, `try { JSON.parse(readFileSync(…)) } catch { null }`, while the stand's holder writes it from another process. Under load the reader wins the race, the value is `null`, and the check reports the product wrong; the counters differ between failures because a different read is won each time, which is the signature to recognise. **Two failures with different counters are one defect, not two.** So: a read of anything another process produces goes through `waitFor` with a bounded timeout, the way the rest of the file already did in one place. A probe that parses such a file must not let a half-written file throw out of the wait: `readCompleteJson` in `test/harness.mjs` reads a missing or unfinished file as `null` so the wait retries, while a bare `JSON.parse` in the probe aborts the whole suite file. And when a wait does run out, the failure has to say so — the detail carries `TIMEOUT after <ms> waiting for <file> — the stand had not written the thread; this says nothing about the product`. A red that blames the product for a slow machine is what sends a run off to re-run instead of to read, and re-running until green is how a real regression gets filed as "probably the load". **The same rule applies to a precondition another live process can hold, and there the answer is to wait for it and say so on its own line.** Step 5 of `promptobus-cursor-wake.test.mjs` delivers into a turn in progress; the wake one step above holds the inject lock through its own pauses, and under load it was still holding it when the delivery ran — the refusal then said "already writing into this session" about a neighbour's clock rather than about queueing. So the file waits until no live process holds the lock (the rule `takeLock` itself uses), asserts that on a line of its own, and takes the lock path from production (`lockFile`) instead of spelling it, since a suffix that drifted would make every poll read nothing and the precondition pass on the first one. What such a wait cannot do is close the window: the warden is alive beside the test and may take the lock again between the last poll and the call, so the title claims only what a poll proves — the previous writer let it go before this delivery, not that there is no race. The measured limit of that rule, stated so it is not mistaken for a full answer: the marker reaches the checks whose detail was written to carry it — four of the eighteen that fail when no thread file appears at all. The other fourteen fail downstream of the same absence without naming it. And the reddening itself was not reproduced: shortening the wait to zero leaves the file green, because `waitFor` reads once before it checks the deadline and on an idle machine the file is already there. Load was not manufactured — a heavy run on a machine shared with other workers is what this run forbids — so the mechanism rests on reading the code and on an end-to-end probe of the timeout path, not on reproduction.

**A stand that kills its participants waits for them to die by the clock, not by a count of polls.** `stopAll` in [test/harness.mjs](../../test/harness.mjs) sends SIGTERM to every participant and then waits for all of them to exit, up to `timeoutMs` in total, ten seconds by default, polling every 25 ms; it reports the ones still alive when the time is spent. It used to wait twenty polls of 25 ms for each participant. Measured 2026-11-05, official Node 26.13.0, eight cores, with 56 CPU burners at load average above 200, `claude-relift.test.mjs` reported one or two participants as left in six runs of six. A participant closes its MCP client before it exits (`farewell` in [test/participant.mjs](../../test/participant.mjs)), which is the likely cost on a loaded machine; the measurement shows only that the participants were still alive. A participant that never exits costs the whole bound. [test/harness-stop-all.test.mjs](../../test/harness-stop-all.test.mjs) checks a participant that exits 1.5 s after SIGTERM and two that ignore it, including their reported IDs and registry cleanup. A controlled clock verifies the remaining wait for the second participant when the first consumes part or all of the shared allowance.

**A window fixed in milliseconds is stretched by the load of the machine.** A stub command and a CLI call are each a Node process, so on a loaded machine the steps before an awaited event take many times their idle time while a fixed deadline or ceiling does not grow. `loadScale()` in [test/sandbox.mjs](../../test/sandbox.mjs) starts a child that burns 40 ms of CPU time and reports how long that took on the clock; the slowest of two such runs over 40 ms is the factor, between 1 and 10, kept for ten seconds. On an idle machine it is about 1, so a window keeps about its written value; a start that fails, or an answer that is not a number, counts as the cap. A bare Node start was tried as the probe first and was not enough: it read about 1.1 on a machine where a launch then took more than 5.7 s against about 1 s idle, because a short start is scheduled ahead of a long chain of CPU-bound work. `cursor-stop-bounded.test.mjs` multiplies every deadline, hold and wait of a case by the factor, and `shared-service-native-store.test.mjs` multiplies the 5 s ceiling of its waits, and the lock wait of its fixture, by it up to four times; a launch that misses its hook receipt returns `code: null` with the missing receipt named, so the checks that need it go red instead of the file aborting; the wait for the service's discovery record still throws, and a later step that needs a live first launch can still stop the file. Measured 2026-11-05 and 2026-11-06, official Node 26.13.0, eight cores, with 56 CPU burners (perl busy loops): before the change `cursor-stop-bounded.test.mjs` was red in 4 runs of 10 at load average 50–166 and `shared-service-native-store.test.mjs` in 7 runs of 10 at 50–204; after it, 0 runs of 4 and 0 runs of 6 at 68–138 and 164–255. Those are small samples. A stretched case runs longer under load: `cursor-stop-bounded.test.mjs` took 57–68 s there, at a factor of 6.6–8.6, against 12–13 s on the base under comparable load; the factor of `shared-service-native-store.test.mjs` was not logged. If every wait of that file expires, it spends about 45 s on an idle machine and about 180 s at the cap of four, against the 240 s file watchdog (counted from the number of waits, not measured). A factor above the cap of ten is not covered. [test/sandbox-load-scale.test.mjs](../../test/sandbox-load-scale.test.mjs) pins the floor, the cap, the failure paths and that the factor follows the reported time.

**A fetch-then-send pause waits for the delivery mark, and a hold stays a sleep.** The end-to-end stands poll `health.json` until that address's `deliveredAt` is newer than it was when the mailbox was fetched, only on the pause that sits between that fetch and the send. The bound is that pause's timeout, and a miss names the file in the trace. A fixed sleep of one warden tick between the fetch and the send was late when the machine was loaded: the send landed first, `since` moved past `sent`, and the stall checks reported a finished turn. A turn the stand starts at launch — the first turn of the worker and of the reviewer — has no knock behind it, so no newer mark follows its fetch and it sends without that wait: measured 2026-11-05, the reviewer's first turn spent the full 10 s bound in four runs of four. A scripted pause that must hold the turn, `{ wait: ms }`, stays a sleep for the whole interval: ending it on the delivery stamp would idle the session before a delivery into a busy turn. The same bound is why a missing Codex binary is compared with the ready budget the file configured. A tighter wall clock goes red while the session record already carries the spawn error. A lifecycle file that reads the task journal or a thread file another process writes retries a torn or missing read. When the journal is still absent at the end of the wait, that verdict fails and names the wait, and the file goes on to the checks below it.

**The sweep sentinel catches its own authors, which is the argument for having it rather than a convention.** In one night `tmpdir-sweep` reddened on three separate passes: twice on the worker who was editing the suite at the time — once for a sandbox prefix absent from the list, once for a `node:test` file that had not diverted home — and once on another worker. A gate whose usual catch is the next person is worth less than one that catches the person writing it, because that is the person who believes they do not need it.

**The rule covers temporary tooling as well as suite code.** `pgrep -f "test/run.mjs"` matches a command-line substring, including the same runner in a neighboring checkout. A waiter can outlive the run it was meant to observe. Wait on a process this run started or a receipt it owns instead.

**PATH is sealed; an unstubbed binary name resolves to nothing.** Sandboxing `HOME` and `TMPDIR` seals nothing by itself — a child process escapes through `PATH`. The runner hands every suite file a `PATH` of one directory, holding a symlink per binary in `REACHABLE_BINARIES` ([test/hygiene.mjs](../../test/hygiene.mjs)): `ast-grep`, `env`, `git`, `gzip`, `mkfifo`, `node`, `npm`, `pgrep`, `ps`, `sh`, `sleep`, `tar`. Nothing else is reachable, and in particular no harness binary is — `claude`, `cursor`, `cursor-agent`, `agent`, `codex` and `tmux` are absent on purpose. A file that needs one stubs it (`stubCommand` + `withStubPath` in [test/sandbox.mjs](../../test/sandbox.mjs), which prepend to the sealed value rather than replacing it); a file that forgot gets ENOENT naming the command, which is the outcome the seal exists for. Adding a name to the list means saying in the comment beside it which check needs it.

One consequence to know rather than rediscover: refusal paths that used to reach a real binary now report "not found in `PATH`" under the suite. The Cursor driver's `tmux` resolve is the visible one — it refuses instead of talking to the machine's tmux, which is the intended reading of that branch.

**A fixture that starts a copy of the Node executable copies it with `copyNodeExecutable` from [test/sandbox.mjs](../../test/sandbox.mjs).** A Node build linked against a shared libnode, such as the Homebrew build on macOS (`@rpath/libnode.147.dylib`), loads the library from beside the executable, so a bare copy does not start and the file fails on a `dyld` error or on an unrelated timeout. On macOS, the helper asks `/bin/cp -c` to clone the executable into a new file. It falls back to an ordinary copy if the command fails. The helper lists the executable's `@rpath` libraries with `/usr/bin/otool` and puts a symlink beside the copy to each one it finds in the executable's own rpath directories. Both tools use absolute paths because the sealed `PATH` does not provide them. Outside macOS, the helper uses an ordinary copy with no library lookup. [test/sandbox-node-copy.test.mjs](../../test/sandbox-node-copy.test.mjs) starts the copy, checks that its file identity differs from the original and, on a build that links such a library, requires the symlink.

Owned process fixtures publish JSON readiness with a same-directory atomic rename. The incomplete-write barrier in [root-process.test.mjs](../../test/root-process.test.mjs) checks that readiness stays hidden until the complete packet is published.

CI runs `npm test` with the job-owned `runner.temp` as `TMPDIR`; local acceptance uses a canonical temporary root. This makes fixture setup explicit while tests retain their own link and alias cases. Product compatibility with arbitrary root aliases remains a separate boundary.

**The environment is closed the same way: a suite file inherits a list of names, not everything minus a list.** The runner builds each file's environment from `INHERITED_VARS` in [test/hygiene.mjs](../../test/hygiene.mjs) — locale, terminal, time zone, the OS user, the temp directory, the Windows system names and `PROMPTOBUS_DOCS_REV` — and `RUN_VARS`, the names the run issues itself: home, the sealed `PATH`, the Claude config directory, the warden switch and the run's three traces, the lease directory, the Cursor install list and the seal marker `PROMPTOBUS_TEST_PATH_SEAL`, which lets a nested apply keep the built seal instead of building a second. Every other ambient name is dropped, and [test/home.mjs](../../test/home.mjs) applies the same filter at module load, so a file run by hand is covered too. The session that starts `npm test` carries whatever its host and its harness put there, and a list of names to drop covers only the names someone has already found. Measured on this repository's suite, run from a bus worker session on 2026-10-04: the environment `npm test` inherited carried `PROMPTOBUS_CURSOR_USER_HOME` pointing at the operator's Cursor home, `findTranscript` in [lib/cursor-persist.ts](../../lib/cursor-persist.ts) reads under it, and the list of names to drop let it through to every suite file. A tool's location — `GIT_DIR`, `npm_config_userconfig` — and a credential get past such a list the same way. [test/runner.test.mjs](../../test/runner.test.mjs) starts a runner copy with names no list knows — a fictional service's lever and home, a product location override, two tools' locations — and requires that a suite file sees none of them, sees no name off the two lists, and still sees the inherited `TZ`; without that last check an emptied environment would pass as a closed one. macOS writes `__CF_USER_TEXT_ENCODING` into every process it starts, whatever the parent passed, so that name is on the list. A name is added with the reason its value cannot point at a person's state, written beside it. A consumer whose own suite calls its own hooks or services asserts there which of its variables those must not inherit: this suite drops such a variable because no list names it, not because it knows the variable.

The shared-service authority fixtures keep request refusal and lifecycle cleanup distinct. The native binding fixture holds only its owned service housekeeping callback while invalid launch metadata is checked against the full state snapshot, restores the metadata, and releases the callback. A separate owner-status case warms a fresh actor, keeps the metadata invalid and checks that the grant, session and replay subtree are removed without a bus mutation or a new outcome. The operation authority fixture warms a fresh actor for every negative publication and runs owner status before restoring its metadata, so retirement of one grant cannot prevent a later variant from reaching its dispatch fence. These checks are in `test/shared-service-native-binding.test.mjs` and `test/shared-service-operation-authority.test.mjs`.

**A suite file exits on its own, and a single-file run is protected too.** A standalone `node test/<file>.test.mjs` has no runner above it: no deadline, no child bookkeeping, and no parent to notice. When the session that started it dies, such a file is reparented to `init` and nothing will ever collect it — measured at the end of run 0911e, five orphans at `PPID 1`, all older than the sessions that could have started them, one of them holding a core for two days. The protection is a watchdog in [test/home.mjs](../../test/home.mjs), the helper every suite file already imports, so no file needed an edit: an unref'd timer at 240 s. Unref'd is the mechanism — a file that has FINISHED empties its event loop and exits, and the timer never fires, so a finished file pays nothing for it, while a file still alive at the deadline has by definition a live handle, which `getActiveResourcesInfo()` then names. The number sits below the runner's own 300 s on purpose, so that under `npm test` a file reports what holds it before the runner kills it blind; the runner's deadline is the backstop.

**It is a second ceiling on a file's whole work, and it is not free.** `unref` saves the file that finished and only that one: a file still honestly working at 240 s has a live loop like any other and is taken down too, because the timer cannot tell unfinished work from a leaked handle. The message therefore names both readings rather than accusing the file. The cost differs by form — under `npm test` the ceiling moves from 300 s to 240 s, four fifths, and a file in that band was already failing as "hung", so what changes is 60 s of headroom and a diagnosis in place of a blind kill; run BY HAND there was no ceiling at all and now there is one, which is the honest price of closing the hole. The margin is narrower than the fast case suggests: the slowest file measured alone is 44.5 s, but the header of [test/run.mjs](../../test/run.mjs) records `promptobus-package.test.mjs` at 186.5 s under the pool at load average 8 — 0.78 of this ceiling. A file that legitimately needs longer is split, moved to the serial group, or given a larger `WATCHDOG_MS`. **The limit, stated rather than discovered:** a file spinning inside synchronous work never returns to its event loop and runs no timer of its own, so the watchdog does not catch that shape at all — that is the 100 %-CPU orphan of the measurement, and the same reason `SIGTERM` did not touch it. Only the runner's `SIGKILL` reaches it, and only under a run. What the suite files leave in `$TMPDIR` on a hand run is a different question and is answered by the sweep above, not here.

**A file that finished its checks does not hold its lane.** A bounded wait on a child, `Promise.race([child.done, <timer>])`, settles when the child exits, but the losing timer still holds the event loop until it fires: the file has printed its last verdict and keeps a pool lane, or the serial slot, for the rest of the timer. Such a timer is `unref()`'d, as the stands do; a timer that is the only thing a wait depends on stays referenced, or the file exits mid-wait with code 13. The runner names the shape it cannot prevent: [test/verdict.mjs](../../test/verdict.mjs) prints `⏸ idle N s after the last verdict` when a file that finished naturally did so at least `IDLE_REPORT_MS` (5 s) after its last verdict, and the end summary lists those files without failing the run. Measured 2026-11-05 on eight cores, standalone: the Codex live stand idled 108.4 s of its 122.2 s on a 120 s race timer, and the mixed stand 9.5 s of 45.1 s; twenty-five other long files idled 0–3.1 s.

**A fixture built from the checkout copies what git lists, not the directory.** [test/promptobus-package.test.mjs](../../test/promptobus-package.test.mjs) packs a copy of the repository, and the copy is the output of `git ls-files --cached --others --exclude-standard`: tracked files with their working-tree content and new files git does not ignore. Ignored trees — `dist/`, generated `lib/` and `bin/` output, agent worktrees under `.promptobus-worktrees` and `.claude/worktrees` — stay out, and a verdict checks that the copy holds exactly the listed files. Measured 2026-11-05 in a clone whose `.claude/worktrees` held 5.8 GB: the copy of everything but three names took 74 s of the file's 95 s; the listed copy takes the whole file 6–7 s.

**The runner keeps a time ledger and hands the longest files out first.** Every run appends one JSON line per file — `kind: "file"`, the run id, `outcome` `pass` or `fail`, `ms` — and one `kind: "run"` line with the wall time, the file and failure counts, the pool width and whether `--files` made it partial, to `node_modules/.cache/promptobus-test-ledger.jsonl`, or to the path in `PROMPTOBUS_TEST_LEDGER`; an interrupted run writes nothing. A checkout without `node_modules`, such as a fixture repository that plants the runner, keeps no ledger. The pool takes files by descending median over the passing lines of the last eight runs, a file without history first and ties by name, because a long file handed out late stretches the tail of the pool: modelled on the 2026-11-05 baseline of 253 pool files, name order gave 252 s and longest first 236 s, the lower bound for six lanes. The end summary prints the run's wall time and names every file that took at least twice its median and 5 s more, given three passing samples; the section does not fail the run. `PROMPTOBUS_TEST_POOL` sets the pool width — a whole number from 1 to 99, anything else refuses before a file starts — so another width can be measured without editing the runner.

**A run leaves no process behind.** A file taken down at the deadline goes with its children: files are spawned `detached`, so each is its own process-group leader, and the take-down signals the negative pid. A plain `child.kill` reaches one process, and a suite file spawns them by the dozen — the real CLI, git, stub binaries, a nested runner — so whatever it had started was reparented to `init` and stayed; two pairs in the 0911e measurement have exactly that shape, a file and its child runner, both at `PPID 1`. Reproduced and then closed on a fixture in [test/runner.test.mjs](../../test/runner.test.mjs): a file that spawns a marked child and hangs, under a runner copy with a 2 s deadline, left the child alive before the change and leaves nothing after it. The child is found by a mark in its own command line, never by program name — the register rule above.

**Two boundaries of that take-down, named because this section's own rule is to name limits.** A child that started itself `detached` becomes its own process-group leader and is therefore NOT in the file's group: it survives. That is how the warden, the Codex holder and the suite's own long-lived stands start, and it is why the holder gate at the tail of the runner still has something to find. And once files are `detached` they no longer receive a terminal `SIGINT`/`SIGHUP` directly — the take-down now depends entirely on the runner living long enough to relay it, so a runner that is itself hard-killed leaves its files behind. What collects them then is the watchdog above, except in the one shape it admits it cannot catch.

Two further run-level gates at the tail of [test/run.mjs](../../test/run.mjs) watch what a run may LIFT, and they are mirror images. A warden may not be auto-lifted at all, so that gate judges the ACT: the lift point appends a line to the run's warden trace, and any line is a failure. A Codex holder is started on purpose — the Codex file lifts real participants — so its gate judges the MOMENT: the driver appends the pid and the session file at every holder start, and the tail refuses a holder still alive when the run ends, matching the pid against the session file in its live argv because the system reuses process numbers. A holder reaps itself once its session record goes, and the record goes with the run directory, so a red gate means a holder was still holding a live session. Neither gate kills anything; both name what is left.

**The warden gate's boundary is the environment, not the process tree.** Both halves of it are variable names — `PROMPTOBUS_WARDEN=off` is what prevents a lift, `PROMPTOBUS_WARDEN_TRACE` is what records one — so the gate reaches exactly as far as those two names travel. A child that INHERITS its environment is inside the gate for free. A child that COMPOSES one is inside it only because the code composing it names the two, and the participant's MCP server is that second kind: `mcpConfig` in [lib/driver-codex.ts](../../lib/driver-codex.ts) writes the bus entry's `env` rather than inheriting it. Before the driver forwarded the two names, a warden auto-lifted from a participant's MCP server was neither stopped by the switch nor written to the trace — measured on a live tree, the warden's parent was the MCP server and its environment carried no warden name at all. The gate was green about that process class because the suite lifts no real participant on a real binary (the Codex stand starts no MCP server of its own), not because it covered it. A silent gate is not a slightly weaker gate: it says something false about its own subject, which is why this was fixed rather than noted. The driver now forwards both names when `mcpConfig` finds them set, verbatim and only then — a real run names neither, so nothing there moves, and a live participant still gets the warden it wants. Cursor was measured afterwards and carries the same two names for the same reason: its MCP child's environment is REPLACED, proved by a sentinel that reached the harness process and not that child. Claude MERGES instead — 99 names in that child, workspace credentials among them — so nothing there needs carrying, which is a different answer rather than an open question.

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

The measured case, because it cost a regression: **the Codex stand records the `cwd` it is
handed on `thread/start` and never enters it.** A working directory that does not exist is
therefore invisible to every check built on that stand — only the real binary would refuse
it. So a property like "the participant's working directory is on disk before the lift"
cannot be asserted through a lifted thread at all; it has to be asserted where the
mechanism creates the directory, which for launch files is the plan. A reviewer's
directory creation lives in that plan; a mutation probe that stayed silent while the
directory was created elsewhere went red once the creation moved there.

The general rule that follows: when a mutation probe leaves the suite green, ask what the
stand observes before concluding the code is unnecessary. Two outcomes are legitimate — the
code is genuinely dead and goes, or the property is real and must be re-expressed where the
suite can see it. "The probe was silent" is not a third one.

**A stand lifts no MCP server at all, so one whole class of difference is invisible to every stand there is.** Whether a name standing on the lift command reaches the process a participant's MCP server runs as is decided by the harness, not by the mechanism, and the three disagree. Measured 2026-09-12, one participant per harness, by `ps eww` on the child scoped by `PROMPTOBUS_ROLE` rather than by program name — every participant runs the same binary: Claude MERGES, and its MCP child carried 99 names including `GITLAB_TOKEN`, which is defined on that machine only in `workspace/.env` and in none of the three zsh rc files, so it can only have come down the lift chain; Codex REPLACES, 11 names; Cursor REPLACES, 9. Cursor is the one that proves the mechanism rather than the count: a sentinel put on the lift command was present on the harness process (103 names) and absent from its MCP child, so the environment is not lost on the way to the harness — it is replaced at the MCP layer. No stand could have shown any of this, and the card that asked for it said so before the measurement rather than after.

The consequence is stated no wider than it was measured. The driver writes fourteen MCP servers into a participant's config and exactly one of them, `promptobus`, carries an `env` block. So a server the driver declares without an explicit `env` receives nothing from the workspace on Codex and Cursor and everything on Claude. Whether the mechanism ever relies on that is a second question this measurement does not answer: at the moment of measurement all three harnesses were running exactly one local MCP child each, and none of the other thirteen had started — several are remote or lazily started. The conditional sentence is the finding; "thirteen servers are broken" is not.

**A green check is not evidence until you know what it looked at, and five ways it can look past its subject were measured here.** A check whose expected value is the value the run already carries passes on code that hardcodes it — assert a sentinel the run could not have supplied, not the run's own `PROMPTOBUS_WARDEN_TRACE`. A positive half alone leaves the conditional untested: an unconditional forward writes `undefined`, which a value comparison accepts and only an `in` test rejects, so the negative control belongs in the same check. A comparison across cases can pass on the very code the change replaces — three `self-wake` states already printed three different reasons, so "the three lines differ" was green before the prognosis existed, and only the comparison with `(reason: …)` stripped out measured the conflation. And a fixture every row of which carries the new field never reaches the fallback that reads the state without it: the file looks covered, the branch is unmeasured, and it takes a row built to lack the field to find out. The fifth is the selection itself: a check that picks a participant's line out of `status` and falls back to the whole output on a miss asserts nothing — the regexps find their text on somebody else's line and the check passes having picked nothing, while a negative regexp goes red about a neighbour. Pick the line by the WHOLE address and the `·` separator that follows it, because one address can contain another (`worker:cdx-second` contains `worker:cdx`) and the journal order is not the test's to rely on — `upsertParticipant` moves a touched record to the tail. Fall back to `''` so a miss reddens, and give the miss its own evidence: an empty string in the third argument of `check` says nothing about what the output did hold.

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

**The person's `~/.codex/config.toml` is hashed before and after a Codex run, without the `last_updated` and `last_revision` lines of `[marketplaces.*]` tables** ([codex-config.mjs](../../scripts/codex-config.mjs)). The person's own Codex rewrites those two lines in the background. A consumer measured three hash changes on 2026-09-11 with no Codex command and no turn. A run has no writer on that file, because each participant runs under its own Codex home. Any other change reddens the verdict: an added trust entry, a changed MCP server, hook hash or marketplace source.

Both Codex live scripts refuse an unavailable config or process baseline before launch and fail on an unavailable final snapshot after cleanup. They accept `ENOENT` for missing config and a normal `pgrep` exit 1 for no matches, and subtract foreign PIDs from the matching baseline. The [single-driver hygiene tests](../../test/live-codex-hygiene.test.mjs), [mixed hygiene tests](../../test/live-mixed-hygiene.test.mjs) and [mixed registry tests](../../test/live-mixed-registry-hygiene.test.mjs) run the entrypoints with fake providers, inject failed observations and check the exit status and sandbox ownership marker. See the [observation contract](../reference/03-cli.md#live-codex-and-mixed-verification).

A review round in `live-mixed.mjs` is answered by the reviewer's next result that was not in the orchestrator's mailbox before the round, and a separate verdict requires that result to name the round's diff file. In `live-cursor.mjs` the review subject carries its own marker, the round's diff file has to carry it, and the reviewer's report has to name that diff file. Persist-session and process verdicts refuse when `tmux` or `ps` cannot be read, rather than reading an empty list, and `live-cursor.mjs` and `live-mixed.mjs` exit 1 with the reason before they raise anything when the `tmux` list cannot be read at start.

What the suite proves about these scripts without a harness: `test/live-codex-stand.test.mjs` refuses a model the stub catalog does not know and a catalog the stub cannot read, with nothing raised, drives `live-codex.mjs` whole against the stub `codex app-server` on a model the catalog knows, then cuts a third run off after the participant is up: the verdict is the child's own — the stop's note read off the stream's line, and a pre-exit sample of the holder and app-server taken while the sandbox still existed — while the parent observes only after the holder's record watch, as insurance. `test/live-mixed-stand.test.mjs` refuses `live-mixed.mjs` on an unknown reviewer model before the Cursor worker is raised, cuts a started run off after both participants are up — each stop's note read off that participant's own line, both gone in the child's pre-exit sample, the parent's insurance view polled for up to 6 s, past the holder's record watch — and gives a third run a worker whose `agent persist stop` sleeps a minute past every budget: the run must still end inside the awaited-cleanup bound, with both stops and the warden attempted. `test/codex-models.test.mjs` reads the catalog from the owner home the lift authenticates from, on distinct owner and ambient homes with distinct catalogs. `test/live-abort.test.mjs` sends real signals to a fixture that raises a sandbox before its cleanup, covers the awaited cleanup with and without the sandbox signal cleanup, runs every script with `--help` and an unknown flag, and pins by source the fixes no stand reaches. It also releases a queued postcard while native stop is held: normal control dispatches the mailbox/body/answer flow and edits the worker note; abort must dispatch no MCP call and leave that note absent. `test/live-verdicts.test.mjs` covers the sweep, the `tmux` and review verdicts and the config hash on fixtures, and `test/scenario-identity.test.mjs` covers task identity for two runs in one UTC minute. `test/live-e2e-abort.test.mjs` drives E2E against a stub through interruption. The Cursor cleanup stand runs the entrypoint against fake native tools. The hygiene stand completes both mixed review rounds with fake providers. Live runs exercise the installed binaries.

## Inline comments, and moving one into the documentation

An inline comment runs at most two lines. The rule is the owner's, and the reason is measurable: an agent pays for every line of a file header on each read of that file, and again in each new session. `test/comment-length.test.mjs` holds it, as a ratchet — a long run in a file outside its pending list is red, and a file on the list that no longer has one is red too, so the list can only shrink.

### The sweep

**A comment run is the consecutive lines that begin with `//` or `/*`; inside an open `/* … */` it is the lines of the block; strings and template literals are not comments; a comment after code on the same line does not start a run; a line of code or a blank line breaks it.** The threshold is two lines. That definition is shared with the consumer that keeps a length gate of its own, and each repository implements it separately — no code travels between them, because this package does not publish its hygiene (`files` in `package.json`). The one place the two readings part is the interior of an open block: here the bare lines of `/*\n a\n b\n */` are IN the run even when they carry no `*`, because the length gate identifies a run by its own text and a run missing its bare lines is the identity of a different comment; the consumer's line-based lint counts only the lines that carry a marker.

`test/comment-scan.mjs` is a lexer, not a per-line regexp, and it carries its state ACROSS lines: an open block, a string, a template literal with a stack for the `${…}` nested inside it, a regular-expression literal, and the continuation after a `*/` that is followed by more comment on the same line. Each of the five is a place the per-line version went blind, and two are measured rather than imagined: on 2026-09-16 the consumer's copy of this gate, made stateful without regex state, took the backtick inside `/…/` for the start of a template that never closed and stopped seeing 66 blocks — 413 lines — in 10 files; the naive repair, deciding by the previous character alone, then lost 5 more blocks to nested `${…}`.

**What the length gate catches.** A comment run longer than two lines in a file the pending list does not name. A run in a listed file whose text the list does not name — debt swapped rather than paid. A listed run that no longer exists, so the list cannot drift into an allowlist of names nobody checks. The list is a multiset: a run listed once and written twice spends one entry and is refused for the other, which is how a copy of an already-allowed block is caught. A tree named in `TREES` that holds no tracked code file is refused too, because a walk that reads nothing reports the same green as a walk that read everything.

**And it says how much it read, for the reason the pin gate and the tmpdir sentinel say it.** A walk that examined nothing fills the same empty lists as a walk that examined everything, and every verdict here is an assertion that a list is EMPTY — so without a floor the two are indistinguishable. Measured on this gate before the floor existed: emptying its walk outright left 11 of 11 verdicts green. The floor is the count of files judged against the count tracked, and the count of long runs seen against the number the tree is known to carry; the second is a literal and comes down with the ceilings as debt is paid. **A floor is only half of it:** it catches a walk that read nothing and not one that reads every file and judges none, because those counts fill either way. So the walk is a function the checks can call themselves — with a file the list does not name, a listed file the list owes nothing for, a listed file with nothing left, and a name the walk never sees — and each refusal is compared with a count the check computes from the same file rather than with a literal, which catches a branch that collects one entry of seventy-six as well as one that collects none.

**What it does not catch.** It judges tracked JavaScript and TypeScript in `lib/`, `src/`, `bin/` and `scripts/`. Ignored build output and dependencies are outside the walk; comments elsewhere, including `test/`, still rest on the author. It says nothing about whether a comment is true, useful or in the right place. The pending list may only lose entries. Two literal ceilings cap the listed files and runs; lower them as debt is paid. A swap at the same count still needs review of the list itself. The lexer reads a `/` after `)`, `]`, `}`, `++`, `--`, an identifier, a number or a literal as division. A regex in a position like `if (x) /re/.test(s)` can therefore be misread when its body contains a quote or a comment marker. Prefix `!` before a regex, as in `lib/exec.js`, is covered.

**What the link gate catches.** A markdown link inside a comment whose file does not resolve, or whose `#anchor` names no heading. A pointer that a section binds to a symbol, where the comment stands above no declaration and sits inside no symbol, or above a different one — `if (…)`, a bare call and a property are not declarations, and each of the three was accepted by the withdrawn version. A `Source:` line the gate cannot read is a refusal and not a silent skip. Every pointer lands in exactly one counted class and the classes are held against a baseline, so an unchecked pointer cannot arrive quietly. Per-file pointer targets are a multiset: removing one of two identical targets in one file is a loss.

**Its own checks are written through the walk, not beside it.** A predicate whose input is built by a walk — what binds a pointer, what declares a symbol, what class a row takes — is exercised through `pointersIn` or `runsOf`, because the shape of that input is decided there and nowhere else. A fixture calling the predicate directly tests the predicate; it does not test the gate, and three review rounds running found the same defect in the seam between the two while every direct fixture stayed green. **That includes every refusal class.** On a green tree each of them is empty by construction, so nothing there would notice the walk giving up on a shape the tree happens not to contain — and refusing is the only thing a gate exists to do.

**What it does not catch, and the two classes it counts without checking.** It checks the BINDING, never the prose: the withdrawn gate's second bad binding was a module contract published as the documentation of `seq` while the comment did stand above `let seq = 0;`, and the rebuilt gate is green on that shape too — a person reading the section is the only check there is. **`fileLevel`, 54 pointers today:** the section's heading is prose rather than a backticked name, so the file is compared and the symbol is not, even where the `Source:` line names one — `docs/guides/install.md` § What the installer knows and never writes is such a section. **`crossFile`, 6 pointers today:** the section describes a different file, and nothing beyond that is compared; the mirror image — the right file under the wrong symbol — would be caught, but the right symbol under the wrong file would not. Both counts are held against the baseline, so neither class can grow in silence, and that is the whole of the guarantee there. A link whose text carries `§` is read as a citation — it sends a reader to a section rather than claiming the section documents the code below — and its symbol is not checked; that is the tree's own convention, and a pointer written in the binding form gets the full check. A pointer added since the baseline is reported as a count and allowed, because the sweep adds pointers by design.

The integration implementation and its former handwritten declaration now share
one maintained source and one file-level pointer. The baseline counts that
consolidated reference once.

A long block splits three ways: what serves a reader of the documentation moves there, what retells the lines below it or the history of the change goes, and a constraint invisible from the code is cut to two lines. **Losing a fact is not tidying.** A paragraph that was the only carrier of a measurement moves or stays; it does not disappear.

**Check the Codex operations used by the holder.** Run `npm run codex-schema`.
The gate always validates the offline examples in [test/codex-protocol.mjs](../../test/codex-protocol.mjs)
with the holder requests, approval replies, responses and notifications. Only a
missing binary skips the installed comparison, explicitly as `notRun`.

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
an MCP child environment probe and the full rate-limit notification payload. Historical
live evidence keeps the binary version on which it was measured.

**Moving a block changes the base of every relative link in it, and that is the likeliest way to lose content in this work.** A comment in `lib/model-routing/cache.js` writes `](catalog.js)` and `](../store.js)`; the same text in `docs/guides/` must say `](../../lib/model-routing/catalog.js)` and `](../../lib/store.js)`. Resolve each link against the source file's directory and re-relativize against the destination's — pattern matching on the prefix misses the bare forms. Measured 2026-09-12: six links of the shape `](model-routing/cache.js)` survived a prefix-based rewrite and turned both `backslop lint` and `npm run audit` red. Both gates check links, so the failure is loud — but only after the fact, and only because those gates exist.

**The same break happens to the block's pointing words, and there no gate can help.** "read below", "the list below", "the constants above" are deixis: they name a position rather than a thing, and the position is gone the moment the block is. A relative path can be resolved and checked; a word cannot, and `below` is perfectly legitimate in document prose — a gate on it would cry wolf. So the mover WARNS on `below|above|following|earlier` inside a block it is about to move, and the warning goes to the person already looking at that block. Rewrite them to name the thing: "the one field the adapter reads" rather than "what is read below". Measured the same day: two relocated paragraphs had carried theirs across, found by grep after the fact rather than by anything automatic.

**And the loss no gate catches at all: prose that was there and is not.** Length, links, anchors, the build and the whole suite were green through a commit that destroyed six sentences — none of them looks at whether the text that stood in a file still stands somewhere. The damage came from the smallest script of the pass, one written as cosmetic and applied to `lines[i - 1]` without checking what was on that line; care is distributed by how important a step feels, and destructiveness is not. A gate cannot hold this, because it would need each batch's own base commit to compare against. So the script that removes the lines is the one that reports them: after every move it lists any comment line that left the file and cannot be found in the destination, which is the difference between moved and deleted. Proving a batch lost nothing is a set difference — every removed comment line minus every line the pass itself added — never a reading of the diff, because nobody rereads two thousand relocated lines and notices the one that changed mid-sentence.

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

**One tracker field ships, and the check names it.** `devDependencies.backslop` stays in the package manifest. `npm ci` installs the tracker from it, `npm run pins` reads it, and consumers install a GitHub release tag, for which npm packs the committed `package.json` unchanged. A git dependency runs only `prepare` and never `prepack` or `postpack` (npm 11.6.2, `pacote/lib/dir.js`). A pack-time rewrite would therefore clean `npm pack` output, which nobody installs, and leave the installed manifest unchanged. Measured with `npm install git+file://<checkout>#<sha>` into an empty project: the installed `package.json` was byte-identical to the committed one, and a committed `prepack` that deleted the field never ran. `MANIFEST_REMAINDER` in the audit exempts that one field path. The same name under `dependencies`, a script that calls the tracker, and any other field that names it are findings. Removing the field needs a release that is not the source tree, either a tagged side commit with its own manifest or a packed tarball as the release asset. That is a change to the release procedure, not to this check.

**The organization's identity is refused everywhere, not only in what ships.** The `ORGANIZATION` list in [scripts/audit-public.mjs](../../scripts/audit-public.mjs) holds the brand — as a word, a camelCase prefix or a snake_case prefix — the organization's team namespace, its service name, its forge group, its tracker ids and its tracker and wiki products. The audit reads it in every tracked text file and every packed entry: tests, scripts, docs, the changelog and tracker records alike, and no directory is exempt. A fixture that needs a repository uses the fictional `demo_team/orders-api`. A detector test that must hold one of these strings builds it from fragments, and no fragment is the brand word alone, because the audit reads that test too. The provenance of an organization integration — its names, reproductions and measurements — stays with the consumer that owns it; evidence here is a neutral scenario.

**A finding that moved here from a consumer's tracker arrives carrying that tracker's names, and they must come off.** Its task identifiers and the name of its internal CLI are exactly what the audit refuses (`origin tracker ids` and `organization brand` in [scripts/audit-public.mjs](../../scripts/audit-public.mjs)), and this repository is public. Keep the provenance in words — whose tracker, what date, that the copy there is archived — rather than as an identifier nobody here can open anyway. The trap is quiet: `backslop lint` says nothing about it, only `audit` goes red, and a pass that skipped the heavy gate learns about it after reporting. Measured on 2026-09-12, twice in one evening from a single import: two cards carried the identifiers and the CLI name into the queue, and a CHANGELOG entry written from one of those cards carried an identifier on to the release notes.

## Documentation links

`test/docs-links.test.mjs` checks every tracked Markdown file. It runs inside `npm test`, so it is not a separate gate. It reads inline links, reference-style links and HTML `href`s, and it ignores that shape inside a fence, an inline code span or an HTML comment. A fence closes only on a line of the same character at least as long as the opening line. A heading anchor is GitHub's slug: punctuation is removed, letters are kept, each space becomes a hyphen, and a repeated heading takes `-1`, then `-2`. The check prints how many files and how many links it read. An empty inventory fails. This section's own [heading][docs-link-section] is one of those anchors.

Each local link is resolved in the source checkout. The same link is also resolved in two delivery layouts: the files `npm pack` ships, launched through the shared process runner so a hung npm stops at 60 seconds, `package.json` included and a file a nested ignore drops left out, and the skill files `promptobus install` copies into `.claude/skills`, `.cursor/skills` and `.codex/skills`. A link that resolves in the checkout and not in a delivery layout is a delivery miss. A repeated reference definition keeps the first destination. A heading inside an HTML comment is not an anchor, and it does not take a duplicate suffix. A badge's image and its outer destination are both links.

Links from a consumer document into `docs/backlog/` or `docs/archive/`, and links from one onto a file that exists but is not tracked, are task dependencies. Consumer documents are `README.md`, `skills/`, `docs/` other than the backlog and the archive, and the `[Unreleased]` section of `CHANGELOG.md`. The backlog, the archive and released changelog sections are not consumer documents. The link gate requires zero task dependencies and zero missing delivery links.

`npm run docs-links:external` requests each `http` and `https` URL outside CI. A response of 401, 403 or 429, a 5xx response, and a transport failure are `unverified`. They are not dead links and they are not a pass. A 404 or 410 is dead. The command exits 0 only when every URL is confirmed.

[docs-link-section]: #documentation-links

The Cursor test stand publishes session JSON through a sibling temporary file and atomic rename. Queue readers see the complete previous or next record, and session listings include only published `.json` files. A partial write must not make a live queue reader treat its session as stopped; `test/harness-cursor-session-atomic.test.mjs` holds a write open to check that window.

The open `ThreadStartParams` schema does not declare the holder's `runtimeWorkspaceRoots`
field directly. The gate retains that outgoing witness and checks its type against the
captured `TurnEnvironmentParams.runtimeWorkspaceRoots` declaration. This documents a schema
limitation; it does not establish that a native session applied the requested workspace roots.

Incoming response witnesses project required fields onto the finite consumed shape, so a producer
can add unrelated required metadata without blocking compatibility. Negative witnesses keep
consumed identifiers and required fields mandatory; consumed field types cannot widen beyond the
reader's supported types. Outgoing requests and approval replies retain full schema validation.
