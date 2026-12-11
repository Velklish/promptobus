# PB-488 · Verify managed root launch and same-session resume through driver operations

- **Scope:** [Managed root launch](../../reference/README.md)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Taken:** 2026-12-12

## Context

The managed root currently selects one client by name. A resume must continue the recorded conversation even when the host changes its defaults.

## Outcome criteria

- C1: Only drivers with verified root operations can own a managed root. Participant roles do not grant root access.
- C2: Preview preserves the journal and history. Resume rejects conflicting owners, stores, generations and live attempts without selecting another client.
- C3: Publication requires evidence for this attempt. A failed or interrupted launch cannot replace an unrelated owner.

## Work to do

- Separate native evidence and permission checks from lease, reservation and publication.
- Exercise the contract with a second identity and document unsupported paths.

## Out of scope

- Paid sessions, host selection policy and changes to standalone owners.

## Verification

- Run targeted lead, generation and rollback tests and mutate the generation check.
