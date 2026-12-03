# PB-482 · Upgrade Backslop to v1.1.0

- **Scope:** [Task tracker](../README.md)
- **Created:** 2026-12-03
- **Dependencies:** none
- **Cost:** —

## Context

The contribution workflow uses the local Backslop `v1.0.0` dependency. [Backslop v1.1.0](https://github.com/Velklish/backslop/tree/v1.1.0) is available, with no change to default workflow selection. A clean default-branch worktree requires its normal generated CLI outputs before the lint comparison; the unbuilt checkout reports missing quote targets under `lib/`.

## Work to do

- Update the pinned devDependency and `package-lock.json` together, then run `npx --no-install backslop upgrade --to 1.1.0` with the newly installed CLI. Review generated instructions and preserve archive, custom text and package boundaries.

## Out of scope

- Runtime changes, a release, changing native or BB orchestration, or enabling optional workflow settings.

## Verification

- Installed CLI and layout stamp are `1.1.0`; task and archive inventory is preserved. Use normal setup and generation, then run `lint`, public-surface and pin checks and the applicable configured gates. Record baseline and candidate failures separately.
