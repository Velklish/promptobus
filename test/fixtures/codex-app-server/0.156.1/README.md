# Codex app-server 0.156.1 fixtures

Generated on 2026-09-25 with:

```text
codex app-server generate-json-schema --out <dir>
```

The command was run with `codex --version` reporting `codex-cli 0.156.1`, and exited 0
with 39 entries. The [original schema files](https://github.com/Velklish/promptobus/tree/0d0b37b0ebecc28dd6f9f200f74aeaccb05c8127/test/fixtures/codex-app-server/0.156.1)
keep the measured approval requests and responses, `ServerRequest` and the `requestUserInput`
response schema, copied byte for byte. This directory retains the dated measurements.
The [offline examples](../../../codex-protocol.mjs) cover the holder replies.

## Consumed fields

- `ReviewDecision` in `ExecCommandApprovalResponse` and `ApplyPatchApprovalResponse`
  includes `approved_mcp_policy_amendment`. The holder answers by value,
  independent of `oneOf` ordering.
- `CommandExecutionRequestApprovalParams.kind` accepts `command` (default)
  or `writeStdin`. Both use the same holder decision. `writeStdin` requires
  `write_stdin_approval`, reported as `under development` and `false` by
  `codex features list`.
- `LegacyAppPathString` and `AbsolutePathBuf` represent paths as strings.
- `ServerRequest` lists ten methods. `McpServerElicitationRequestParams`
  includes `openaiForm`. `ToolRequestUserInputParams` requires `isBlocking`.
- `FileChangeRequestApprovalParams` has no target path. An out-of-root
  `apply_patch` from a `workspace-write` worker produced
  `item/fileChange/requestApproval` with `threadId`, `turnId`, `itemId`,
  `startedAtMs`, `reason` and `grantRoot`. See [the holder's decision](../../../../docs/reference/03-cli.md#the-codex-holder).

## Measurements

`McpServerStatusList-0.156.1-2026-09-25.json` covers the thread override
`config.mcp_servers` with `disabled_tools`. After `initialize`, `thread/start`
and server readiness, the thread-scoped `mcpServerStatus/list` replied
in about 1.1 seconds. It listed only `read_tool` on the probe server and
52 tools on the connected built-in `codex_apps` server.

`DisabledToolsEnforcement-0.156.1-2026-09-25.json` compares two homes
differing only in `disabled_tools`. Both servers returned both tools to
`tools/list`. The thread inventory included only `read_tool` with the key
and both tools without it. Both homes also listed `codex_apps`, enabled by
default. The [participant home](../../../../docs/reference/05-drivers.md#the-built-in-codex_apps-server-stays-off-in-the-participant-home)
sets `[features] apps = false` to exclude it. Neither inventory check
started a turn.

`TokenUsage-0.156.1-2026-09-25.json` is the `event_msg.token_count` record of a one-word
`codex exec` turn in a disposable home. It keeps both usage objects with their six token fields,
`model_context_window` and the `rate_limits` shape. The thread id, the timestamp and the plan
type are left out. On this build the rollout also writes a `token_usage_record` line with the
same six fields, and `task_complete` carries `duration_ms` and `time_to_first_token_ms`. Neither
is part of this record.
