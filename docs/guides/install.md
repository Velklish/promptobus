# Install

Two steps. The first puts the package on disk. The second writes project-level hooks. npm `postinstall` does not edit harness files.

## 1. Package

Node.js 26 or newer. Version 0.32.1 raises the minimum from Node.js 20; Node.js 20 and 22 are no longer supported.

Before installing or upgrading the package, writing configuration, or migrating existing state, run `node --version` and verify that its major version is at least 26. Select a supported Node runtime before continuing. This manual preflight precedes every configuration or migration step below.

From a clone:

```bash
npm install
npm run build
node bin/promptobus.js --version
```

It prints `promptobus` and the version in `package.json`.

As a local library dependency, pin the GitHub release tag (the package is not published on the npm registry):

```bash
npm install github:Velklish/promptobus#v0.39.0
```

For a global CLI on `PATH`, install the same release globally:

```bash
npm install -g github:Velklish/promptobus#v0.39.0
promptobus --version
```

The CLI entry is `bin/promptobus.js` (`package.json` `bin.promptobus`). The [release preparation step](releasing.md#release-commit) starts from a clean tree, updates both examples automatically, and checks that their pins agree with the candidate version.

## 2. Workspace file

Create `promptobus.json` at the workspace root:

```json
{
  "tools": ["claude", "cursor", "codex"]
}
```

`tools` is the spawn allow-list. Omit it or set `tools: []` to disable new launches. Without a routing decision or an explicit choice, a new launch requires exactly one eligible harness. `--harness` checks this list (`lib/spawn.js`). The standalone host walks up from the current directory to find the file, passing over a repository's own `promptobus.json` that holds only `generate`, `trustedHooks` or both ([02-host § Standalone host](../reference/02-host.md#standalone-host)). The store is `.promptobus/` beside it.

**Migrating scripts.** Keep the existing allow-list and add the intended harness
to each unattended launch. For example, if the script relied on Claude Code,
check that `tools` contains `claude`, then preview its commands from the workspace.

```bash
promptobus spawn --repo ./my-repo --brief ./brief.md --new-task --harness claude --dry-run
promptobus review ./my-repo --title "Review the rename" --harness claude --dry-run
```

Check the proposed role, model, permissions and working directory before removing
`--dry-run`. To let routing choose, inspect `promptobus models strategy` and use
`--strategy balanced` in place of the harness flag. With both flags the harness
constrains routing. A refusal does not authorize trying another driver.
Preserve existing participant records. A relaunch checks admission again, and
`lead --resume` needs the [original native history](../reference/03-cli.md#lead).

Adding a harness to that list is a hand edit of this file. There is no `tools` subcommand, and an undeclared `--harness` is refused with the file and the field named. Run `promptobus install` after the edit.

`promptobus install` writes a second field, `harnesses`: the last installed hook list. Do not invent that field by hand on the first install. Pass `--harnesses` instead.

**The two fields are two, and `install` writes only one of them.** They are easy to confuse because both hold harness names and one command is named after the other:

| Field | Written by | Means |
|---|---|---|
| `tools` | you, by hand | this workspace may spawn or review with these harnesses |
| `harnesses` | `promptobus install` | hooks were last written for these harnesses |

So `promptobus install --harnesses codex` succeeds and leaves `tools` untouched, and the very next `promptobus review … --harness codex` refuses until you add `"codex"` to `tools` yourself. `install` says so when it finishes, and the refusal says it again. They stay two fields on purpose: writing a hook file into a project must not by itself grant that project permission to spawn participants.

### The pipeline

Gate instructions may use symlinks, including linked directories, when the final file is inside the directory containing `promptobus.json`. Copy any externally linked instructions into that directory before upgrading.

`pipeline` declares the steps a piece passes after the hand-over to a worker, one declaration per installation. Without it the pipeline is `worker`, then `reviewer` and `approver`, and nothing changes. To add a read-only security review between the reviewer and the approver:

```json
{
  "tools": ["claude", "cursor", "codex"],
  "pipeline": {
    "owner": { "name": "worker", "kind": "edits-tree" },
    "gates": [
      { "name": "reviewer", "kind": "reads-diff" },
      { "name": "security", "kind": "reads-diff", "instructions": "docs/security-review.md" },
      { "name": "approver", "kind": "writes-main-tree" }
    ]
  }
}
```

`owner` is the one step that edits its worktree. `gates` run in the order listed, and each is `reads-diff` (reads the diff, writes nothing) or `writes-main-tree` (accepts the piece in its own worktree, then fast-forwards the clone's default branch). `qualityFloor` (1–10) is checked and used by routing when explicitly declared.

A new reviewer or approver session reads the `instructions` file for its assignment. On a repeat lift, a live reviewer receives a re-review assignment with the saved text if the path still matches. For a live approver, the lift can use the saved text at that path for planning, but sends no new assignment. A missing or unreadable file refuses a new session lift before routing preflight or participant start, names the path, and leaves the availability cache and task files unchanged.

`promptobus status` names `worker → reviewer → security → approver` in its task header. `promptobus step security <path> --task <id>` lifts the declared gate after `reviewer:<slug>` reports; `review` and `review --approver` select the first gates of their kinds. The MCP send tool description and recipient refusals name the declared steps. `spawn --worker <slug>` uses `owner.name` as the address prefix; without a declaration it records `worker:<slug>`.

`promptobus models validate` names every field it refuses: a second `edits-tree` step, a name declared twice, a name outside `[a-z][a-z0-9-]{0,31}`, the name of a governance role (`orchestrator`, `teamlead`, `root`, `peer`, `reporter`, `user`), and an `instructions` path outside this directory or not a file there. A declaration it refuses is refused by every command that reads the pipeline, with the same lines. The rules and the schema: [reference/02-host § The pipeline declaration](../reference/02-host.md#the-pipeline-declaration).

### A repository that generates its process skills

A worker repository may have its own `promptobus.json` — separate from the workspace one — with an optional `generate` field: the argv of a command that restores the process skills the repository does not keep in git.

```json
{ "generate": ["npx", "--yes", "github:owner/tool", "init"] }
```

`spawn` runs it in the fresh worktree after the checkout and after `npm ci`, when the repository has a `package-lock.json`, and the participant preamble says whether the skills were laid out. A generator may therefore run a tool the repository pins in its own lock, such as `npx --no-install <tool> init` or `npm run …`. Ignore what it generates — files git can see leave the worker's branch dirty from its first second, and `promptobus done` never sweeps a dirty worktree; the lift warns when it finds them. Skills committed to git stay the default: a repository that has them in the checkout declares nothing. Details in [reference/03-cli](../reference/03-cli.md) § Spawn.

## 3. MCP server for the orchestrator

`install` writes project hooks and process skills; it does not register an MCP server for the orchestrator. Each participant lift writes its own MCP entry. Register the orchestrator's server in the project configuration of the harness that runs that session. The examples below use the package's CLI entry, so they also work after a local dependency install: replace `/absolute/path/to/bin/promptobus.js` with its absolute path and replace the workspace path with the absolute store path. Keep the server name `promptobus` (`lib/contract.js`, `src/hooks.ts`).

### Claude Code: `.mcp.json` at the workspace root

```json
{
  "mcpServers": {
    "promptobus": {
      "type": "stdio",
      "command": "node",
      "args": ["/absolute/path/to/bin/promptobus.js", "mcp"],
      "env": {
        "PROMPTOBUS_HOME": "/absolute/path/to/workspace/.promptobus"
      }
    }
  }
}
```

Trust this project when Claude Code asks. From the workspace, `claude mcp list` is a read-only check that the `promptobus` entry is visible. The project hooks in `.claude/settings.json` have their own trust gate.

### Cursor: `.cursor/mcp.json` at the workspace root

```json
{
  "mcpServers": {
    "promptobus": {
      "command": "node",
      "args": ["/absolute/path/to/bin/promptobus.js", "mcp"],
      "env": {
        "PROMPTOBUS_HOME": "/absolute/path/to/workspace/.promptobus"
      }
    }
  }
}
```

Open the workspace as a Git repository and approve the server when Cursor asks. From that workspace, `cursor-agent mcp list-tools promptobus` reads the available tool names without sending a bus message. The project `stop` hook in `.cursor/hooks.json` is a separate install result.

### Codex: `.codex/config.toml` at the workspace root

```toml
[mcp_servers.promptobus]
command = "node"
args = ["/absolute/path/to/bin/promptobus.js", "mcp"]

[mcp_servers.promptobus.env]
PROMPTOBUS_HOME = "/absolute/path/to/workspace/.promptobus"
```

Trust the project so Codex loads its `.codex/config.toml` layer. From the workspace, `codex mcp list` checks the server entry without sending a bus message. Review project hooks separately with `/hooks`; their trust is distinct from the MCP config.

For a global CLI, all three entries may use `command` `promptobus` and `args` containing only `mcp`. These are three alternative project files, not one JSON file shared by the harnesses. Neither `install` nor npm `postinstall` writes them. Restart a harness session after changing its project MCP file so it reads the new entry.

An orchestrator entry created by hand has no participant session-record pointer. In the measured Codex and Cursor MCP child paths, the harness session variable does not reach that child; an owner-bound orchestrator mailbox read then returns a copy and leaves the originals unread ([02-host § Session identity](../reference/02-host.md#session-identity)). Registering the MCP server does not remove that identity limit.

## 4. Project hooks

For an approved BB Codex or standalone HTTP profile, the consumer passes the descriptor as
`{ rootProfile }` to `planHookInstall` from `promptobus/integration`. This pure
plan selects its single ordered SessionStart command and keeps ordinary Stop
and the other harness hooks. `planHookIntents` returns those same callbacks,
including the profile command and its owner id, before a hook file is serialized.
The consumer writes the descriptor's `server`
through its existing native MCP configuration writer, applies the hook plan and
requires reconnect. Hook planning neither approves a profile nor starts a
service, and it does not merge an existing Codex TOML config. See
[BB Codex root profiles](../reference/02-host.md#bb-codex-root-profiles) and
[standalone root profiles](../reference/02-host.md#standalone-root-profiles).

```text
promptobus install --harnesses claude,cursor,codex
promptobus install --check
promptobus install --dry-run
promptobus uninstall [--harnesses claude,cursor,codex]
```

| Flag | Effect |
|---|---|
| `--harnesses <list>` | Comma-separated `claude`, `cursor`, `codex`. Required on the first install. Saved as `harnesses` in `promptobus.json`. A later call without the flag reuses that list. A new list replaces the old one and removes owned hooks of a dropped harness. |
| `--dry-run` | Preview pending writes and removals. An unconfirmed guard reports the same ownership error as install. Write nothing. |
| `--check` | Report the content delta. Exit 1 if project files no longer match. Do not repair. On a clean tree prints `configured` and exits 0. |
| `uninstall` | Separate command. Removes owned Promptobus records only. `--check` is not supported. |

`--harnesses` may name one harness or several. Install each alone or all together.

### What the installer writes

| Harness | Project file | Loop guard | Project skills |
|---|---|---|---|
| Claude Code | `.claude/settings.json` | `Stop` and `SessionStart` | `.claude/skills/<name>/SKILL.md` |
| Cursor | `.cursor/hooks.json` (`version` 1) | `stop` | `.cursor/skills/<name>/SKILL.md` |
| Codex | `.codex/hooks.json` | `Stop` and `SessionStart` | `.codex/skills/<name>/SKILL.md` |

The loop guard is the only hook installed. A `PostToolUse` hook that echoed each bus call into the session was installed until the 0.6.x line; an install now removes it where an earlier one wrote it, together with the runner script it ran. Nothing is generated under `.promptobus/hooks/` any more — `busHookRel()` survives as the path that recognises such a leftover, and removing it would remove the ability to clean one up.

Without a manifest record, a legacy feedback hook is recognised only by its historical command shape: two double-quoted launch elements, the Node executable and the absolute runner path, with no extra arguments or shell commands. The executable must identify the same physical file as the current trusted `Host.nodePath()`. An absolute executable alias is accepted; a bare executable name, including a bare `Host.nodePath()`, is resolved through the installer's current `PATH` without running it. An unresolved executable or another physical file remains foreign. The runner must have the exact `busHookRel()` suffix under this install root. Root aliases such as macOS `/var` and `/private/var` are resolved before comparing roots; the runner's owned suffix is never resolved through symlinks. A nested group must contain only that command handler. Commands that merely mention the runner, use another filename or root, add arguments, or share a group with another handler remain foreign. This cleanup also applies when a harness is dropped or uninstalled, and preserves the foreign records beside the legacy hook. Manifest ownership records remain independently authoritative.

The package's process skills (`skills/orchestrate` and `skills/solo-review`) are laid out byte-identical into the project skills directory of each selected harness. Each laid-out skill file carries the in-file ownership marker `<!-- promptobus:owned -->` below its YAML frontmatter. Ownership is recorded in `.promptobus/manifest.json` under `ownedSkills`. On a fresh clone or another checkout where the local manifest is absent, `install` reads the in-file marker to recognise package-owned skills. If a foreign file is already present at an install path without an ownership marker or manifest record, `install` refuses to overwrite it and reports the path. When a foreign file occupies a skill path, `--dry-run` reports `dry-run: would refuse <rel> — not owned by promptobus` and `--check` reports `drift: <rel> — not owned by promptobus`.

The package does not ship the repository's `docs/` tree. READMEs and installed skills link to reference pages at the package's release tag; workflow instructions needed without a network connection stay in the skills themselves. The link to the sibling skill remains relative because both skills are installed together. [Overview § Documentation in the package](../reference/01-overview.md#documentation-in-the-package) explains how a release updates the tag in one command.

Laid-out skill files in the consumer's tree are ignored rather than committed: `install` writes a self-ignoring `.gitignore` (containing `*`) inside each laid-out skill directory (following the pattern used by the Codex driver for sandboxes), so the laid-out skills add no untracked paths.

`install --check` detects if an owned skill file was modified or deleted. `uninstall` removes only owned skill files and their `.gitignore`, prunes empty skill directories, and leaves foreign skills intact.

The install manifest at `.promptobus/manifest.json` (`installManifestRel()`) is machine-local state the installer never commits; add `.promptobus/` to your `.gitignore`. During a merge, its exact hook ids (`prevIds`) and owned skill paths (`ownedSkills`) are checked first; no committed project file records ownership.

The installer leaves an existing unselected harness file byte-for-byte untouched. If it finds an owned hook group left by an earlier install, it rewrites that file only to remove the group; `install --check` reports drift for that cleanup when needed.

Standalone checks the guard against its manifest entry and the complete native callback. A matching command alone cannot confirm who installed it. If the receipt is missing, two callbacks claim the same entry, or a guard-shaped command belongs to another installation, both install and uninstall refuse before changing the project. Other hook groups and unknown settings survive the merge. Before writing a Cursor file, install validates the merged hook event map against Cursor's known event names; an unknown event fails the command and leaves the existing file unchanged. A KNOWN name that no spike proved firing does not fail it and is not removed: the known list is the hook-event inventory of one `cursor-agent` build ([03-cli](../reference/03-cli.md#cursor-hook-events) § Cursor hook events), so such a group is kept and warned about instead — on a build that does not know the name, every hook in the file is disabled in silence. Cleanup of a run must keep `.promptobus/`.

A malformed or shared config file fails the command. The installer does not write a partial file.

### Ownership of the install root

Standalone and an embedding workspace share one owner for every harness in a physical project directory. Standalone checks for an existing workspace layout before creating its lock. An `.agents/installed.json` entry identifies such a layout. So do `modules.lock` and `AGENTS.md` together with any of `.agents/base`, `.agents/tools.json` or `.agents/manifest.json`. A dangling final link still counts. The refusal code is `legacy-workspace-root`.

Keep the installation manifest and the owner marker when moving between commands. After an interrupted standalone write, retry the same command with the same harness selection. Standalone compares the files with its recorded input and output evidence. It stages each changed file beside its destination so an output can reside on a different volume. The recovery journal records the staging name and file identity before writing settings. A retry removes a confirmed staging file. If the process stopped between creating the empty file and recording its identity, the retry reports the conflict and preserves the file. A repeated empty uninstall preserves the original empty plan, including an interruption before the pending marker was published. A changed file keeps the operation pending for investigation. Partial uninstall checks the saved harness list against the manifest before removing files. During publication, the installer moves an existing input into a private sibling directory and checks its contents and permissions. It publishes the new file with an exclusive hard link. If an editor takes the destination name, the installer preserves the competing file and reports any saved input that needs reconciliation. A dry run of a pending operation checks the recorded command and harness selection. A full uninstall releases ownership after checking its outputs. Retire direct writers that predate this protocol before handing a root to another installer. See [the ownership API](../reference/02-host.md#install-root-ownership).

### Two install levels

1. `promptobus install` configures orchestrator hooks in the consumer repository.
2. The driver writes a `Stop` hook into each participant worktree when it starts the session.

### After install

The CLI prints `configured` and then:

```text
Review: Codex requires /hooks; project hooks also depend on workspace trust.
Cursor: the stop guard only, with no SessionStart. Bus text reaches a Cursor participant by driver injection.
```

A Cursor file carrying an event name known only from the bundle inventory adds one more line — a
warning, printed before `configured` and by `install`, `install --check`, `install --dry-run`
and `uninstall` alike, since the group stays in the file on all four:

```text
Cursor: "afterMCPExecution" in .cursor/hooks.json — known from the 2026.09.10-fd3934a bundle inventory and never seen firing here. The gate reads that one build: on a build that does not know the name, every hook in the file is disabled in silence.
```

Trust the project hooks in the harness. See [hooks-and-trust.md](hooks-and-trust.md).

`promptobus help` lists `install` and `uninstall` with the flags above; it is the same list this guide describes.

## What the installer knows and never writes

Source: `lib/install.ts`, `install`. The feed-hook names `src/hooks.ts` still
declares for removal are described here too.

Project-level hook install for a consumer repository.
Layout knowledge comes from the host. User-level directories
(~/.claude, ~/.cursor, ~/.codex) are never written.
