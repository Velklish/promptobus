# Roadmap

User needs determine priorities and scope. Run `npx --no-install backslop status` for task status.

## Goals

1. **Host-neutral bus.** A third party runs the CLI and embeds the library without another product's layout. The host contract in [adr-002-standalone-host-contract.md](adr/adr-002-standalone-host-contract.md) is the boundary. Evidence: `src/host.ts`, `src/standalone.ts`.
2. **Four harnesses in one CLI.** Claude Code (`claude`), Cursor (`cursor`), Codex (`codex`), and OpenCode (`opencode`) share the same task store and MCP tools. The registry is `REGISTRY` in `lib/drivers.ts`; role and hook support still differ by driver ([driver reference](reference/05-drivers.md)).
3. **Project-level hook installer.** A person opts in with `promptobus install --harnesses …`. npm `postinstall` does not edit harness files. Evidence: `promptobus help` lists `install` and `uninstall`; their flags are in [guides/install.md](guides/install.md).
4. **Native model selection.** The CLI uses confirmed outcomes for eligible models and reports gaps. Explicit selections bind the launch. See [ADR-005](adr/adr-005-local-evidence-for-native-model-selection.md).
5. **English throughout.** Use English for runtime output, scripts, tests, documentation and packaged files. CI runs `npm run audit` on tracked text and the packed tarball. The audit accepts Cyrillic only in the snapshots it names, such as `src/protocol.ts`'s Cyrillic-to-Latin transliteration table, and in test inputs a file marks with their reason.
6. **Subscription limits.** The [routing guide](guides/model-routing.md) covers account permissions, available windows and comparison of consumption through acceptance.

## Design proposals

Each proposal needs a separate implementation assignment.

- [Managed participant launch](roadmap/managed-participant-launch-design.md) — approved design for a single operation that owns worker and new reviewer launch failures.
- [BB participant transitions](roadmap/bb-participant-transition-design.md) — proposed interface for Stop, resume, fresh phase and archive. The owner approved the order of corrections. Interface review is pending.
- [Review dispatch](roadmap/review-dispatch-proposal.md) — approved BB design for starting an independent review while the orchestrator is busy. The [verification budget](roadmap/review-dispatch-proposal.md#verification-budget-for-a-future-implementation) separates synthetic scenarios from a live pilot.

## Prioritisation principle

The queue is ordered by cost label: `critical` first, then `major`, then `minor`. Within a label, a live break or a missing command that a published guide already names comes first. Owner requests next. The backlog order field is the queue, not this list.
