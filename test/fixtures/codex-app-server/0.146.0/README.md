# Codex app-server 0.146.0 fixtures

The [fixture index](../README.md) names the current selected contract.

Generated on 2026-09-10 with:

```text
codex app-server generate-json-schema --out <dir>
```

The command was run with `codex --version` reporting `codex-cli 0.146.0`.
The [original schema files](https://github.com/Velklish/promptobus/tree/0d0b37b0ebecc28dd6f9f200f74aeaccb05c8127/test/fixtures/codex-app-server/0.146.0)
include the approval requests and responses and `ServerRequest` used by the stand.
The capture excludes `ClientRequest` and unrelated schemas. This directory retains the dated measurements.

`McpServerStatusList-0.146.0-2026-09-10.json` records a no-turn probe of the
thread configuration used for the Codex reviewer's MCP deny layer. On 0.146.0,
`initialize` and `thread/start` accepted a `config.mcp_servers` entry carrying
`disabled_tools`, and the server reported `ready`. The subsequent thread-scoped
`mcpServerStatus/list` request did not reply within the bounded probe window, so
the capture records configuration acceptance and startup readiness but does not
claim a tool-list result. No `turn/start` was sent. The override probe covers only
this configuration form. The participant home uses `config.toml`
([ADR-008](../../../../docs/adr/adr-008-codex-reviewer-working-directory.md)).

`DisabledToolsEnforcement-0.146.0-2026-09-11.json` compares two homes that
differ only in `disabled_tools`. The no-turn check requests
`mcpServerStatus/list` about eight seconds after `thread/start` with an
eight-second response budget. The MCP server returns both tools to
`tools/list` in both cases. The app-server thread lists only `read_tool`
when `write_tool` is disabled and both tools otherwise.

Neither the inventory nor the two authorized paid turns establish the
model request's tool payload. One turn returned `text: ""` without a
retained rollout. The other recorded `last_agent_message: null` in
`task_complete` and 94 reasoning tokens out of 100 output tokens.

`TokenUsage-0.146.0-2026-09-12.json` is a normalized `event_msg.token_count.info`
record from a Codex rollout. It retains both usage objects, their six token
fields, `model_context_window`, and `rate_limits`; private home, thread, and
timestamp values are omitted and numeric values are normalized. The usage
finding is recorded, and this participant-owned rollout is refused as a
throughput-sidecar source because it is outside the bus, coupled to the harness
layout, and lacks model-active generation time.
