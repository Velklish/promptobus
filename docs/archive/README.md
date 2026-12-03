# Closed task archive

Before folding, a closed task is a `PB-<number>-<slug>/` directory with two files: `task.md` contains the definition (what and why, and when it appeared), and `result.md` contains the dated outcome. Completed, rejected, and merged tasks live together; `result.md` names the outcome. After folding, it has a line in [LOG.md](LOG.md) and no directory in the tree.

Live tasks are in [backlog/](../backlog/README.md). Numbers are sequential and never reused; a missing number in the archive means that the task is still live or was never created.

A batch of minor entries is the same directory with a `minor/` subdirectory: entries closed with `npx --no-install backslop archive N.k --into M` sit there as they were, without a `result.md` of their own; the batch's `result.md` names each outcome.

Move a task with `npx --no-install backslop archive N`: it also rewrites task links throughout the repository, creates the `result.md` stub, and prints the documentation files touched by the task — the draft of the “documentation updated” line; `--range <base>..HEAD` widens the list with the commits of the range. While a `[TODO` placeholder stays in `result.md` outside code, `lint` fails; the placeholder form quoted in a code span does not count.

A closed task folds into a [LOG.md](LOG.md) journal line: `npx --no-install backslop fold N` removes the directory, appends the line, and moves incoming links onto its anchor — `LOG.md#<number in lower case>`. The definition and the result go in full into the message of the folding commit: the command prints that draft on stdout. Committing with it is mandatory when the line's commit field is `—`: the body is no longer in the tree and not yet in history. When the line names a revision, the body sits in it, and the draft is optional as long as that revision stays in history; `fold N` says on stderr which of the two cases applies. `npx --no-install backslop show N` retrieves it.

The accumulated archive folds with the same `npx --no-install backslop fold` without a number: there the body comes from history rather than from the message, and the journal line names the revision. A body missing from history is dropped with a warning unless `npx --no-install backslop fold --embed-missing` puts it into the draft, which must then be committed; its journal line carries `—` in the commit field. `--older-than <date>` folds only what was closed before that date.

Both forms are legal and live side by side for as long as you like: a directory is a task that is closed and not yet folded. Folding is not mandatory.

## Verify before publication

Check each newly folded record before publishing the commit that carries its journal line. Record `git rev-parse HEAD` immediately after creating that commit and use the exact ID (`final` below), not a subject search or the tip of a branch that may have moved.

**No revision (`—`), with a body in the draft.** Save fold's stdout outside the working tree in a task-specific file (for example `$(git rev-parse --git-dir)/BACKSLOP_DRAFT-N`, replacing `N` with the task number). Keep that original draft until all checks pass. Use `git commit --cleanup=verbatim -F` to commit the draft; if you intentionally change the subject, edit just the first line in a separate copy. With `draft` set to the saved file, extract the message:

```bash
git --no-replace-objects show -s --no-notes --no-show-signature --encoding=none --format=format:%B "$final" > "$draft.committed"
```

`format:%B` leaves out the extra formatter newline that `--format=%B` adds. Only after extraction succeeds, compare:

```bash
diff -u "$draft" "$draft.committed"
```

If you intentionally edited the subject, confirm that the first line is the intended subject, then compare everything after it instead:

```bash
tail -n +2 "$draft" > "$draft.body" &&
tail -n +2 "$draft.committed" > "$draft.committed.body" &&
diff -u "$draft.body" "$draft.committed.body"
```

Keep the section headers, `>` quoting, blank lines and whitespace in the comparison. It covers the full embedded block, including `task.md`, `result.md` and every folded minor body. If extraction or comparison fails, stop and report it before publication; keep the draft. A successful `lint` or `show N` does not prove completeness.

**Named revision, including attachments.** Record the expected archive paths before folding: the task, result, any folded minor files and attachments. Use the `revision` named in the final commit's journal line and repeat the path check for each `expected_path` (relative to the Git repository root):

```bash
git --no-replace-objects merge-base --is-ancestor "$revision" "$final" &&
git --no-replace-objects cat-file blob "$revision:$expected_path" > /dev/null
```

Stop if the checks do not pass. Report unavailable history (for example a shallow checkout that cannot establish ancestry) as unverified, not as data loss. With history available, report an unreachable revision or a missing expected path as a mismatch. The message draft is not the source of the body in this case.

Separately, run `npx --no-install backslop show N` for the newly folded task and `npx --no-install backslop show N.k` for each newly folded minor entry. Inspect the returned sections and diagnostics to check retrieval, not just the exit code. `show` can print a partial body or find another commit, so do not substitute it for the exact-commit check. On Windows, use Git Bash for the shell examples.

This file belongs to backslop: an update (`npx --no-install backslop upgrade`, the `migrate` step) rewrites it from the template of the new version, and a local edit here does not survive the next update.
