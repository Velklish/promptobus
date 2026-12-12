# ADR-008: A Codex participant runs in an isolated home, and a reviewer works in a trusted directory of its own

**Status:** Accepted
**Date:** 2026-09-11
**Deciders:** Repository owner.

## Context

A Codex participant that runs in the owner's `~/.codex` sees the owner's personal MCP servers, writes `[projects]` trust records into a file that outlives the session, and can have its config load killed by a field-wise merge of two transports under one server name. An MCP child can lack a session variable, while a shell can inherit an ancestor’s `CODEX_HOME`.

A reviewer has a second problem. Trusting the tree under review would let that tree's project layer into the session that is judging it.

The skills under `~/.agents/skills` are the workspace canon, addressed to the participant on purpose. The owner accepted that root as the boundary of this isolation. Replacing `HOME` was rejected because it also changes git and SSH.

## Decision

**Participant home.** One `CODEX_HOME` per participant, built before the lift and removed with the session. It is a directory under `$TMPDIR` at mode 0700, named by task and address. At lift, its `config.toml` holds the mechanism's `[mcp_servers]` entries and `[features] apps = false`; admitted roles also get the trust record for their own directory. Keep [credential snapshots and hook copies](../reference/05-drivers.md#codex-the-phrases-a-participant-is-addressed-by) local to the participant. Disabling apps excludes the built-in `codex_apps` server and its account writes. The participant path reads the owner's home only for credential snapshots and never writes there. `sessionEnv` drops an inherited `CODEX_HOME` from the base environment and then honours the one the lift names, so an ancestor's value can never put a participant back in the owner's home. The availability probe, which runs before any participant exists, is pointed at the owner's home deliberately: the account whose limit it reads is the one every participant home will copy.

**Authentication.** The holder keeps its original access-only snapshot. A changed owner
sign-in/access snapshot refuses further model input and requires a fresh lift, including
for the same account. The refusal persists until the holder ends; restoring old bytes
does not clear it. A supported lift starts a new app-server from fresh access-only
credentials after the existing Stop and launch guards pass. Public `account/read(false)`
is not a cache-reload contract. See [participant authentication](../reference/05-drivers.md#codex-participant-authentication)
for expiry checks and fresh access requirements.

<!-- quote:../reference/05-drivers.md -->
A changed owner sign-in/access snapshot requires a fresh lift before another model turn.
<!-- /quote -->

**MCP configuration.** The entries live in the home's `config.toml`, and `thread/start` omits `config.mcp_servers` to avoid merging two transport definitions for the same key. The key prefix stays, because the tool name the model sees is derived from the config key. See the [holder configuration](../reference/03-cli.md#the-codex-holder) for role-specific overrides.

**Trust.** The trust record names the participant's own working directory, by its realpath. An unresolved alias can disable the project layer. For a worker that effect is the point: the repository is already executing in that session, and the isolated home keeps its project layer away from the owner's set. A reviewer's working directory is the sandbox below, not the tree under review.

**Skills.** The worker's worktree gets a copy of the workspace `.codex/skills` canon, plus a self-ignoring `.gitignore` inside `.codex/` so the copy stays out of the worker's diff and goes away with the worktree at `done`. Codex reads a project's `.codex/skills` always, trusted or not, so the copy alone is enough. A reviewer's copy lands in the sandbox below.

**Reviewer directory.** A Codex reviewer's working directory is `<participant settings path without .settings.json>.codex-sandbox` — beside the other participant files in the task store. Deterministic rather than `mkdtemp`, for the reason the Cursor sandbox and the participant home are: `prepare` writes and launches nothing, and `--dry-run` must print the path a real lift will use. The tree under review is attached through `addDirs`, which the driver hands to `thread/start` as `runtimeWorkspaceRoots`. Approval containment reads the session record's `cwd` and `addDirs`, so the containment roots follow the directory without a second decision. `done` sweeps the directory with the rest of the participant's files: it matches them by the address stem and asks no driver.

**Reviewer trust.** Trust the sandbox realpath. The reviewed repository is read through `addDirs` and is never trusted. Trust permits the sandbox's own project configuration and agents. The lift does not supply `.codex/config.toml` or `.codex/agents` there. It writes `.codex/.gitignore` and, when `guardCommand` is set, `.codex/hooks.json` in the sandbox. It also copies available skills and writes selected context files.

**Reviewer record.** The driver writes the sandbox trust record to the participant's disposable `CODEX_HOME/config.toml`. The owner's `~/.codex/config.toml` stays untouched.

## Consequences

- A Codex participant does not see the owner's personal MCP servers. The reviewer's mechanical deny covers every server the participant has — on codex-cli 0.156.1 only with `apps` off, since the binary's built-in `codex_apps` server is otherwise one more.
- The participant path does not write the owner's `~/.codex`. The availability probe of the routing gate still starts `codex app-server --stdio` in the owner's home before any participant exists, and `initialize` loads that home's configuration, so the marketplace snapshot refresh is not something the isolation removes.
- When the owner has `auth.json`, a copy sits on disk at mode 0600 for the life of the session. Use `stop` before `done` for a native Codex participant. Cleanup removes the disposable home on confirmed exit or a failed lift. Unknown liveness leaves cleanup pending. The removal guard only ever removes a direct child of the homes root.
- The home lives in `$TMPDIR`. A long-lived participant is exposed to the system's temporary-file reaping.
- A worker's repository can put MCP servers and exec policies into its own participant session through its `.codex/config.toml`. The global `--dangerously-bypass-hook-trust` flag alone cannot establish app-server trust. Trust is the `thread/start` override `bypass_hook_trust`. SessionStart runs for a worker from the participant home when its worktree is linked, otherwise from its own `.codex/hooks.json`; a reviewer uses the sandbox's `.codex/hooks.json`.
- The session rollout an operator may want to read is inside the participant home and goes away with it. `phrases.logs` names that home rather than `~/.codex`.
- A repository that tracks `.codex/skills` of its own would have it overwritten by the copy. `spawn` warns before the first write about any path Git already tracks under a directory the driver's launch files claim.
- A Codex reviewer reads the workspace skills canon. The reviewed tree gains no file from a reviewer lift. `review` prints `reviewer home: <path>` on a real lift as well as in `--dry-run`, because the `started in <repo>` line names the repository under review, which is not the session's working directory.
- `copyLaunchTree` replaces only `<sandbox>/.codex/skills`. Other sandbox files survive a skills refresh. A reviewer is `read-only` and cannot approve mutations. Keep the task store private and outside worker writable roots. Revisit the trust boundary if that isolation changes.
- Future changes to the home's contents must move together: `codexHomeConfig`, the narrow TOML writer beside it, [03-cli § Spawn](../reference/03-cli.md#spawn) and [§ The Codex holder](../reference/03-cli.md#the-codex-holder), and this ADR. The writer's vocabulary is strings, string arrays and one level of string-valued table. Future changes to what a reviewer's directory holds must move together: the driver's `reviewSandbox` and `prepare`, the trust record in its `spawn`, [03-cli § Review](../reference/03-cli.md#review), and this file.

## Current resolution

The sandbox can load project skills without a Git repository. The participant
home disables Apps to exclude the built-in server. Check [hook sources and
completion](../guides/hooks-and-trust.md#a-participants-hooks-are-not-the-workspaces)
independently of skill discovery.

For `mcpServer/elicitation/request`, the holder accepts only a tool-call
approval for a server configured in the participant home. An external
`environmentId` or any other elicitation is declined. See [the Codex holder](../reference/03-cli.md#the-codex-holder).
