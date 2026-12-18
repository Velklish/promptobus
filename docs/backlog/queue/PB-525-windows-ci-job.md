# PB-525 · Add a Windows verification job to GitHub Actions CI

- **Order:** 44
- **Scope:** [Reference](../../reference/README.md)
- **Created:** 2026-12-19
- **Dependencies:** PB-528, PB-529, PB-530, PB-524
- **Cost:** major

## Context

Found during the 2026-12-19 Windows backlog audit at `main` (`fba1c4246406356d7232a42700ff012c47d6bfbd`). `.github/workflows/ci.yml:15` configures only `os: [ubuntu-latest]` in its test matrix, so Windows-only regressions (such as `PB-522.1` — short Windows paths and `GIT_CONFIG_GLOBAL` set to `os.devNull` in review previews) are not caught automatically on push or pull request.

Evaluate adding a Windows runner job (e.g. `windows-latest`, Node 26) running Windows-compatible checks and/or the subset of tests supported on Windows, while keeping the Linux release qualification contract in `scripts/release.mjs` explicit.

## Outcome criteria

- C1: `.github/workflows/ci.yml` runs a Windows verification job on Node 26 covering Windows-supported checks and tests without altering the Linux release qualification job contract in `scripts/release.mjs`.

## Work to do

- Add a `windows-latest` Node 26 job to `.github/workflows/ci.yml` once `PB-528`, `PB-529`, `PB-530`, and `PB-524` clear the baseline Windows blockers.
- Keep the existing `Node 26 / ubuntu-latest` job name and steps unchanged for `scripts/release.mjs` publication checks.

## Out of scope

- Changing release publication requirements in `scripts/release.mjs` or adding live account-backed harness runs to CI.

## Verification

- Verify both `Node 26 / ubuntu-latest` and the new Windows job succeed on a pull request / push CI run.
- Confirm `test/release-publication.test.mjs` continues to pass.
