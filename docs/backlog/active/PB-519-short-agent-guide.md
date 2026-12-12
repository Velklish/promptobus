# PB-519 · Make the agent entry point concise and reproducible

- **Scope:** [Contribution workflow](../../guides/contributing.md)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Previous order:** 40
- **Taken:** 2026-12-12

## Context

Most of the root instructions come from a pinned generator. Editing its output alone is not durable. A documentation test compares prose that no longer describes the tracked files.

## Outcome criteria

- C1: A fresh agent can locate a subsystem and its fastest relevant test, identify checks before handover and stop at the right review boundary. Aim for roughly half the starting 17,608 bytes while preserving essential instructions.
- C2: Keep the configured tracker workflow, verification, mutation and publication safeguards. Detailed procedures are accessible in one step by role. Re-running the pinned generator in an isolated checkout reproduces the short entry point.
- C3: The adapter restoration regression checks current commands and tracked-file behaviour without prescribing explanatory prose. Include a short rule for current-state documentation.

## Work to do

- Use supported generator configuration and short project instructions. Place necessary detail in the contributor guide, preserve critical guards and address the existing documentation-contract regression about restoring generated adapters.

## Out of scope

- Changing the tracker dependency or workflow, weakening acceptance or publication checks, touching local user settings or other projects.

## Verification

- Check clean generation twice, links, tracked outputs and missing or incorrect commands. Run affected process and documentation tests and probe committed changes. Measure size and supply answers for the three navigation examples. The owner reserved the full run for the assembled branch.
