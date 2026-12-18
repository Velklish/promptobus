# PB-494 · Share worker and reviewer launch checks and isolate repository fixtures

- **Scope:** [Spawn](../../reference/03-cli.md#spawn) and [Review](../../reference/03-cli.md#review)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Previous order:** 10
- **Taken:** 2026-12-12

## Context

Both launch suites compare the printed rules with a plan using a single file. They cannot detect a change that reorders the plan and both outputs together. Four reviewer fixtures separately build the same initial Git tree.

## Outcome criteria

- C1: Each role checks its public plan, preview and launch against two independently expected paths. The failure identifies the role, source and first different rule even when all outputs agree on the wrong order.
- C2: The tests observe role eligibility and refusal before launch, including the reported versions and absence of unintended state changes. They retain the different effects of worker and reviewer launches.
- C3: Each repository has independent files, refs and index. The combined test and support code is smaller and starts fewer processes with equivalent observable coverage.

## Work to do

- Share the launch assertions, preserve explicit harness selection and prepare the repeated Git setup only once.

## Out of scope

- Production policy changes or moving the test entry points.

## Verification

- Compare the two file selections with the original 555 checks, record direct process counts and test isolated damage to a copy. Reverse rules for one role with a mutation probe and check the diagnostic and restoration.
