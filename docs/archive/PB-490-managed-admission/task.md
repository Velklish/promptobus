# PB-490 · Verify managed launch and grant activation through driver operations

- **Scope:** [Drivers](../../reference/05-drivers.md)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Previous order:** 10
- **Taken:** 2026-12-12

## Context

Managed launches share a grant lifecycle, but hook defaults and identity fallbacks can obscure which driver established access. Keep the driver responsible for native evidence and the service responsible for the exact launch and its grants.

## Outcome criteria

- C1: Preparation preserves foreign files and preview has no write effects.
- C2: Pending grants cannot execute tools. Hook and API starts use only the declared proof and identity field.
- C3: A refused final admission revokes this attempt. A stale record or another generation cannot activate its grant.

## Work to do

- Separate native preparation and hook mechanics from shared checks.
- Exercise managed launch, refusal, cleanup and HTTP binding on isolated fixtures.

## Out of scope

- Selection policy, role changes, stop, lead and report.

## Verification

- Run focused preparation and managed service tests, probe a broken identity check and verify restoration.
