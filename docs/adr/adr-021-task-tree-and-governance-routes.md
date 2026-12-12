# ADR-021: A task tree of two levels with governance routes

**Status:** Accepted
**Date:** 2026-09-26
**Deciders:** Repository owner.

## Context

Routing all traffic through one orchestrator can exhaust the session context. A teamlead handles local coordination and escalates logic or requirements changes to the root. Only the steps below the teamlead are [configurable](adr-020-role-registry-and-declared-pipeline.md).

## Decision

Use two levels. Each teamlead owns a child with a `parent` link. One session holds `teamlead:<slug>` in the root and `orchestrator` in its child ([session binding](adr-019-session-address-per-task-lands.md)). This preserves one owner per journal without recursive authorization. `done` on a root refuses over an active child.

Sibling teamleads may exchange `question`, `answer`, `status` and `artifact`. Keep assignments, results and reviews on vertical routes. Peer orchestrators need an explicit reciprocal `link` bound to the owner sessions. Knowing another address does not authorize contact.

Teamleads work at the install root because the brief can span repositories. Claude Code, Codex and OpenCode support teamlead lift. A calling OpenCode shell has no ordinary root identity.

## Consequences

- Routing gains a closed table with a decision column; every pair outside it is refused naming the vertical route.
- The top orchestrator's inbound traffic becomes the teamleads' summaries instead of every worker's mail.
- See [tree selection](../../skills/orchestrate/SKILL.md#choosing-a-flat-task-or-a-tree) for sizing guidance.

## Install-root isolation

Codex keeps skills in the teamlead's isolated `CODEX_HOME`, writes no project layer at the install root and binds a second MCP entry to the root teamlead address. The holder drives turns with [hooks disabled](../reference/05-drivers.md#codex--codex-harness-driver--the-third-production-bus-driver). A narrower sandbox can prevent child launch even when the teamlead can read the workspace.

Cursor reads its project layer from the selected workspace. A teamlead would have to omit that layer or write into the shared root, so [Cursor teamlead lift is refused](../reference/05-drivers.md#cursor-in-a-shared-install-root).
