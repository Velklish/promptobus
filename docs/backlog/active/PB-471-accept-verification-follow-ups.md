# PB-471 · Accept three live verification and release pin follow-ups

- **Scope:** [Live verification](../../reference/03-cli.md#live-codex-and-mixed-verification), [Install](../../guides/install.md)
- **Created:** 2026-11-29
- **Dependencies:** none
- **Cost:** —
- **Previous order:** 730
- **Taken:** 2026-11-29

## Context

Group three independently reviewed minor findings in the acceptance batch. Their changes and focused receipts are already available.

## Work to do

- PB-467.3 — Report that the Claude canary compares marketplace names across two snapshots.
- PB-467.4 — Point the install guide to the automatic update of both release pins.
- PB-467.5 — Attribute mixed-run cleanup to the current stand when runs share a temporary directory.

## Out of scope

- Provider-backed runs, release publication and changes to the retention of service fixture directories.

## Verification

- Retain the focused checks and the independent review for each member.
- Run the configured gates on the integrated tree before acceptance. Record the exact outcomes alongside the batch.
