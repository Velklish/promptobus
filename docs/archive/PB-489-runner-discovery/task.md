# PB-489 · Discover nested tests and verify mixed runner outcomes

- **Scope:** [Test commands](../../guides/contributing.md)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Taken:** 2026-12-12

## Context

The dispatcher and local commands enumerate flat files independently. A nested test can disappear from all three. A successful child exit alone does not establish that the last scenario ran.

## Outcome criteria

- C1: All entry points find nested tests once and reject invalid selections. An independent Git inventory detects omissions.
- C2: Mixed runs report skipped and incomplete work, failures, signals and timeouts without losing cleanup or partial run identity.
- C3: Runner tests use node:test and the remaining legacy import set cannot grow.

## Work to do

- Share discovery, update path consumers and verify child completion.
- Exercise mixed fixtures before migrating runner coverage.

## Out of scope

- Production code, other domains, full acceptance and publication.

## Verification

- Run targeted runner, local selection, hygiene and isolation tests and mutate discovery after commit.
