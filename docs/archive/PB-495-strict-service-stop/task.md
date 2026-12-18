# PB-495 · Wait for the standalone test service process to exit

- **Scope:** [Shared service](../../reference/03-cli.md#shared-service)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Previous order:** 20
- **Taken:** 2026-12-12

## Context

The standalone root suite waits for the discovery file to disappear after shutdown. The same suite reads that retained file after an earlier shutdown. The final wait ran to its five-second deadline even though the process had already exited.

## Outcome criteria

- C1: Cleanup waits for the physical exit of its own service. A retained discovery file alone cannot prolong the wait and uncertain liveness cannot pass as a confirmed exit.
- C2: All original assertions run without new skips, including client rotation and rejection of stale clients. Temporary directories and owned processes are accounted for on the failure path.

## Work to do

- Use the supported service stop operation, keep the shutdown deadline and verify the original process identity.

## Out of scope

- Changing the service protocol or running independent header checks concurrently.

## Verification

- Compare phase timings, process and cleanup evidence, and all 102 results. Probe a missed shutdown after commit and verify restoration.
