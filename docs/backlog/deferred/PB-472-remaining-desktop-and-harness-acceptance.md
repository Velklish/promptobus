# PB-472 · Complete the remaining Desktop and harness acceptance checks

- **Scope:** [Desktop observation and idle wake](../../reference/03-cli.md#desktop-observation-and-idle-wake), [Shared service](../../reference/03-cli.md#shared-service), [Codex driver](../../reference/05-drivers.md#codex--codex-harness-driver--the-third-production-bus-driver), [Task admission](../../reference/01-overview.md#join--entering-a-task-hand-over-the-contact-point-and-lift-a-listener)
- **Created:** 2026-11-30
- **Dependencies:** none
- **Cost:** major

## Context

The owner consolidated the remaining acceptance work from [PB-316](../../archive/LOG.md#pb-316), [PB-244](../../archive/LOG.md#pb-244), [PB-416](../../archive/LOG.md#pb-416), and [PB-265.2](../../archive/LOG.md#pb-265.2). Their archived definitions and results preserve the original scope and evidence. Each item below can resume when its own prerequisite is available.

## Evidence

- **PB-316.** The candidate `4dfe5f936cdc1838ee78fed7c4181faf81a1526e` verified scoped journal export and preserved the managed owner and unread set offline. Desktop `26.1120.50957` returned `Failed to create project` for both the temporary fixture and an isolated Git repository in a regular user directory. The reason remains unknown. The bundled app-server `0.171.0-alpha.13.2` created and listed a synthetic local project with a fresh home and outbound network denied, exit 0. Neither UI criterion ran.
- **PB-244.** Candidate `a8a6afe436b1f8db8afef541c532f111a199e20b` passed the ordinary worker and reviewer runs, both outside-workspace controls, and reviewer write denial with installed Codex `0.172.0` and capture `0.170.0`. A same-name MCP entry in an active trusted project can still affect the first worker connection. That source differs from the personal MCP sources covered by the passing control.
- **PB-416.** [PB-416.5](../../archive/LOG.md#pb-416.5) qualified the shared process and Codex workflows within its recorded limits. Candidate `ba88e9f7a2c52b938fde1cd759550174b7795a55` has the migration changes. Installed Cursor CLI, Desktop and SDK investigations found no supported way to load the same existing manual chat and bind a scoped HTTP observer to it. The stdio cutover was held.
- **PB-265.2.** The current `join` guard already checks task membership. Existing defensive checks passed 291/291 across six files. Evidence from the supported authenticated interface for the precise refusal remains outstanding. No vulnerability or live failure was confirmed.

## Work to do

- **Desktop.** Get a disposable local chat attached to the isolated test folder. Verify during one active response that worker status, a human decision question, a result and a failure or state change are visible and match the source message IDs. Check order, duplicates, continuation and observation failures. Verify the same journal owner and unread set before and after, with an unrelated active root excluded. After the chat goes idle, record the outcome of a separate 60-second wake measurement in that same chat and document the supported behavior.
- **Codex trusted project MCP.** Establish a supported way to detect or prevent an active trusted-project collision before the first conflicting handshake while preserving project trust, unrelated MCP entries and settings. Qualify ordinary worker and reviewer lifts, canonical skills and MCP content, reviewer write denial, and the unchanged personal set outside the workspace. Record the installed Codex and consumed capture versions separately.
- **Shared MCP cutover.** Establish a supported same-chat Cursor route with scoped credential attachment and reconnect, or obtain an explicit owner decision on a different migration contract. Verify list-tools, task visibility and mailbox copy with unchanged unread state and existing rights. Complete the remaining PB-416 integration criteria and validate the HTTP migration and old entrypoint instructions before cutover.
- **Task admission.** Obtain independently authorized defensive evidence that the supported authenticated `join` interface enforces existing task membership and that the refusal preserves contact point, watcher and task state. Keep a successful ordinary join as its control. If that evidence is unavailable, keep the criterion open.

## Out of scope

- Changes to the approved harness permissions, access to personal chat data, and publication.

## Verification

- For each item record the exact package or commit, runtime versions, command or UI action, exits, counts, skipped checks and limits. Carry forward successful measurements on their recorded revisions and repeat checks whose source or runtime changes.
- Run the repository gates and independent review on any implementation changes before acceptance. Record each of the four dispositions individually.

## Deferred

- **Deferred:** 2026-11-30
- **Reason:** The owner paused qualification and consolidated it here. Desktop project creation failed locally. Trusted-project MCP handling, Cursor migration and authenticated admission evidence have separate unresolved prerequisites.
- **Return condition:** Resume Desktop when an isolated local chat can open. Resume Codex collision work when a supported trust-preserving route is available. Resume Cursor cutover when same-chat scoped HTTP attachment is available or a different migration contract is approved. Resume admission verification when suitable independent authorized evidence is available.
