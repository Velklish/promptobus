---
name: solo-review
description: Isolated review of your own diff. A read-only Promptobus reviewer session reads the change with a fresh context and sends findings on the bus. Use when asked to raise a reviewer, check a diff, or review a branch with new eyes. Not for spawning workers or running a multi-repo task (that is orchestrate).
---

<!-- promptobus:owned -->

# Solo review

The reviewer is a separate background session. Your context does not flow into it. Orchestration is not required. One command is enough.

```bash
promptobus review <path-to-clone-or-worktree> --title "<whose work, what changed>" --prefer reliability
```

For a Codex-only workspace, add `--harness codex` to that command. Inspect `promptobus models --role reviewer` for an eligible choice. For an ambiguous start, choose permitted values from the inventory and run `promptobus models initial --role reviewer --harness <id> --model <id> [--effort <level>]`. Obtain explicit approval before passing `--allow-payg`. Keep a model or effort explicitly named by the person as a constraint.

The Codex reviewer uses a private review directory, a read-only filesystem sandbox, and disabled shell execution tools. Read the snapshot and working copy with reviewer_files read_file, read_files, list_files and search_text MCP tools, bounded to the reviewed tree, canonical rule/skill directories and task artifacts. Batch independent file ranges with read_files. Write approvals and classified external MCP writes are denied. Builds, tests and analyzers remain forbidden. Claude Code denies Bash as a tool.

The path is required. There is no resolve from the current directory. An error without a path names the repository of `cwd` and prints a ready command.

`--title` is required when the command opens a new task. The title becomes the task name and the reviewer session name.

The diff file the reviewer gets is a snapshot taken at the call: you keep committing, the file does not follow. The command prints the snapshot time next to the diff base, `promptobus status` shows it on the reviewer's line, and the reviewer's brief tells it to open each finding's file in the working copy and check the line before reporting it. On a contradiction it files no finding and hands you `git show <sha> -- <path>` (`lib/review.js`). Refresh the file with a repeat of the command (`--task <id>`) — that is what a re-review is.

An explicit `--base <sha|ref>` takes precedence. The main clone defaults to its default branch. In a worker worktree, review normally computes the merge base with the local default branch. It uses the recorded `baseSha` if that point is still in HEAD history and the worker branch has already merged, the default branch has rewound, or the merge base is unavailable. Read the printed `diff base:` line for the selected revision and its source.

`--dry-run` prints the plan. `--harness` selects the runtime (must be in `promptobus.json` `tools`). `--model` and `--effort` are harness-specific. See [Reviewer selection](#reviewer-selection).

Codex planning, including `--dry-run`, refuses an existing registry `sessions` directory with unsafe ownership, permissions or a symbolic link, and names the path. If a directory you own has mode `0755`, change that directory to `0700` before retrying. Planning does not change existing permissions or records; an earlier unresolved native launch still requires its own Stop proof.

## Reviewer selection

This skill recommends `--prefer reliability`. Inspect the eligible inventory with `promptobus models --role reviewer`. Preserve named choices and billing restrictions. A submitted review leaves reviewer quality unknown until the review itself receives a confirmed assessment.

## Collect the report

The report arrives as `type=result` on the bus.

1. End the turn. The warden knocks when the report is in the mailbox.
2. Read with `promptobus_mailbox`, even if the knock looks complete.
3. If the reviewer is alive and sends `type=question`, answer with `promptobus_send` to that address.
4. After you fix findings, rerun the command that `promptobus review` printed. Directory pickup recognizes the reviewer's own active record, while `--task <id>` remains an explicit alternative when the target is ambiguous. The same reviewer gets the new diff and checks its own findings against it.
5. Repeat until the reviewer returns a pass with no new finding and no kept one still open. A pass that returned findings calls for another one after they are fixed. Before the rerun, name to the reviewer in a `status` message each finding you filed in your tracker instead of fixing (with its id) and each one the person ruled out; the next pass does not count those as open. A finding you think is wrong goes to the person, not into silence. Keep the reviewer session alive until the change is accepted. You do not confirm your own fix — not by reading the diff, not on a one-line change: the author of a fix is the one reader who cannot check it. If the reviewer session died, the same command starts a replacement with the last terminal result beside the new diff; the initial prompt tells it which pages to read. The replacement checks those findings for closure first, then reviews the rest of the diff. Committed native finding checkpoints also reach the replacement in full with their verified artifact references, even before a terminal result. Without a prior result or checkpoint, the initial prompt is unchanged. It may bring filed or ruled-out findings back: name them to it the same way and rerun.

## Close

Stop the reviewer, then close the task. For a Codex reviewer the order is required: `done` refuses while a native Codex participant lacks confirmed Stop.

- Stop the reviewer session with `promptobus stop <address> --task <id>`. A Codex reviewer needs this command, because it records the Stop proof; on other harnesses the driver route that `promptobus status` prints also works.
- Close the task: `promptobus done --task <id>`. The review command prints this line.

The close automatically refreshes the availability of the window-bearing harnesses represented by the reviewer's telemetry records, using the existing 15 s preflight budget. A refusal or timeout leaves the end reading absent, prints `telemetry: <harness> window <id> not re-read (<reason>) — end reading absent` for a missing window (or the harness-level form when the whole harness is unavailable), and does not block the close.

Commands using `resolveTaskId` try an explicit `--task` or `PROMPTOBUS_TASK`, then the session binding, then the sole active task. A single leftover active task can therefore be selected without a flag; with several active tasks and no binding, the command asks for `--task`. `review <path>` has separate directory pickup as described above. Close the review task to keep a later unbound command from selecting it by accident.

## Not this skill

- Workers, several repositories, a full run: [orchestrate](../orchestrate/SKILL.md)
