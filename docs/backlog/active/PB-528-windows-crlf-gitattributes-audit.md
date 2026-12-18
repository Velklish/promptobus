# PB-528 · Enforce LF line endings via .gitattributes and handle CRLF in scripts/audit-public.mjs

- **Scope:** [Reference](../../reference/README.md)
- **Created:** 2026-12-19
- **Dependencies:** none
- **Cost:** major
- **Previous order:** 10
- **Taken:** 2026-12-19

## Context

Verified on Windows 11 Pro x64 (`core.autocrlf=true`, no `.gitattributes` in repo root at `5ffe6b39`):

- `npm run format:check` (`oxfmt --check`) fails on all 674 files due to CRLF line endings.
- `npm run audit` fails with 14 findings because `scripts/audit-public.mjs:102-103,158` splits on `\n` without stripping `\r`, so `REGION_START` and `REGION_END` miss `// english-authoring:` lines (and reports `0 packed text entries`).
- `test/documentation-contract.test.mjs` fails across CRLF regex checks.

## Outcome criteria

- C1: Fresh Windows checkouts preserve LF line endings for tracked text sources so `npm run format:check` and `test/documentation-contract.test.mjs` pass without manual Git config overrides.
- C2: `scripts/audit-public.mjs` handles CRLF inputs cleanly for `english-authoring` regions and checks packed tarball text entries on Windows.

## Work to do

- Add `.gitattributes` enforcing LF for tracked text files.
- Update `scripts/audit-public.mjs` line splitting and regex handling to tolerate `\r\n`, and diagnose and fix the `0 packed text entries` tarball reading on Windows.
- Add a focused regression test covering CRLF inputs and packed tarball counting.

## Out of scope

- Rewriting unrelated test assertions.
- Changing the English-authoring policy itself.

## Verification

- Run `npm run format:check`, `npm run audit`, `npm run test:one -- audit-public.test.mjs`, and `npm run test:one -- documentation-contract.test.mjs` on Windows and Linux CI.
- Verify with mutation probes.
