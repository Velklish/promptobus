<!-- backslop:start -->
## Tasks and decisions — backslop

The task tracker and decision log live in `docs/` and are managed with `npx --no-install backslop` (configuration: `backslop.json`, task prefix: `PB`). There is no task list in files: `npx --no-install backslop status` prints active work, the queue, deferred work, triage, and minor entries by scope. The operating rules are in `docs/backlog/README.md`, who decides what in `docs/ROLES.md`; terms are in `docs/GLOSSARY.md`. The layout version is the `version` field in `backslop.json`; update backslop with `npx --no-install backslop upgrade` when you decide to, not because of someone else's commit.

**Agent startup (before task selection or implementation).** Read `tools` and `cli` in `backslop.json`. If your current harness is selected, run `npx --no-install backslop lint --require-adapter <tool>` from the project root, replacing `<tool>` with your current harness id: `claude`, `cursor` or `codex`. This read-only check requires only that configured adapter's outputs even when Git ignores them. Missing or invalid outputs of another adapter do not trigger startup repair. If it reports missing or invalid outputs of your current adapter, run `npx --no-install backslop init` with no selection, hook, language or upgrade flags, then repeat the check. When it passes, do not initialize again. With `tools: []` or an unselected harness, do not add an adapter. Use `npx --no-install backslop lint --require-adapters` separately to diagnose all configured adapters. Other lint errors still need their own fix; they are not a reason to keep rerunning init.

Use exactly the project's configured CLI, including its pin and quoting. Preserve config values, documents, task status/order, custom `CLAUDE.md`, unmanaged `AGENTS.md` text and foreign harness settings. A missing CLI, denied access, invalid config, unsafe path or foreign-file conflict is a blocker: report the exact command and refusal, do not substitute an unpinned CLI, overwrite foreign files, install globally or request credentials in chat. After restoration, read the applicable generated instructions directly if the current session has not discovered them: `.claude/skills/backslop-task/SKILL.md`, `.cursor/rules/backslop-task.mdc` or `.agents/skills/backslop-task/SKILL.md`. Restart only if a required harness capability needs it, and name that capability; generated files alone do not prove a role or MCP server is running.

**Skills (when an adapter is selected):** `backslop-task` — the lifecycle of one task; `backslop-batch` — a worker run by tracks; `backslop-seed` — populate documentation after installation; `backslop-writer`, `backslop-techdoc` and `backslop-humanizer` — the documentation currency and style pass, and the writing rules it applies.

When an adapter is selected, before a release commit, run the `backslop-writer` pass in release mode over the diff since the previous tag.

The stop hook runs `lint` and prints the kept errors in changed files, subtracting pre-existing local missing-link identity counts when a compatible first-start baseline is available: fix the reported errors, do not bypass the hook.

**Change procedure.** There are two roles: the worker implements and verifies (steps 1–4), the approver accepts and closes (5–7); a single agent performs both roles in order.

1. Follow the Worker path below\. The orchestrator plans and assigns the run\. Fix critical findings and in\-scope major findings now\. Record other findings with cost and evidence\.
2. **Change.** Reverse a previous decision by clean removal, without strikethroughs or “cancelled” notes. Preserve the style of the existing file. Use terms from the glossary; if a required term is missing, propose it to the owner rather than silently inventing it.
3. **Documentation in the same pass.** An undocumented change is incomplete: update the relevant `docs/reference/` section, the affected subsystem README, and CHANGELOG. An architectural decision needs `npx --no-install backslop adr <slug>` and a row in `docs/README.md`; a new decision on a question already decided rewrites that ADR. A documentation fix carries a check that fails on the old text: a `quote:` block, a test or a lint rule. Documentation does not cite tasks: state the contract, the rationale or the measurement.
4. **Gates before reporting.** `npx --no-install backslop gates` is green: the commands in `gates` in `backslop.json`, the exit code of each, and the “gates N, green M” count. An entry with a `when` scope is skipped on untouched paths: a skip goes into the separate “not run N” number, never adds to the green count, and is named in the report on a line of its own. Commit to your branch with the `PB-N:` prefix before reporting; nothing stays uncommitted. For a committed branch, run `npx --no-install backslop gates --require-clean --base <base>`, where `<base>` is the commit before the task was taken: without `--base` only uncommitted paths count and scoped gates are skipped. Verify a test change with a mutation probe: commit first, then run the probe — `npm run probe`.
5. Approver only\. Follow the Approver path below for review\, squash\, gates\, archive and fold\. Preserve the draft and exact worker SHA\. Never squash the final fold commit\.
6. **Triage review** follows closure immediately and is complete when every entry still in `triage/` has a named next step: merged, moved, or closed by the owner’s decision (`docs/backlog/README.md`, § Triage cadence). A next step is, for example, a merge into another task, a clarified wording, `npx --no-install backslop mv N queue`, or `npx --no-install backslop mv N deferred` with a return condition. Ask the owner only before rejecting an entry.
7. Commit triage separately\. Lint and verify the final commit before publication\. Use the keyed lease for main\. Retain the branch and worktree unless integration and session shutdown are proven\.

Worker boundaries: change only the assigned branch or worktree; create new finding files only with `npx --no-install backslop new`; never edit, move or archive an existing task file (no `mv`, no `archive`); do not touch `docs/archive/`; closure and triage belong to the approver.

**Talking to the owner.** A message to the owner — a question, a status, a run report — is read without the queue, the run or your context open. A question is answered from its own text: it says what is asked, why, and what each answer changes, so the owner decides rather than presses the recommended option. Use no term or abbreviation you coined yourself (a worker slug, “piece”, a review code such as F1); a definition new to the owner is used only after they confirm it. Name a task by its number and its title, `PB-N — <title>`, never by the number alone: the title goes at the first mention in a message, in every heading and in every table row; later mentions in the same paragraph may use the number alone; each list item counts as a paragraph.
<!-- backslop:end -->

## Working in Promptobus

In a fresh checkout, run `npm ci` then `npx --no-install backslop init`. Promptobus does both on lift. Reuse the configured tools and hooks without flags. [Setup](docs/guides/contributing.md) includes the two BB installs required for source quality checks.

- [Worker path](docs/guides/contributing.md#worker-path) — commit on the assigned branch, verify and stop for review. Never accept, push, publish or remove the worktree.
- [Approver path](docs/guides/contributing.md#approver-path) — use a separate worktree from local main. Keep the full `Squash-of:` trailer. [Verify before publication](docs/archive/README.md#verify-before-publication). Stop the approver before `sweep` or `done`.

Find the subsystem in the [reference](docs/reference/README.md). Look up its module or exported symbol in `src/`, `lib/` or `bin/`, then search `test/` for callers and check [test groups](test/groups.mjs). Run `npm run test:one -- <file.test.mjs>` with a unique basename or a path relative to `test/`. It builds and checks for orphan outputs before running [one file](docs/guides/contributing.md#local-test-groups). For model selection start at [resolve](lib/model-routing/resolver.ts) and run `npm run test:one -- model-routing-resolver.test.mjs`.

## Mutation probes

Commit test changes first. Run `npm run probe` and check for failure under mutation and success after snapshot restoration. Then run the committed-branch gates in step 4.

## Comments

Limit inline comments to two lines. Explain hidden constraints only. Put details in the reference, subsystem README or ADR. Keep dates, task IDs and review history in Git and the tracker. The exception list in `test/comment-length.test.mjs` can only shrink.

## Documentation and public surface

Document the current contract once and link to it. Keep applicable version requirements and format examples. Put task IDs and release history in the tracker, archive or changelog.

Follow the [public surface rules](docs/guides/contributing.md#public-surface). Describe consumer reports by tracker and date without internal names, CLI or IDs. Keep this tracker and contributor links out of packages except the manifest devDependency and release-pinned links outside skills. Check with `npm run audit`.
