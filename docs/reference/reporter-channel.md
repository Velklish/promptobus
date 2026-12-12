# Questions to a reporter

From a human terminal, run `promptobus report --task <root> --question "What changed?"`.
The task must be active and have a running managed reporter. A question cannot
include launch flags. It never starts or resumes a participant. The [CLI](03-cli.md)
prints the completed answer once on its selected output. The library function
`reportQuestion` silently returns `{ threadId, turnId, text }`. Here `threadId`
identifies the native session and `turnId` identifies this exchange.

Before dispatch and before returning, Promptobus locks the task and checks the
reporter binding again. The driver also checks its native transport and owner.
A stopped or replaced generation, ambiguous reply, failed turn or empty answer
fails the command. The deadline is 180 seconds. A timeout does not cancel a
native turn. Promptobus never resends the question automatically.

- Codex uses the bound holder socket, checks each RPC id and reads the completed
  turn by id on the same thread. Older records need matching task, address,
  thread, socket and live holder. A native admission record also needs the
  original launch, holder and app processes and read-only sandbox.
- Claude sends a unique question marker through the session wake socket. The
  transcript must contain that query and a chain of parent ids leading to an
  assistant `end_turn` in the same session. This path has fixture coverage only.
- OpenCode checks the model and idle state on the bound local holder, then
  matches the acknowledged user message id, session and text to a successful
  turn in its history. A busy session refuses the question.
- Cursor refuses the role before launch or injection. A private profile alone
  cannot establish isolation from install-root project permissions and MCP.

The terminal rejects inherited participant and MCP identities. The reporter
keeps its existing sandbox and MCP restrictions. Ask it to cite the source
message ids from the tree digest. For missing information it can use
`promptobus_ask` as `user`. If the reply is pending, ask the reporter to check
the recorded id with `answers: true` in a later question. This leaves the
user's mailbox intact.

## Starting an OpenCode reporter

Use `promptobus report --task <root> --harness opencode --model <provider>/<model>`.
OpenCode reporter isolation requires [version 2.3.2](03-cli.md#report). The holder must offer and confirm the selected
model and variant. The reporter uses reviewer policy and its own step history.
Explicit assignments and relaunches require available inventory, a free seat
and confirmed billing permission.

The reporter uses private configuration with project configuration disabled.
Its deny-by-default permissions allow local reads, search, task information,
status, digest and asking the root orchestrator as the user. It cannot run
commands, edit files, send ordinary participant messages or write through
external MCP. Verification used a local HTTP provider with scripted responses.
It does not establish account access, billing or model quality.
