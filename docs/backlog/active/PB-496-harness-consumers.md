# PB-496 · Keep legacy driver declarations and expose explicit lookup to hosts

- **Scope:** [Host](../../reference/02-host.md)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Taken:** 2026-12-12

## Context

Existing hosts read a string fallback from the integration entry. New hosts need data for explicit lookup without inheriting that default.

## Outcome criteria

- C1: Legacy readers still compile and receive a string. Wake diagnostics retain their default.
- C2: The installed package exposes frozen declarations without a fallback or runtime methods. Unknown IDs fail lookup.
- C3: The consumer matrix distinguishes old and new packages, missing support and explicit selection. BB reviewer restrictions remain intact.

## Work to do

- Publish a second view of the same declarations, exercise installed readers and document migration.
- Exercise consumers in temporary installations and record the boundary of each result.

## Out of scope

- Launch selection, external dependency updates, live sessions and publication.

## Verification

- Run targeted integration, package and declaration checks, exercise the BB route and probe a broken declaration.
