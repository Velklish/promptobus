# PB-492 · Bind reporter questions to a live read-only session

- **Scope:** [CLI](../../reference/03-cli.md)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Taken:** 2026-12-12

## Context

The terminal can ask only a Codex reporter. The holder socket is resolved again after validation, and the library prints the answer directly.

## Outcome criteria

- C1: Only the current read-only root reporter receives a human question once. A missing or replaced session never triggers a launch.
- C2: Only the matching completed reply reaches the selected CLI stream. Direct callers receive the result without output.
- C3: Each client must prove its read-only isolation and session identity before use. Unproved clients refuse the request.

## Work to do

- Separate client operations from task and sender checks. Cover transport races and denied tools.

## Out of scope

- Paid live sessions, routing policy changes and release gates.

## Verification

- Run the report and report-channel suites and probe a broken correlation check.
