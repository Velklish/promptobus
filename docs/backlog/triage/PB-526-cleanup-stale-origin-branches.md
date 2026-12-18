# PB-526 · Audit and prune stale remote branches on origin

- **Scope:** [TODO: section](../../reference/README.md)
- **Created:** 2026-12-19
- **Dependencies:** none
- **Cost:** —

## Context

Found during the 2026-12-19 Windows backlog audit at `main` (`fba1c4246406356d7232a42700ff012c47d6bfbd`). Ten non-`main` branches remain on `origin` (observed via `git for-each-ref refs/remotes/origin/`):

- `origin/bb-restore-20261104` (2026-11-04) — `PB-404: record managed BB live scope and fresh-state replacement`
- `origin/bb-restore-artifacts-20261104` (2026-12-03) — `Promptobus BB plugins 0.2.3`
- `origin/chore/source-quality-gates` (2026-11-30) — `PB-473: Check private entries and keep fixture seams format-independent`
- `origin/claude/optimistic-mccarthy-5ye8m9` (2026-09-29) — `PB-310: closed — minor batch...`
- `origin/codex/PB-356-live-probes` (2026-10-10) — `PB-356.2: Mutation probe counts a signalled probe as successful proof`
- `origin/pb-522-ci-measure-20261213` (2026-12-13) — `PB-522: Remove the temporary timing workflow after verification`
- `origin/pb0322-approver` (2026-11-03) — `promptobus 0.32.2`
- `origin/pb0322-codex-exec-controls` (2026-11-03) — `PB-416.15: pin review cases for exec controls and document preflight scope`
- `origin/pb4164-linux-ci-20261102` (2026-11-02) — `PB-416.14: hold the admission fixture startup turn during injected wake`
- `origin/release/project-composition-027` (2026-10-15) — `promptobus 0.27.0`

Check each branch for merged/unique commits and prune obsolete ones only with explicit owner approval.

For an external task, put its identifier or link outside a fenced verbatim copy of the complete source statement here: context, requested work, constraints and acceptance criteria. Use an unindented Markdown fence longer than any matching fence in the source; keep derived criteria outside it. Update the copy deliberately when the source changes.

Write each observable outcome below as `- C1: text`, with a stable task-unique ID: `C` and a positive decimal without leading zeroes. An empty section leaves the criteria unknown.

## Outcome criteria

## Work to do

- [TODO]

## Out of scope

- [TODO]

## Verification

- [TODO]
