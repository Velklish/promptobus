# Retesting Cursor in a shared install root

Use a disposable installation of the integrated package, a copy of the exact Cursor
Agent build and two empty homes A and B. Use only a dedicated test account for
authorised live runs. Record the package revision, `agent --version`, role, attempt,
canonical workspace path and outcome. Keep credentials and session payloads out
of the log. Never run this against a personal profile.

## Discovery without a model

1. Place an inert server named `project` in the fixture's `.cursor/mcp.json` and
   different inert servers in A and B under `~/.cursor/mcp.json`. Use a command
   that exits immediately. Add distinct rule and skill markers, empty hooks and
   a valid project `.cursor/cli.json` with explicit permission lists.
2. Run `agent --workspace "$root" mcp list` concurrently from that root with
   separate `HOME`, `CURSOR_CONFIG_DIR`, `XDG_CONFIG_HOME` and file credential
   stores. Repeat with a private `--plugin-dir`. Check names separately from
   connection status. An unapproved project server is visible but has no proven
   access. In a separate fixture omit `permissions.allow` from the project file.
   Record whether both clients reject it before discovery.
3. On 2026.12.10-878bda3, A saw project and A, B saw project and B. Both rejected
   the incomplete permission list. The private config cannot by itself isolate
   the project. Discovery does not test rule delivery or permission enforcement.

## Live acceptance after a private delivery mechanism exists

Stop at refusal while the driver requires a shared assignment file. Never enable
a capability by hand. For each admitted role run two attempts on independent
tasks at the same root. Watch the project directory for creates, renames, writes
and deletes throughout startup, interruption and Stop. Compare paths, bytes and
file identities afterwards. Account separately for the bus journal. Include a
second fixture with existing trusted hooks and a conflicting server name.

- Have each client report its real working directory and its rule and skill
  markers. Challenge its private MCP server and verify receipt at that server
  alone. Reject cross-profile access and any temporary project replacement.
- For a teamlead interrupt between child and parent binding. Retry, replay the
  old session signal, then exchange one message each way. Check one child, one
  mailbox and the same confirmed session on both records.
- For a reporter require journal evidence and a correlated question and answer.
  Try ordinary send, file write, shell write and an external MCP write against
  disposable targets. Require denials and unchanged targets, including the
  server's call count. Check that a sibling cannot use the reporter grant.
- For a managed root race two starts on one task. Require one published owner,
  a successful worker exchange and rejection of the late attempt. Resume the
  same native conversation using a marker absent from the bus. A fresh chat
  fails this check.

After Stop verify grant revocation and cleanup for that generation only. Keep
the other client working. Record blocked and unrun operations separately.
