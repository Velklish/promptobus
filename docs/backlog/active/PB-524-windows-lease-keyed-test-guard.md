# PB-524 · Guard keyed lease tests on win32 in test/promptobus-lease.test.mjs

- **Scope:** [03-cli § Lease](../../reference/03-cli.md#lease)
- **Created:** 2026-12-19
- **Dependencies:** none
- **Cost:** minor
- **Previous order:** 64
- **Taken:** 2026-12-19

## Context

Found during the 2026-12-19 Windows backlog audit at `main` (`fba1c4246406356d7232a42700ff012c47d6bfbd`). In `test/promptobus-lease.test.mjs`, the tests `keyed publications serialize fast-forwards and preserve refusal evidence` (line 256) and `keyed holder lasts until its child exits` (line 444) invoke `promptobus lease --key` without a `win32` skip or refusal expectation, even though `lib/lease.ts:430-434` currently refuses `--key` on `win32` (`requires a POSIX shell to record the command pid before exec`).

Coordinate with `PB-222.2` (now in `queue/`): either guard/expect the current refusal until `PB-222.2` lands, or resolve this alongside `PB-222.2` when Windows keyed publication is implemented.

## Outcome criteria

- C1: `test/promptobus-lease.test.mjs:256,444` either assert the current `win32` refusal or skip explicitly until `PB-222.2` lands, or exercise Windows keyed publication once `PB-222.2` lands, with POSIX tests unchanged.

## Work to do

- Guard lines 256 and 444 in `test/promptobus-lease.test.mjs` on `win32` (or remove the need by completing `PB-222.2` first).

## Out of scope

- Changing POSIX keyed publication lease behavior or machine lease tests.

## Verification

- Run `npm run test:one -- promptobus-lease.test.mjs` on Windows and POSIX; confirm mutation probe catches breaking the refusal/guard assertion.
