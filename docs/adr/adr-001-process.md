# ADR-001: Tasks and decisions are managed with backslop

**Status:** Accepted
**Date:** 2026-09-04
**Deciders:** Pavel Kim (project owner)

## Context

The project needs a task tracker and decision log that live alongside code, can be read by an agent without external services, and do not conflict when branches are worked on in parallel. A task list in one file conflicts on every closure; decisions scattered across chats cannot be found when needed.

## Decision

Tasks and decisions are managed with backslop:

- task status follows its directory under `docs/backlog/`; the tracker guide at `docs/backlog/README.md` defines queue order and coordinated numbering;
- decisions are ADRs in `docs/adr/` with a row in `docs/README.md`; a new decision on a question already decided rewrites that ADR, keeping its number and the rationale that still holds, and a record that no longer governs anything is deleted;
- the change procedure and worker/approver roles are in the backslop section of `AGENTS.md`; details are in `backslop-task` and `backslop-batch`, and documentation population is in `backslop-seed`;
- the project runs the installed CLI and the checks listed in `backslop.json`. The package manifest and lockfile pin the CLI dependency; `backslop.json` records its invocation and tracker format version.

**Amendment, 2026-09-23.** A closed task is a journal line of `docs/archive/LOG.md`; a directory is a task not yet folded.

## Consequences

- Move tasks with the tracker CLI so status and queue order remain consistent.
- `npx --no-install backslop status` reads the current queue. The tracker guide explains its rules rather than duplicating the list.
- The cost is discipline: `lint` maintains links, numbers, and fields, but authors maintain the substance of task definitions and results.
