# PB-531 · Support or scope Windows privateDirectory checks in lib/service-state.ts

- **Scope:** [Shared service](../../reference/03-cli.md#shared-service)
- **Created:** 2026-12-19
- **Dependencies:** none
- **Cost:** major
- **Previous order:** 16
- **Taken:** 2026-12-19

## Context

Discovered during `PB-529` verification on Windows 11 Pro x64, Node `26.12.1`: after converting dynamic ESM imports to `file://` URLs, `node test/driver-service.test.mjs` no longer crashes with `ERR_UNSUPPORTED_ESM_URL_SCHEME`, and all 13 tests now run and fail inside `privateDirectory` (`lib/service-state.js:309`) with `Shared service requires an owned private directory without symbolic links`.

## Outcome criteria

- C1: Either an equivalent fail-closed Windows private-directory ownership check is implemented in `lib/service-state.ts`, or the Windows boundary for `privateDirectory` and the shared service is explicitly decided and documented without weakening POSIX guarantees.
- C2: `test/driver-service.test.mjs` has a clear green or explicitly scoped verdict on Windows while POSIX checks remain unchanged.

## Work to do

- Inspect `privateDirectory` in `lib/service-state.ts` and determine why it refuses on Windows.
- Coordinate the platform decision alongside `PB-527` (`src/fs/owned-reader.ts`), preserving POSIX mode/uid/symlink checks unchanged.
- Update `docs/reference/03-cli.md` and tests to match the chosen contract.

## Out of scope

- Weakening POSIX directory ownership, permission, or symlink checks.

## Verification

- Run `npm run test:one -- driver-service.test.mjs` on Windows and POSIX, plus mutation probes on refusal paths.
