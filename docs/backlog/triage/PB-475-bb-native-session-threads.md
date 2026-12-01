# PB-475 · Show native Codex and OpenCode sessions as read-only BB threads

- **Scope:** [BB participant lifecycle](../../reference/03-cli.md#bb-participant-lifecycle), [session identity after a lift](../../reference/03-cli.md#the-session-id-after-a-lift)
- **Created:** 2026-12-01
- **Dependencies:** none
- **Cost:** major

## Context

When I start a Promptobus task from a BB thread, I want to open each native session it lifts in the ordinary BB Threads list and follow the work while the participant is still running. All its sessions, including those lifted later by its orchestrator, should appear as children of the BB thread that started the run. The first release covers both Codex and OpenCode.

Today the [Native Panel](../../../integrations/bb-native-observer/README.md) shows bus messages and a session reference. Its Open thread action requires an existing BB participant thread. The [BB adapter](../../../integrations/bb/runtime.ts) already creates a thread when BB runs the participant. For native lifts, [Codex](../../../lib/codex-session.ts) runs an app-server over pipes and [OpenCode](../../../lib/opencode-session.ts) runs a background server. How to present either session in an ordinary read-only BB thread still needs a live check.

## Work to do

- First demonstrate on a real session of each driver that BB can show the same conversation in its standard thread view while Promptobus owns execution. Record the BB, SDK and driver versions and any capability missing from their supported interfaces.
- Associate the run with the BB thread that started it, including a Promptobus command issued inside that thread. Carry that origin through nested tasks and lifts. An independent terminal run in the same project has no originating BB thread.
- Give each distinct native session one child BB thread. Use BB's ordinary message layout, tool calls, results and command output, in source order. The reader can open the thread mid-turn, scroll back to the assignment and follow new output before the participant posts to its mailbox. Viewing is read-only and starts no second provider session or model turn.
- Keep scrollable history after Stop and across BB restarts. Resuming the same native session continues the same BB thread. A fresh lift with a different native session ID gets a separate thread even when it reuses the role or worktree.

## Out of scope

- Claude and Cursor are follow-up drivers. Sending input or lifecycle commands from the observation thread, terminal emulation and timed screen replay are outside this first release.

## Verification

- Start a task from a BB thread and have its orchestrator lift native Codex and OpenCode participants, including a nested lift. Confirm in the installed BB UI that each session appears exactly once under the original thread in Threads. A separate CLI run from the same directory creates zero BB threads.
- For each driver, issue an assignment that prints a recognizable marker and later completes a tool call. Open the child during the turn. Compare the assignment, streamed output, tool result and final reply with the same native session. Capture a side-by-side comparison with an ordinary BB thread to verify the presentation. Opening the child must leave the native session and turn counts unchanged and offer no way to send input.
- Repeat discovery, disconnect and reopen BB mid-run, then resume the same native session. Verify the same thread ID, ordered scrollback and no duplicated events. After Stop and a BB restart, read the history from its beginning. Lift the same role afresh and verify a different thread with its own history. Record results for Codex and OpenCode separately.
