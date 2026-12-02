# ADR-043: Project native sessions into read-only BB threads

**Status:** Accepted
**Date:** 2026-12-02
**Deciders:** Promptobus maintainers

## Context

Promptobus owns lifted Codex app-server sessions and OpenCode holders. BB's Native Panel can show canonical bus messages, but the normal BB timeline in BB 0.50.1 requires a thread stored in BB. In Plugin SDK 0.6.157, `threads.events` reads events and `threads.spawn` can start a provider. Neither publishes another runtime's conversation into the ordinary timeline.

## Options

The Native Panel could render a conversation itself, with its own UI and history. BB could also start and own the session. A BB observation API can reuse the normal timeline and keep lifecycle ownership with the launcher.

## Decision

Use BB's experimental passive native-thread API. Promptobus records the calling BB thread at root task creation and uses it for descendants. Each native session ID gets a separate source under that origin's thread storage.

Codex tees the notifications already read by its app-server holder. The record carries the opening assignment from the owning request and has an explicit entry for an accepted steer. BB uses the Codex bridge's event translator and the same delta assembler as a BB-owned Codex thread. The observer never opens app-server stdio.

OpenCode's HTTP holder exposes message snapshots, idle markers and a separately paged shell output stream. Promptobus maps snapshot text to ACP chunks and tool states to ACP updates. It uses the native user message ID to delimit turns and keeps each shell output sample cumulative. A text-only tool result uses the ACP text output form. Mixed content retains its blocks. BB uses the OpenCode ACP dialect, the ACP delta translator and the same assembler. The HTTP holder does not expose ACP request and permission exchanges, ACP session options or client filesystem callbacks. Tool kinds without an explicit HTTP equivalent use the generic ACP tool presentation. ACP text chunks are append-only, so a non-prefix rewrite of a sampled text part is ignored.

Each journal frame is published atomically. The panel assembles bounded chunks and passes complete records to BB. BB commits the resulting timeline events and source record count in one transaction. A new subscription replays from record zero to rebuild the translator and its item/turn IDs. The committed count suppresses duplicate timeline writes during replay. On OpenCode Stop, Promptobus interrupts the turn, resumes the snapshot adapter from saved records under the live writer lock, commits the terminal snapshot and then removes the native session.

## Consequences

The normal BB Timeline remains available after a BB restart and after the owner stops the native session. An observation starts no provider session and can be dropped independently. Opening assignments carry the observing plugin's attribution, and provider steer items retain their existing Timeline behavior. BB continues to read the earlier canonical journal format in the same child. BB advertises `BB_NATIVE_OBSERVATION=1` to the launch shell and `BB_NATIVE_OBSERVATION_VERSION=2` when it can read turn-start replies and OpenCode idle IDs. The BB task adapter checks `experimental_openObservedNativeThread` and `experimental_observedNativeProtocolVersion`. Both entry points store the negotiated protocol and native version on the originating task. Older readers park a source at the first incompatible record and leave its frame available for replay. Old OpenCode origins retain the legacy format until BB can negotiate native capture. A Codex origin that has only a legacy journal stops capture at that boundary until it can negotiate native capture. Existing native journals keep their protocol if their original task predates that field. Standalone terminal runs and BB builds without the capability still launch normally.

Codex records each accepted version 2 `turn/start` reply alongside app-server notifications. The journal stores notifications as they arrive, even while a later input awaits a reply. Replies carry the owned thread ID and a launch-scoped request ID. BB opens response-only turns using the provider translator, holds an early terminal until its start, and suppresses notification echoes. A `subAgentActivity.started` item from an admitted thread authorizes capture of its descendant's notifications in the same journal. The holder accounts for Stop using the root session's command receipts.

OpenCode records the idle ID with the terminal so overlapping HTTP pages cannot close a different turn. An active legacy turn keeps the same turn and item IDs and the same record format until completion. The next turn can use ACP records. BB rejects an ACP update or terminal without a matching native start and leaves its cursor unchanged.
