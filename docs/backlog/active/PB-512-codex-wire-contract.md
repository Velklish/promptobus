# PB-512 · Check the Codex operations Promptobus uses without versioned schema snapshots

- **Scope:** [Codex driver](../../reference/05-drivers.md) and [contributing](../../guides/contributing.md)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Previous order:** 20
- **Taken:** 2026-12-12

## Context

The schema gate compares the generated Codex protocol with a stored copy after checking the operations the driver uses. Unrelated compatible changes can break the comparison and require another versioned capture.

## Outcome criteria

- C1: An installed Codex CLI generates its schema into a temporary directory. A compatible change of version, description, ordering or optional fields requires no tracked edits.
- C2: An incompatible request, response, event, registration scope or approval operation fails with the affected method or field. A generator failure cannot be reported as a successful comparison.
- C3: Offline tests verify the driver with small, stable examples. A missing executable is reported separately. No versioned schema archive or manual provenance bump is required for a compatible client.

## Work to do

- Keep independent examples of the wire behavior that Promptobus needs. Remove obsolete schema copies, generation commands and dependencies on release labels. Document how to respond to a real contract change.

## Out of scope

- Granting new capabilities, storing account details or changing the installed client.

## Verification

- Compare compatible and incompatible examples with the installed generator and available historical inputs. Run offline, error and cleanup cases, mutation probes, package checks and the repository gates.
