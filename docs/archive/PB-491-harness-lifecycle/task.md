# PB-491 · Dispatch native observation and Stop through the recorded driver

- **Scope:** [Driver contract](../../reference/05-drivers.md#the-driver-contract)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Previous order:** 10
- **Taken:** 2026-12-12

## Context

Stop selects special cases by driver identity. A polling driver can omit wake registration, yet guard and contact handover call it unconditionally.

## Outcome criteria

- C1: Polling without wake registration preserves guard and subsequent handovers. Push still requires registration.
- C2: Stop dispatches through the recorded driver. Unknown evidence, changed generations and deferred requests cannot confirm completion.
- C3: Recovery preserves native proof checks, including refused reviews and unstarted reservations. Abandon cannot manufacture a receipt.

## Work to do

- Separate driver observations and actions from shared transition checks. Exercise positive and negative paths.

## Out of scope

- Role admission, real account sessions and release.

## Verification

- Run selected guard, supervisor, Stop and recovery tests through integration preflight. Mutate the committed dispatch and verify restoration.
