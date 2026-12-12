# ADR-027: The host integration entry point

**Status:** Accepted
**Date:** 2026-10-04
**Deciders:** the repository owner.

## Context

A product that embeds the bus needs more from the package than the protocol. It quotes values the CLI prints in its own help and documentation, reads the shipped drivers' vocabulary — effort levels, permission modes, the tools a read-only participant loses — renders the hook and skill install itself, diagnoses routing readiness, passes commands through to the package CLI, and checks the installed version against its pin.

Importing private modules by file URL couples the host to the package layout.
Package subpaths outside `exports` fail with `ERR_PACKAGE_PATH_NOT_EXPORTED`.
A copied command list would drift as the CLI evolves.

[ADR-002](adr-002-standalone-host-contract.md) decides how the bus learns the workspace: a host passed on every call. This record decides a different question: which part of the package a host may import.

## Decision

Use `promptobus/integration` (`lib/integration.js`, with types in `lib/integration.d.ts`). An explicit export list keeps internal modules movable. CLI text alone cannot supply the install plan, driver declarations or routing report as structured data.

- **The `exports` map is the supported surface.** Nothing under `lib/` or `dist/` is reachable except through one of its keys, and the package test holds a set of private paths unexported.
- **One focused entry point.** It holds the installed version, the values the CLI prints, the driver declarations, the install targets and plan, and the routing readiness report. A name already public elsewhere is not repeated: the bus server name stays `BUS_SERVER` of `./hooks`, and running a command stays `runPromptobus` of `./cli`, which also exports `COMMANDS`.
- **Compatibility is by name and shape.** Removing a name, or changing the shape of what a name returns, is a contract change and its changelog entry says so. Adding a field to a returned object is not.
- **Ownership is split.** The package owns the values, the driver declarations, the install targets, the install plan and the routing reading. The host owns what it decides: which harnesses and commands it offers, its workspace paths, its manifest, applying a plan, and the wording of a diagnosis for its users.
- **Driver declarations are data.** `DRIVER_DECLARATIONS` exposes one prototype-free map, `drivers`, with deep-frozen copies of each driver's `id`, `capabilities` and `options`. The host supplies the selected ID to `driverFor` or `checkWake`. This keeps the host's choice independent of registration order and prevents diagnostics from silently targeting another harness.
- **A host's tests and scripts that import internals stay unsupported.** Each such call site moves to a public name or a command, or stays bound to one release's file layout.

## Consequences

- A new need of an embedding product is met by a name added to this entry point, with its row in [02-host § The host integration entry point](../reference/02-host.md#the-host-integration-entry-point) and a verdict in the package test's consumer fixture, not by a new file URL.
- Internal modules can be moved and split freely while the entry point's names and shapes hold. The package test installs the packed tarball and exercises each name through public specifiers only.
- Removing or reshaping a name costs a contract-change entry and a repin in every embedding product.
- The entry point exports `recordReviewedWork` directly. The diagnostic imports for validation and cache access load only when `routingDiagnosis` is called.
