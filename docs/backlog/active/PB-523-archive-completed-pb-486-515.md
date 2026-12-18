# PB-523 · Archive and fold 30 completed tasks PB-486 through PB-515 stranded in active/

- **Scope:** [Reference](../../reference/README.md)
- **Created:** 2026-12-19
- **Dependencies:** none
- **Cost:** major
- **Previous order:** 18
- **Taken:** 2026-12-19

## Context

Found during the 2026-12-19 Windows backlog audit at `main` (`fba1c4246406356d7232a42700ff012c47d6bfbd`). All 30 task cards from `PB-486` through `PB-515` (`Taken: 2026-12-12`) remain in `docs/backlog/active/` and do not appear in `docs/archive/LOG.md`, even though each has a corresponding implementation commit from 2026-12-12 already merged into `main` (while later tasks `PB-516` through `PB-522` are already archived and folded). Each card's implementation commit added the card directly in `active/` without a subsequent `archive`/`fold`.

Review each of the 30 cards against its commit on `main`, confirm completion, and archive/fold them properly.

## Outcome criteria

- C1: All 30 completed cards (`PB-486` through `PB-515`) are verified against their `main` commits from 2026-12-12, archived, and folded into `docs/archive/LOG.md` with `npx --no-install backslop lint` and `npx --no-install backslop show` passing, leaving `docs/backlog/active/` holding only genuinely in-progress work.

## Work to do

- Verify each card in `PB-486`..`PB-515` against its implementation commit on `main`.
- Archive, complete `result.md`, and fold each confirmed completed task into `docs/archive/LOG.md` (preserving fold drafts verbatim).

## Out of scope

- Changing product code or reopening completed implementation commits.
- Archiving `PB-522.1`, which is genuinely active.

## Verification

- `npx --no-install backslop status` shows none of `PB-486`..`PB-515` in `Active`.
- `npx --no-install backslop lint` exits 0 and `npx --no-install backslop show N` retrieves each folded task and result.
