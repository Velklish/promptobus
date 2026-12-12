# ADR-025: A participant lift keeps the project hook records its repository trusts in Codex and Cursor hook files

**Status:** Accepted
**Date:** 2026-10-04
**Deciders:** Repository owner.

## Context

A project may commit hooks that run with participant permissions. Codex discovers the main checkout's project layer from a linked worktree. Copying its handlers into the participant home can run each command twice. Cursor reads the worktree file, so replacing it with a guard alone drops project behavior.

`bypass_hook_trust` and Cursor `--trust` can run commands unattended. Accepting a hook requires explicit project policy, even though a worker already runs project dependency scripts and gates. A completed turn cannot prove the hook ran successfully, especially when its dependencies are missing.

The runtime must not parse a development tool's configuration or construct its commands. A tool-specific rule would exclude other projects and couple admission to one command spelling. See [project hook discovery and recovery](../guides/hooks-and-trust.md#a-projects-own-hook-records).

## Decision

Keep a native hook record only when its command exactly matches `trustedHooks.<harness>.<event key>` in the repository’s `promptobus.json` beside the hooks file. Read both from the index for Cursor. Use `SessionStart` and `Stop` for Codex, `sessionStart` and `stop` for Cursor. Missing declarations trust nothing. Report invalid declarations in the refusal or warning. Exclude Promptobus guards even when listed. The lift supplies its own guard and must not run a second copy.

A command pattern cannot identify a trusted executable. An exact list lets the project select commands without making the runtime depend on any particular development tool. Anyone who can commit both files can select code to execute.

Codex accepts trusted records in place because copying duplicates handlers. Cursor merges them with its guard under `skip-worktree` to keep generated edits out of commits.

## Consequences

- A project that commits Codex hooks and lists their commands under `trustedHooks` can run Codex workers and approvers; its records run in them without review, once per event, beside the guard. Without that list any record refuses a Codex lift.
- A Cursor worker or approver in such a project gets both the guard and the listed records, and its tree stays clean; an unlisted record is left out with a warning. A rebase across an upstream change of `.cursor/hooks.json` refuses until the bit is cleared, and [hooks and trust](../guides/hooks-and-trust.md#a-projects-own-hook-records) says how. A worker's own edit of that file does not reach a commit.
- A project whose records come from a tracker lists the tracker's commands itself; the tracker writes nothing for Promptobus.
- The Codex refusal message lists the records it did not keep, the declaration file and the keys to list them under.
- A repository that commits `promptobus.json` holding only this list, with or without `generate`, leaves a standalone root, its store and its `pipeline` where the install root's file puts them; a host field in the same file makes the repository the root ([02-host § Standalone host](../reference/02-host.md#standalone-host)).
- A changed command needs a list edit by the project. A new event or harness is refused until this rule is widened by a new decision.
- `.claude/settings.json` is untouched: a Claude Code participant gets its guard through its own settings file. Do not rely on Cursor to execute Claude settings.
