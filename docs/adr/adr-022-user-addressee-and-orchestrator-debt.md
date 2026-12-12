# ADR-022: The person is an addressee, and the orchestrator owes them an answer

**Status:** Accepted
**Date:** 2026-09-26
**Deciders:** Repository owner.

## Context

A question typed into a harness chat is invisible to the bus. To keep it visible while the orchestrator handles worker traffic, the journal needs an explicit `user` sender and a matching answer obligation. Ordinary participant status messages require no answer.

## Decision

**The debt's reach.** The orchestrator owes an answer to `question` from `user` only; questions from teamleads and peers create no debt — the owner chose the narrow form.

**How the person asks.** From a terminal, by command; the answer lands in the `user` mailbox and is printed by the digest and by the command. `--to teamlead:<slug>` selects that teamlead's child task and asks its orchestrator. The CLI command refuses inside a session that carries a harness identity or bus address. A proven reporter session alone has a restricted MCP ask tool for its root task.

The reporter is a governance participant, `reporter`, one per root task, read-only, sending nothing as itself; its one write is the reporter-only MCP `promptobus_ask`, which speaks as `user` and reads later answers. The same proven reporter binding admits read-only `promptobus_digest` and `promptobus_status`. No other participant identity can use these reporter-only tools.

## Consequences

- `ANSWER_EXPECTED` keeps its table; the orchestrator's exemption gains exactly one exception, and `status` prints `UNANSWERED` for an orchestrator owing the person.
- A digest can be read without spending a model turn; a reporter costs a session and is optional.
- On a harness whose shell inherits the parent's identity, or whose MCP child proves its session through a record, the terminal `ask` command from inside a participant is refused by construction and named in the refusal. The reporter's separate MCP tool requires proof of its own reporter binding.
- A session orchestrating several tasks keeps the user question's debt in the task where it landed, even after that mailbox is read; its bound turn stays held until it answers in that task.
