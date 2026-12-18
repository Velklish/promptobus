# PB-510 · Verify service and MCP behavior with isolated Node tests

- **Scope:** [Service and MCP](../../reference/README.md)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Taken:** 2026-12-12

## Context

Service and MCP fixtures mix process setup, protocol exchanges and verdict printing. A failed operation can obscure which generation or mailbox was exercised.

## Outcome criteria

- C1: Native Node tests report service, admission and MCP failures by behavior and preserve platform exclusions.
- C2: Redundant fixture code shrinks including helpers, with real protocol, process identity and cleanup checks retained.
- C3: Targeted runs and mutation probes demonstrate sensitivity and restoration.

## Work to do

- Compare named checks, share repeated setup and verify negative behavior per family.

## Out of scope

- Product changes, the runner, owned service cleanup and separately assigned launch suites.

## Verification

- Run selected files through integration preflight and probe the committed branch. Full gates belong to coordinated acceptance.
