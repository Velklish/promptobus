# PB-530 · Fix Windows symlink EPERM and info/attributes path separator failures in test/cli.test.mjs

- **Scope:** [Launch previews](../../reference/03-cli.md#launch-previews)
- **Created:** 2026-12-19
- **Dependencies:** none
- **Cost:** minor
- **Previous order:** 54
- **Taken:** 2026-12-19

## Context

Verified on Windows 11 Pro x64, Node `26.12.1`, at `5ffe6b39` via `npm run test:one -- cli.test.mjs`: two Windows-specific test failures remain outside `ownedReader`:

- `test/cli.test.mjs:790` (`review preview discards the diff if info/attributes appears during comparison`): `assert.ok(plan.refusal.includes(info))` fails because Git reports forward slashes while `path.join(repo, '.git', 'info', 'attributes')` uses backslashes on Windows.
- `test/cli.test.mjs:1196` (`approver preview refuses a valid canonical message reached through a symlink`): `fs.symlinkSync(moved, file)` throws `EPERM: operation not permitted` on Windows without Developer Mode or administrator privileges.

## Outcome criteria

- C1: `test/cli.test.mjs:790` compares normalized path spellings (or checks canonical path) while preserving the refusal check on all platforms.
- C2: `test/cli.test.mjs:1196` skips cleanly with an explicit reason when `symlinkSync` fails with `EPERM` on Windows without symlink privilege, and still runs normally when symlink creation succeeds.

## Work to do

- Fix the path separator comparison at `test/cli.test.mjs:790`.
- Guard `fs.symlinkSync` at `test/cli.test.mjs:1196` for `EPERM` on `win32` with an explicit skip reason.

## Out of scope

- `src/fs/owned-reader.ts` failures in `test/cli.test.mjs` (tracked in `PB-527`).

## Verification

- Run `npm run test:one -- cli.test.mjs` on Windows (confirming `:790` passes and `:1196` skips cleanly on `EPERM`) and on POSIX.
- Run mutation probes on both updated checks.
