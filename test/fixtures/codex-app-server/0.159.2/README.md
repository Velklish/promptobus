# Codex app-server 0.159.2

The full schema capture described here is preserved in Git history; only dated evidence and, for the minimum version, the consumed contract remain in this directory.

The 314 generated JSON schema files were captured without edits on 2026-10-01:

```sh
codex app-server generate-json-schema --out <capture-directory>
```

The binary reported `codex-cli 0.159.2`. For 0.158.0 it was the Homebrew binary;
for 0.159.2 it was the binary bundled with the desktop application. The two aggregate
files, top-level requests and responses, and `v1/` and `v2/` modules are the complete
capture. Live evidence JSON files beside them are curated observations, not schemas.
The [fixture index](../README.md) lists the versions exercised by the current contract test.
Historical 0.156.1 evidence remains under its original directory.

[Canonical skills evidence](CanonicalSkills-0.159.2-2026-10-01.json) and
[teamlead isolation evidence](TeamleadIsolation-0.159.2-2026-10-01.json) record the desktop-bundled binary's runs.

[Git metadata write evidence](GitMetadataWrite-0.159.2-2026-10-01.json) records native
worker commits and approver acceptance through the public entry points under default
`workspace-write`, with unchanged owner auth/config and a read-only negative control.
