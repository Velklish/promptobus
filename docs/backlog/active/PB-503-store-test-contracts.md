# PB-503 · Separate journal transitions from concurrent writer tests

- **Scope:** [Journal and delivery](../../reference/README.md)
- **Created:** 2026-12-12
- **Dependencies:** none
- **Cost:** —
- **Taken:** 2026-12-12

## Context

The journal suite repeats task setup and mixes protocol assertions with process lifecycle handling. Several scripts report individual checks outside the Node test runner.

## Outcome criteria

- C1: Journal order, authorization, delivery, recovery and exact failure outcomes remain observable through the original file selectors.
- C2: Concurrent writers still run in independent processes with barriers and bounded waits.
- C3: The suite uses fewer lines including shared fixtures and reports failures by behavior.

## Work to do

- Share repeated setup and separate state assertions from process orchestration.
- Replace legacy verdict scripts with named Node tests.

## Out of scope

- Production code, runner selection, lifecycle and pipeline changes.

## Verification

- Compare selected files on the base and committed branch and probe each family with a broken invariant.
