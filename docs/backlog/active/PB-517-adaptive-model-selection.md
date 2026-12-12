# PB-517 · Choose native models from confirmed local outcomes

- **Scope:** [Model selection](../../guides/model-routing.md)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Previous order:** 20
- **Taken:** 2026-12-12

## Context

The native selector depends on hand-rated model and effort rows. A result message can report failure, so delivery alone cannot establish work quality. The owner wants the native CLI to learn locally from actual work while BB continues to select explicitly.

## Outcome criteria

- C1: Replace mandatory strategies, numeric quality floors, hand-maintained ratings and weights with one automatic native choice. Support explicit preferences for reliability, speed or saving allowance. Explain obsolete configuration and flags without editing user files. Maintain the hard constraints of explicit choices, tool and role support, availability, account limits, concurrency and billing.
- C2: Discover candidates without requiring a shipped score for each new model. Respect available efforts. Without evidence use the eligible covered client default or a one-time initial choice if ambiguous. Offer a newly available eligible model first alongside a proven alternative. Remember a refusal, avoid repeat offers from reordered or temporarily missing inventory and never run an unsolicited experiment.
- C3: Learn from Promptobus and individually enabled local Codex CLI, BB, Cursor, OpenCode and Claude Code sources. Import recent structured metadata incrementally during CLI use, without a daemon or content analysis. Deduplicate observations, isolate subscription usage, keep opaque project identity, allow clearing data and prefer newer evidence within a 90-day window.
- C4: Distinguish acceptance on first attempt, accepted corrections, rejection on merit and unknown outcomes. Only a linked decision or explicit feedback establishes quality. Allow corrections. Attribute each attempt to its actual performer, and judge reviews independently. Aggregate time and spend through acceptance without fabricating missing or concurrent costs.
- C5: Prioritise reliability, compare by role and optional complexity and favour sufficient local project evidence over broader user history. Explain the decision and missing data. Demonstrate a change in choice after repeated evidence, without changes to configuration or model tables.

## Work to do

- Implement the complete native path including discovery, collection, selection, feedback and explanations. Update contracts, tests, skills, glossary and the existing model selection decision. Exercise host and direct CLI use. Provide consumer migration notes separately.

## Out of scope

- Automatic selection in BB, collecting personal histories on the development machine, text inference, paid trials, network export of learned data, rewriting old configuration or editing external consumers.

## Verification

- Check all five working readers against isolated representative inputs including missing fields, duplicates and generation changes. Prove selection reversal, recency, correction, erasure, hard constraints, decline/default behaviour and privacy. Probe committed changes. Report the exact reach of fixture evidence. The owner reserved the full run for the assembled branch.
