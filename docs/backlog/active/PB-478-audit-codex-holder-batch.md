# PB-478 · Resolve the Codex holder stream-framing finding

- **Scope:** [Codex holder](../../reference/03-cli.md#the-codex-holder)
- **Created:** 2026-12-03
- **Dependencies:** none
- **Cost:** —
- **Previous order:** 30
- **Taken:** 2026-12-03

## Context

The admission fixture treats the first socket data event as a complete reply.

## Work to do

- Resolve [PB-474.4](../minor/PB-474.4-codex-admission-stream-framing.md).

## Out of scope

- Live Codex sessions and production framing changes.

## Verification

- Verify split replies and bounded malformed or missing replies in the admission fixture.
