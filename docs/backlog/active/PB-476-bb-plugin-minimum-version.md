# PB-476 · Declare only a minimum BB version for both Promptobus plugins

- **Scope:** [BB plugin delivery](../../guides/bb-plugins.md), [Host integrations](../../reference/02-host.md)
- **Created:** 2026-12-03
- **Dependencies:** none
- **Cost:** major
- **Previous order:** 10
- **Taken:** 2026-12-03

## Context

BB 0.51.0 reports both installed 0.2.2 plugins as incompatible because their `engines.bb` range excludes it. The source compatibility test currently expects that refusal. Installation diagnostics also compare the declared SDK range to an exact build SDK version: `bb plugin source promptobus --json` reports `>=0.6.157`, which `inspectInstallation` rejects when the build identity is `0.6.157`.

## Work to do

- Declare BB `>=0.50.1` for the adapter and the native panel, including their lockfiles and generated release manifests. Keep SDK and Node minimums, and keep the exact SDK pin for reproducible builds.
- Separate the supported SDK range from exact build provenance in installation diagnostics. Preserve checks for wrong releases, source identity and genuinely incompatible SDKs.
- Update the delivery guide, plugin documentation and changelog. Distinguish the declared minimum from the versions with measured loading evidence.

## Out of scope

- Production installation changes, push, publication, and live workflows using other agent providers or personal accounts.

## Verification

- Verify that both manifests and the generated collection accept 0.50.1 and later stable BB versions, reject versions below the floor, and retain the other prerequisites. Add an installation diagnostic control for an allowed newer SDK and an incompatible SDK.
- Run both plugin suites and build the collection. Load both plugins from that collection in an isolated BB 0.51.0 instance. Use the same candidate on BB 0.50.1 if that runtime is available; otherwise report that live check as not run and retain the semver coverage.
