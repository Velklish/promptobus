# PB-529 · Convert raw filesystem paths to file:// URLs for dynamic ESM imports in test/ and scripts/

- **Scope:** [Reference](../../reference/README.md)
- **Created:** 2026-12-19
- **Dependencies:** none
- **Cost:** major
- **Previous order:** 17
- **Taken:** 2026-12-19

## Context

Verified on Windows 11 Pro x64, Node `26.12.1`, at `5ffe6b39`: `test/driver-service.test.mjs` crashes at load time with `ERR_UNSUPPORTED_ESM_URL_SCHEME: Only URLs with a scheme in: file, data, and node are supported by the default ESM loader. On Windows, absolute paths must be valid file:// URLs. Received protocol 'f:'` because `test/scenario.mjs:27,28,31,32` passes raw `path.join(...)` strings directly to `import()`. A scan of `test/**/*.mjs` and `scripts/**/*.mjs` found `159` occurrences of `import(path.join(...))` or `import(path.resolve(...))` across `30` files.

## Outcome criteria

- C1: Every dynamic `import()` of a local filesystem path in `test/` and `scripts/` converts the path with `pathToFileURL(...).href` (or a relative URL) so ESM loading succeeds on Windows drive-letter paths.
- C2: `test/driver-service.test.mjs` and the affected test and script entry points load cleanly on Windows without `ERR_UNSUPPORTED_ESM_URL_SCHEME`.

## Work to do

- Replace all 159 raw `import(path.join|path.resolve(...))` calls across the 30 files in `test/` and `scripts/` with `pathToFileURL(...).href`.
- Add a static check (test or lint rule) to prevent future regressions.

## Out of scope

- Runtime product modules unless a similar bare-path `import()` is discovered.
- Non-ESM platform incompatibilities inside those tests.

## Verification

- Confirm zero raw `import(path.join|path.resolve` matches remain in `test/` and `scripts/`.
- Run affected tests on Windows and the full suite on Linux CI.
