# PB-473 · Enforce source quality, unused code and formatting checks

- **Scope:** [Verification gates](../../reference/README.md)
- **Created:** 2026-11-30
- **Dependencies:** none
- **Cost:** major
- **Taken:** 2026-11-30

## Context

TypeScript checks local declarations. The repository also needs to check JavaScript, follow usage across packages, and enforce one source format.

## Work to do

- Lint maintained JavaScript and TypeScript in the kernel, adapters, scripts, and tests, and check module, export, and dependency usage.
- Fix confirmed findings without a legacy allowlist. Preserve public entry points, host-loaded modules, and test inputs.
- Format maintained source in a separate review commit. Add mandatory local, Backslop, and CI commands.

## Out of scope

- TypeScript upgrades, changes to the public API, and formatting non-source assets.

## Verification

- Run all repository gates and both BB integration suites. Exercise the checks with an unused local, an unhandled promise, an unused file and export, and misformatted code.
- Verify that generated outputs do not affect the checks and that a second formatting check changes no files.
