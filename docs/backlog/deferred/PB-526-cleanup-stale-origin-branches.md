# PB-526 · Audit and prune stale remote branches on origin

- **Scope:** [Reference](../../reference/README.md)
- **Created:** 2026-12-19
- **Dependencies:** none
- **Cost:** minor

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

## Outcome criteria

- C1: Each of the 10 non-`main` branches on `origin` is audited for unique commits and pruned only after explicit owner sign-off.

## Work to do

- Compare each remote branch against `main` (ancestry and unique diff) and record recommendations.
- Delete approved obsolete remote branches on `origin`.

## Out of scope

- Deleting branches automatically without owner confirmation.
- Modifying `main` history or release tags.

## Verification

- Record the branch-by-branch audit result and confirm `git ls-remote --heads origin` matches the owner-approved list after pruning.

## Deferred

- **Deferred:** 2026-12-19
- **Reason:** Deleting remote branches on `origin` is destructive and requires explicit owner confirmation of which branches are obsolete; none blocks local or CI work.
- **Return condition:** The owner reviews the audit of the 10 remote branches and authorizes deleting the obsolete ones.
