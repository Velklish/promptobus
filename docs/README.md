# promptobus documentation

The canonical project documentation. For current work, use `npx --no-install backslop status`; for project direction, see [ROADMAP.md](ROADMAP.md); for why the system is arranged this way, see the ADRs in the table below.

| Document | Topic | Status |
|---|---|---|
| [../README.md](../README.md) | What Promptobus is, why it exists, install, first commands | Living |
| [guides/install.md](guides/install.md) | Package install and `promptobus install --harnesses …` | Living |
| [guides/hooks-and-trust.md](guides/hooks-and-trust.md) | Hooks, trust, and troubleshooting for Claude Code, Cursor, and Codex | Living |
| [guides/model-routing.md](guides/model-routing.md) | The model catalog, the overlay layers, and the file a person copies | Living |
| [guides/contributing.md](guides/contributing.md) | Contribution workflow through backslop | Living |
| [guides/releasing.md](guides/releasing.md) | How a release is cut, including the technical-writer pass | Living |
| [guides/bb-plugins.md](guides/bb-plugins.md) | Install, update and qualify the BB plugin release collection | Living |
| [reference/](reference/README.md) | Subsystem reference: how the current code works | Living |
| [reference/reporter-channel.md](reference/reporter-channel.md) | Human questions to the retained read-only Codex reporter | Living |
| [GLOSSARY.md](GLOSSARY.md) | Normative terminology: one concept, one name | Living |
| [ROADMAP.md](ROADMAP.md) | Direction and goals; tasks are in the backlog | Living |
| `backlog/` | Task tracker: one file per task, status is the directory, summary is `npx --no-install backslop status` | Living |
| `archive/` | Closed tasks: one `LOG.md` journal line each, the body in history; a task not yet folded keeps its definition and result in separate files. The first 312 journal entries, ending at task 249, are in number order; each names the last commit touching the task directory and uses the fold date if `result.md` had no closing date | Living |
| [adr/adr-001-process.md](adr/adr-001-process.md) | Tasks and decisions are managed with backslop | Accepted |
| [adr/adr-002-standalone-host-contract.md](adr/adr-002-standalone-host-contract.md) | The bus does not know the workspace; the caller passes a host | Accepted |
| [adr/adr-005-ten-point-scale-absolute-bands-calibrate.md](adr/adr-005-ten-point-scale-absolute-bands-calibrate.md) | Model routing: five strategies including balance, subscription windows, and ratings on a 1–10 absolute scale with local calibration | Accepted |
| [adr/adr-006-guard-hook-ownership-by-command-signature.md](adr/adr-006-guard-hook-ownership-by-command-signature.md) | Guard hook ownership by rendered command signature; no committed manifest | Accepted |
| [adr/adr-008-codex-reviewer-working-directory.md](adr/adr-008-codex-reviewer-working-directory.md) | A Codex participant runs in an isolated `CODEX_HOME`; a reviewer works in a mechanism-owned directory trusted by realpath, and the tree under review is never trusted | Accepted |
| [adr/adr-009-reviewer-resolves-no-discrepancy.md](adr/adr-009-reviewer-resolves-no-discrepancy.md) | A reviewer is given no second immovable artefact: a snapshot-versus-tree discrepancy is handed to the orchestrator unresolved, with the verification command already in the report | Accepted |
| [adr/adr-012-stopping-one-participant-is-a-verb-of-its-own.md](adr/adr-012-stopping-one-participant-is-a-verb-of-its-own.md) | Stopping one participant is a verb of its own — `promptobus stop <address>` — and not a flag on `done` or `dismiss`; an artefact written at birth is erased by nothing but the mechanism that wrote it | Accepted |
| [adr/adr-017-the-owner-gate-is-a-positive-proof.md](adr/adr-017-the-owner-gate-is-a-positive-proof.md) | `promptobus sweep` cleans up after one accepted piece; the owner gate of `done`, `stop` and `dismiss` grants the right only by positive proof | Accepted |
| [adr/adr-018-the-bus-leases-the-machine-for-measurements.md](adr/adr-018-the-bus-leases-the-machine-for-measurements.md) | Optional FIFO/keyed leases coordinate named conflicts and controlled measurements; independent ordinary suites and gates use isolated resources without a global queue, and delayed execution revalidates current authority | Accepted |
| [adr/adr-019-session-address-per-task-lands.md](adr/adr-019-session-address-per-task-lands.md) | Session identity is a driver member, the address is per task, and a positive binding gates the registered send command | Accepted |
| [adr/adr-020-role-registry-and-declared-pipeline.md](adr/adr-020-role-registry-and-declared-pipeline.md) | Roles and steps come from one registry; the delivery pipeline is declared in `promptobus.json` as one owner step and ordered gate steps of three kinds, lifted by name on a machine precondition | Accepted |
| [adr/adr-021-task-tree-and-governance-routes.md](adr/adr-021-task-tree-and-governance-routes.md) | A task tree of two levels: a root task, child tasks owned by teamleads holding two addresses, a closed route table, peers by explicit link, teamlead and reporter at the install root on Claude Code first | Accepted |
| [adr/adr-022-user-addressee-and-orchestrator-debt.md](adr/adr-022-user-addressee-and-orchestrator-debt.md) | The person is the address `user`, asks by `promptobus ask` from a terminal, and the orchestrator owes that question an answer; a model-free digest and a read-only reporter beside it | Accepted |
| [adr/adr-023-install-owns-process-skills.md](adr/adr-023-install-owns-process-skills.md) | `promptobus install` lays out the package's process skills into each harness's project skill location and owns them: drift is a `--check` failure, `uninstall` removes owned files only | Accepted |
| [adr/adr-024-approver-acceptance-in-own-worktree.md](adr/adr-024-approver-acceptance-in-own-worktree.md) | The approver is the fourth addressed role, lifted on Claude Code, Cursor and Codex or explicitly on OpenCode after a reviewer result, and accepts in its own worktree; Cursor stays refused as a teamlead | Accepted |
| [adr/adr-025-foreign-project-hook-records.md](adr/adr-025-foreign-project-hook-records.md) | A participant lift keeps the project hook records its repository trusts in `promptobus.json`: which records, Codex accepting in place, Cursor merging under `skip-worktree` | Accepted |
| [adr/adr-026-teamlead-one-mailbox.md](adr/adr-026-teamlead-one-mailbox.md) | A child task names its root orchestrator `root:<root slug>`, a record no session sends as; a child send to it reaches the root as the bound `teamlead:<slug>` | Accepted |
| [adr/adr-027-host-integration-entry-point.md](adr/adr-027-host-integration-entry-point.md) | A host that embeds the bus reads its printed values, driver declarations, install plan, routing report and installed version from one entry point, `promptobus/integration`; the `exports` map is the whole supported surface, and a removed name or a reshaped return is a contract change | Accepted |
| [adr/adr-028-participant-mailbox.md](adr/adr-028-participant-mailbox.md) | A participant owns one mailbox: the slots of its task addresses read, counted and knocked as one, keyed by the address its lift bound; root and sibling mail to a teamlead land in its root slot with their senders kept while one session holds both its records; a relift drops the dead session's contact point, and a Claude Code participant bound before launch binds its own id at its handshake through a session-record pointer; the routing policy, enumerated, is the contact list each participant is given and the send door enforces | Accepted |
| [adr/adr-029-bb-constrained-codex-reviewer.md](adr/adr-029-bb-constrained-codex-reviewer.md) | BB review runs through a constrained Codex provider with verified read-only execution and an explicit tool allowlist | Accepted |
| [adr/adr-030-bb-authoritative-participants.md](adr/adr-030-bb-authoritative-participants.md) | BB participants are authenticated from plugin-owned bindings; the host bus engine remains canonical | Accepted |
| [adr/adr-031-bb-environment-lifecycle.md](adr/adr-031-bb-environment-lifecycle.md) | BB owns participant environments; the stable coordinator retains unaccepted snapshots before archive | Accepted |
| [adr/adr-032-bb-wake-recovery.md](adr/adr-032-bb-wake-recovery.md) | BB wake hints use durable replay and bounded continuation; plugin Stop persists pause independently of SDK state | Accepted |
| [adr/adr-033-bb-provider-routing.md](adr/adr-033-bb-provider-routing.md) | BB keeps provider/model/reasoning and scoped quota explicit; native routing and defaults retain their contract | Accepted |
| [adr/adr-034-bb-host-context-delivery.md](adr/adr-034-bb-host-context-delivery.md) | BB delivers full selected Host rules/skills and authenticated canonical calls through a consumer-owned Host adapter | Accepted |
| [adr/adr-035-bb-role-workflow-support.md](adr/adr-035-bb-role-workflow-support.md) | BB keeps predecessor admission factual and binds explicit owner acceptance to independent current-source review and passing evidence | Accepted |
| [adr/adr-036-live-run-owned-cleanup.md](adr/adr-036-live-run-owned-cleanup.md) | Live E2E abort cleanup proves its exact session and process lifecycle before deleting the stand; participant live runs have fresh task identities | Accepted |
| [adr/adr-037-bb-current-control-authority.md](adr/adr-037-bb-current-control-authority.md) | BB admissions recheck owner-published current control through an immutable reference; revisioned updates and terminal token records preserve revocation | Accepted |
| [adr/adr-038-durable-message-order.md](adr/adr-038-durable-message-order.md) | Store-local logical message IDs and causal assignment boundaries establish current results; unread membership preserves wake coverage across delayed fan-out | Accepted |
| [adr/adr-039-terminal-send-barrier.md](adr/adr-039-terminal-send-barrier.md) | Task close fences new intent publication; committed fan-out and already-public artifacts remain recoverable | Accepted |
| [adr/adr-040-shared-workspace-service.md](adr/adr-040-shared-workspace-service.md) | One authenticated process per canonical workspace/store serves isolated HTTP MCP clients and task wardens; a launcher starts it and idle exit respects client/work lifetime | Accepted |
| [adr/adr-041-bb-plugin-release-collection.md](adr/adr-041-bb-plugin-release-collection.md) | Versioned BB plugin release collection | Accepted |
| [adr/adr-042-codex-generated-system-skills-reference.md](adr/adr-042-codex-generated-system-skills-reference.md) | Verify and preserve generated Codex system skills against a fresh no-model reference from the admitted executable | Accepted |
| [adr/adr-043-native-session-timelines.md](adr/adr-043-native-session-timelines.md) | Publish native Codex and OpenCode history through the standard read-only BB timeline | Accepted |
| [adr/adr-044-native-driver-operations.md](adr/adr-044-native-driver-operations.md) | Select eligible drivers and retain the original session identity for recovery | Accepted |

## Cross-cutting principles

1. **An undocumented change is incomplete.** Update the reference, subsystem README, and CHANGELOG in the same pass as the code.
2. **The ADR directory holds current decisions only.** A new decision on a question already decided rewrites that question's ADR, keeping its number and the rationale that still holds. A record that no longer governs anything is deleted; its text stays in Git history.
3. **Use only terms from the glossary.** If a required name is missing, propose it rather than silently inventing it.
4. **Evidence is stronger than intuition.** Put a number, file path, or command output in task definitions, results, and ADRs; state unverified claims as hypotheses.

Create a new ADR with `npx --no-install backslop adr <slug>` and add a row to the table above: without the row, `npx --no-install backslop lint` fails.
