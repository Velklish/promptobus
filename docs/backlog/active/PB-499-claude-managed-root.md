# PB-499 · Bind and resume the managed Claude Code lead

- **Scope:** [Drivers](../../reference/05-drivers.md)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Taken:** 2026-12-12

## Context

A Claude Code participant can bind on startup. A managed lead also needs proof that a successor continued the same conversation.

## Outcome criteria

- C1: Publication requires a live Claude process and the SessionStart of this launch.
- C2: Resume requires a dead predecessor, its original transcript, store and session id. Stale hooks and fresh sessions cannot substitute for resume.
- C3: Launch settings stay private to the attempt. Participant startup remains strict.

## Work to do

- Implement Claude managed root operations and cover the hook protocol with a local executable.

## Out of scope

- Other drivers, report delivery, real client runs and integration gates.

## Verification

- Run targeted contract tests and a post-commit mutation probe.
