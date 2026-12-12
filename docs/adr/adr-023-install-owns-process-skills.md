# ADR-023: install owns the package's process skills

**Status:** Accepted
**Date:** 2026-09-26
**Deciders:** Repository owner.

## Context

Consumers need the process instructions that match their installed package. Hand-maintained copies of `skills/orchestrate` and `skills/solo-review` can drift from the declared pipeline and task tree.

## Decision

Use the project skill directory declared by the selected driver (`skillsRel`). Claude Code, Cursor and Codex place `<name>/SKILL.md` under `.claude/skills`, `.cursor/skills` and `.codex/skills` respectively. Report a missing project location instead of guessing one.

## Consequences

- `install` copies the packaged skills and updates owned files. `uninstall` removes only owned files. The installer's ownership rules for hooks — keep foreign entries, remove only owned ones — apply to skill files as well.
- Consumer texts shrink to policy above the package; the roles, the steps and the tree are read from the package's own skill.
- `install --check` becomes the drift gate for documentation as it is for hooks.
