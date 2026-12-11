# PB-486 · Verify a new driver across the managed service lifecycle

- **Scope:** [Managed HTTP and native admission](../../reference/05-drivers.md#managed-http-and-native-admission), [reservation observation and retirement](../../reference/05-drivers.md#reservation-observation-and-retirement), [shared service](../../reference/03-cli.md#shared-service)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Previous order:** 10
- **Taken:** 2026-12-12

## Context

The HTTP test in `test/managed-harness-http.test.mjs` derives a driver from Claude and changes the registry in the same process as the service. In a normal launch `lib/service-client.ts` starts a separate process. The role tests in `test/managed-role-launch.test.mjs` cover an invalid binding. Neither case shows that an independent driver can keep its own identity through a service restart and a later use of the same address.

## Outcome criteria

- C1: Two new driver IDs run the same worker scenario without inheriting a built-in driver. Adding the second ID changes only registration and test data. Reversing registration order preserves explicit selection and effects.
- C2: With and without a reserved launch ID, access starts inactive. A bound worker reads the expected task and address through MCP in a separate service process. A replacement service with a different PID returns fresh data for that worker.
- C3: Missing registration in the service prevents tool execution and fallback. An independent request with an invalid identity cannot perform the action even when the binding was accepted.
- C4: A reviewer has write restrictions. Removing each required denial capability in isolation prevents launch and access without disturbing the worker or its messages.
- C5: Delivery reaches only the selected mailbox. An unconfirmed Stop prevents address reuse. After confirmed Stop a new attempt owns the address and late proof for the old attempt cannot retire it or revoke its access.
- C6: Cleanup accounts for every process and temporary resource owned by the test. The shipped package has no new test hook or driver-specific exception.

## Work to do

- Record the first failure or success against the original implementation. Use an isolated package and the normal Host path. Keep the existing checks until their guarantees have an equivalent replacement.
- Fix only a demonstrated break in the common path. Document any changed contract and add a focused regression check.

## Out of scope

- Changing the default selection policy, expanding roles on real clients, changing providers, moving the wider test suite, publishing a release or running live sessions.

## Verification

- Compare the original and candidate runs with a fresh time ledger, the same pool width and a full count of test support. Record skips and separate the cost of new coverage.
- Run the pilot through the project runner. After committing, use `npm run probe` to show the checks reject a broken operation and a false success. Verify restoration and run `node scripts/integration-preflight.mjs -- npx --no-install backslop gates --require-clean --keep-going --base bfdd3a9f29b6c387e05292ad2406defcc839162d`.
