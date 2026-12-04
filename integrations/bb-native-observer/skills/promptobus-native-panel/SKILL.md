---
name: promptobus-native-panel
description: Observe selected native Promptobus tasks and canonical messages in a BB dashboard.
---

# Promptobus Native Panel

Use `bb promptobus-native-panel` without arguments to read the configured snapshot. Configure `hostId`, `storeRoot` and `nativeRoot` in plugin Settings, then choose a task on the page. No task or path is inferred from the calling thread. The selected task is shared by windows and persists in plugin Settings.

The page displays the selected host, store and task identity, managed participants, canonical owner, and recent inbox/history messages. Observation leaves unread mail unread. Native detail comes from matching Codex registry and receipt records; other harnesses retain canonical bindings with unavailable native detail.

Disconnect pauses the page and discards late reads. Reconnect and remount read the persisted selection. Errors label retained samples as stale. Registry activity is recorded evidence, including when a record says `alive`; it is not a process-liveness check. Results and reviews do not establish owner acceptance, and command counts do not measure overall progress. The board does not show full native transcripts or command output. Read-only Timelines can show recorded command output for supported observed sessions.

Connect owner notifications to the actual BB owner thread with the dashboard. Canonical owner/native thread identity is checked before sends. The first binding ignores existing messages; new questions, results, reviews and errors may wake the owner while the panel is closed. Notices retain plugin origin and grant no permissions. Uncertain delivery pauses rather than replaying. Switching tasks disables the previous binding. Lifecycle, approval, recovery and Stop remain with the controller.
