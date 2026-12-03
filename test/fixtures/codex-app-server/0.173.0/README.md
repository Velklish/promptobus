# Codex app-server 0.173.0 schema capture

Generated on macOS on 2026-12-03 using `codex-cli 0.173.0`, `codex app-server generate-json-schema` and the repository's consumed-contract generator. Compared with [0.170.0](../0.170.0/README.md), 14 of 52 consumed schemas changed. The 10 server request methods and their response formats are unchanged.

`environmentId` is optional and nullable on MCP elicitation requests. The [upstream registration key](https://github.com/openai/codex/blob/rust-v0.173.0/codex-rs/codex-mcp/src/server_key.rs) distinguishes thread-wide declarations from environment-specific registrations. The holder's home config lists thread-wide servers. It declines automatic tool approval for a registration with a non-null scope.

Other changes include a thread list filter, model availability metadata, registration scope on MCP tool items and additional error codes. This capture used local schema generation without starting a model session. The [participant configuration measurement](../0.170.0/participant-config.md) belongs to its original binary.
