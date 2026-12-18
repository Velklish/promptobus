# PB-525 · Add a Windows verification job to GitHub Actions CI

- **Scope:** [TODO: section](../../reference/README.md)
- **Created:** 2026-12-19
- **Dependencies:** none
- **Cost:** —

## Context

Found during the 2026-12-19 Windows backlog audit at `main` (`fba1c4246406356d7232a42700ff012c47d6bfbd`). `.github/workflows/ci.yml:15` configures only `os: [ubuntu-latest]` in its test matrix, so Windows-only regressions (such as `PB-522.1` — short Windows paths and `GIT_CONFIG_GLOBAL` set to `os.devNull` in review previews) are not caught automatically on push or pull request.

Evaluate adding a Windows runner job (e.g. `windows-latest`, Node 26) running Windows-compatible checks and/or the subset of tests supported on Windows, while keeping the Linux release qualification contract in `scripts/release.mjs` explicit.

For an external task, put its identifier or link outside a fenced verbatim copy of the complete source statement here: context, requested work, constraints and acceptance criteria. Use an unindented Markdown fence longer than any matching fence in the source; keep derived criteria outside it. Update the copy deliberately when the source changes.

Write each observable outcome below as `- C1: text`, with a stable task-unique ID: `C` and a positive decimal without leading zeroes. An empty section leaves the criteria unknown.

## Outcome criteria

## Work to do

- [TODO]

## Out of scope

- [TODO]

## Verification

- [TODO]
