# PB-520 · Keep working documentation current and free of release history

- **Scope:** [Documentation](../../reference/README.md)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Previous order:** 50
- **Taken:** 2026-12-12

## Context

Working documents mix instructions with obsolete behaviour and repeated historical explanations. Several tests depend on exact prose. Readers need a current operational description with an authoritative home for each contract.

## Outcome criteria

- C1: Review all working documentation, subsystem guides, packaged skills, examples and active decisions. Remove release narratives, task citations, obsolete variants and duplicate contract descriptions. Keep setup and common examples usable independently. Preserve current requirements, format versions, constraints and rationale.
- C2: Review the root handover and evidence files by purpose. Retain needed fixtures with their consumers, move unique current facts to their proper home and remove unused historical reports after checking references. Preserve release history in the changelog and tracker history in the tracker.
- C3: Teach agents the current-state rule and guard clear violations. Enforce factual commands, parameters, links and agreements with code, allowing a wording change and valid current version information. Check the final documentation against the combined implementation.

## Work to do

- Inventory all relevant files, keep one canonical description per contract and perform a final currency pass on all five changes. Update tests and author guidance without duplicating generator-owned procedures.

## Out of scope

- Rewriting tracker history, altering externally generated templates, changing product behaviour or deleting data still required for an active check.

## Verification

- Exercise positive and negative examples, including accurate paraphrases and false facts. Check documentation links, release pins, packed content and affected test suites. Probe committed changes and show the inventory and net scope. The owner reserved the full run for the assembled branch.
