# PB-527 · Support or scope Windows store ownership reads in src/fs/owned-reader.ts

- **Scope:** [Launch previews](../../reference/03-cli.md#launch-previews)
- **Created:** 2026-12-19
- **Dependencies:** none
- **Cost:** major
- **Previous order:** 15
- **Taken:** 2026-12-19

## Context

Verified on Windows 11 Pro x64, Node `26.12.1`, at `5ffe6b39`: `src/fs/owned-reader.ts:14-16` checks `process.getuid?.() === undefined || !constants.O_NOFOLLOW` and throws `cannot verify store file ownership on this platform`. On Windows this blocks `previewTaskFacts` (`src/bus/engine.ts:260`), `observe` (`lib/observe.ts:215`), `completed reviewer preview reads checkpoints without recovering the store` in `test/native-reviewer-checkpoint.test.mjs:539` (blocking final closure of `PB-522.1` C1), and 4 tests in `test/cli.test.mjs` (`:493`, `:545` x2, `:1160`).

## Outcome criteria

- C1: Either an equivalent fail-closed Windows ownership and reparse-point boundary is implemented in `src/fs/owned-reader.ts`, or the platform contract for `previewTaskFacts` and `observe` on Windows is explicitly decided and documented without weakening POSIX guarantees.
- C2: `completed reviewer preview reads checkpoints without recovering the store` and the affected `test/cli.test.mjs` preview tests have a clear green or explicitly scoped verdict on Windows while POSIX checks remain unchanged.

## Work to do

- Decide and implement Windows store-ownership verification (or explicit platform scope with owner approval) for `src/fs/owned-reader.ts`.
- Preserve POSIX `getuid`, `O_NOFOLLOW`, and `(dev, ino)` checks intact.
- Update `docs/reference/03-cli.md` and affected tests to match the chosen contract.

## Out of scope

- Weakening POSIX symlink or ownership refusal checks.
- Changing non-preview store locking.

## Verification

- Run `test/native-reviewer-checkpoint.test.mjs`, `test/cli.test.mjs`, and `test/observe.test.mjs` on Windows and POSIX.
- Run mutation probes on ownership and symlink refusal paths.
