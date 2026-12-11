# PB-500 · Verify driver roles across new launches, recovery and CLI help

- **Scope:** [CLI](../../reference/03-cli.md) and [drivers](../../reference/05-drivers.md)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Previous order:** 10
- **Taken:** 2026-12-12

## Context

The help lists the drivers for teamlead, managed root and reporter separately from the launch checks. A change to a driver can leave the help and the launch contract in disagreement. New and retained sessions also reach the store at different points.

## Outcome criteria

- C1: The six launch roles have independent expectations for all four shipped drivers. Removing a required capability or operation causes a refusal, and help reflects the available operations. Resume and reporter questions have separate checks.
- C2: The CLI and library use the same selection and preserve the recorded driver on reuse. A denied choice leaves an unfinished journal and all grants untouched. An accepted launch rechecks the participant after recovery.
- C3: The combined tree retains the protections for historical records, native admission, reporter isolation and Stop. Repeating the contract with a different driver ID needs no change to the decisions under test.
- C4: The installed package, test selectors, integration checks and documentation agree. Evidence separates local fixtures, native binaries with a local provider, skipped checks and product delivery.

## Work to do

- Integrate the launch and driver changes, update the consumers of selection and remove duplicate role lists from help. Exercise the combined paths with independent expectations and verify the checks on the assembled tree.

## Out of scope

- Publication, changing installed profiles, granting unsupported roles or extending provider ratings without evidence.

## Verification

- Run the launch, runner, service and lifecycle checks with the integration preflight. Mutate the operations used by role admission, verify the failure and restoration, then run the complete suite and repository gates. Record changes in test volume including support code and compare the cold and repeated runs.
