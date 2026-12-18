# PB-524 · Guard keyed lease tests on win32 in test/promptobus-lease.test.mjs

- **Scope:** [TODO: section](../../reference/README.md)
- **Created:** 2026-12-19
- **Dependencies:** none
- **Cost:** —

## Context

Found during the 2026-12-19 Windows backlog audit at `main` (`fba1c4246406356d7232a42700ff012c47d6bfbd`). In `test/promptobus-lease.test.mjs`, the tests `keyed publications serialize fast-forwards and preserve refusal evidence` (line 256) and `keyed holder lasts until its child exits` (line 444) invoke `promptobus lease --key` without a `win32` skip or refusal expectation, even though `lib/lease.ts:430-434` currently refuses `--key` on `win32` (`requires a POSIX shell to record the command pid before exec`).

Coordinate with `PB-222.2` (now in `queue/`): either guard/expect the current refusal until `PB-222.2` lands, or resolve this alongside `PB-222.2` when Windows keyed publication is implemented.

For an external task, put its identifier or link outside a fenced verbatim copy of the complete source statement here: context, requested work, constraints and acceptance criteria. Use an unindented Markdown fence longer than any matching fence in the source; keep derived criteria outside it. Update the copy deliberately when the source changes.

Write each observable outcome below as `- C1: text`, with a stable task-unique ID: `C` and a positive decimal without leading zeroes. An empty section leaves the criteria unknown.

## Outcome criteria

## Work to do

- [TODO]

## Out of scope

- [TODO]

## Verification

- [TODO]
