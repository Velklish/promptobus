# Host

The bus does not search for a workspace. The caller passes `PromptobusHost` (`src/host.ts`) into every function that needs one. See [adr-002-standalone-host-contract.md](../adr/adr-002-standalone-host-contract.md).

## Marker

`kind` is the string `promptobus-host` (`HOST_KIND`). `isPromptobusHost` checks `kind`, `workspaceRoot`, and `commandName`.

## What the host must answer

The table below is pinned to the current `PromptobusHost` declaration in `src/host.ts`: seven fields (five identity fields and optional `strictLaunchPolicy` and `toolsDeclarationMissing`) and 50 methods. The last column records the meaning of a nullable or absent result; an empty array, empty string, `false`, or an object with optional fields absent has the ordinary meaning stated there.

| Member | Signature | Meaning of `null` or an absent answer |
|---|---|---|
| `kind` | `readonly kind: typeof HOST_KIND` | Never absent; it is the host marker checked by `isPromptobusHost`. |
| `id` | `readonly id: string` | Never absent; it identifies this host instance. |
| `commandName` | `readonly commandName: string` | Never absent; it is the command word used in diagnostics and consumer tool names. |
| `version` | `readonly version: string` | Never absent; it is the reader version selected for this host's store. |
| `locale` | `readonly locale: string` | Never absent; it selects the host's presentation locale. |
| `strictLaunchPolicy` | `readonly strictLaunchPolicy?: StrictLaunchPolicy` | Optional strict launch-admission policy (`version: STRICT_LAUNCH_POLICY_VERSION`). Without this policy, launches use `declaredTools()`. |
| `workspaceRoot` | `workspaceRoot(): string` | Never absent; it is the workspace root. |
| `promptobusHome` | `promptobusHome(): string` | Never absent; it is the authoritative task-store home. |
| `findRoot` | `findRoot(cwd: string): string \| null` | `null` means no host root was found for the path; standalone falls back to the resolved `cwd`. |
| `routingPaths` | `routingPaths(): HostRoutingPaths` | Never absent; the returned cache path and overlay list are the routing declaration. |
| `harnessStateHome` | `harnessStateHome(harness: string): string \| null` | `null` means the host names no registry for that harness, so a session operation refuses instead of guessing. |
| `nodePath` | `nodePath(): string` | Never absent; it is the Node executable used for launches. |
| `binPath` | `binPath(): string` | Never absent; it is the host's CLI entry used by participant launches. |
| `layoutBinPath` | `layoutBinPath(): string` | Never absent; it is the entry path written into project hooks. |
| `toolsManifestRel` | `toolsManifestRel(): string` | Never absent; it is the workspace-relative harness declaration path. |
| `skillsDir` | `skillsDir(repoDir?: string): string \| null` | Selected process-skills directory; `null` means none. |
| `pluginDir` | `pluginDir(repoDir?: string): string \| null` | Selected Claude plugin directory; `null` means none. |
| `participantLayoutRoot` | `participantLayoutRoot?(repoDir: string): string \| null` | Native content layout for this repository. Omitted uses `workspaceRoot()`; `null` disables native skill files and visibility settings. Claude plugin delivery is selected separately by `pluginDir`. |
| `pluginManifestRel` | `pluginManifestRel(repoDir?: string): string` | Never absent; it is the workspace-relative plugin manifest path. |
| `busHookRel` | `busHookRel(): string` | Never absent. Nothing is written there any more; it is the path by which `install` recognises and removes a feed hook an earlier version left. |
| `installManifestRel` | `installManifestRel(): string` | Never absent; it is the workspace-relative install manifest path. |
| `pluginSkillsRel` | `pluginSkillsRel(): string` | Never absent; it is the workspace-relative plugin-skills path. |
| `toolsDeclarationMissing` | `toolsDeclarationMissing?: boolean` | Standalone sets this when the configuration omits `tools`. An explicit empty list disables launches. |
| `declaredTools` | `declaredTools(): string[]` | Never `null`; an empty array means the workspace declares no harnesses. |
| `collectRules` | `collectRules(repoDir: string): string[]` | Never `null`; an empty array means no rule files were found for the repository. |
| `planParticipantContext` | `planParticipantContext?(input: HostParticipantContextRequest): HostParticipantContextPlan` | Optional read-only launch preview for context that may require preparation. |
| `selectParticipantContext` | `selectParticipantContext?(input: HostParticipantContextRequest): HostParticipantContextSelection` | Optional task/role selection of exact rules, skill roots and resource files, with reasons and declared required dependencies. Absent preserves unselected collection but refuses an explicit context declaration; selected delivery requires a task id and purpose. |
| `moduleNote` | `moduleNote(repoDir: string): HostModuleNote` | Never absent; the note is `info` or `warn` even when the repository has no module-specific guidance. |
| `resolveRepoModule` | `resolveRepoModule(repoDir: string): HostRepoModule \| null` | `null` means no repository module metadata applies. |
| `reviewSkillDir` | `reviewSkillDir(name: string, repoDir?: string): string` | Selected review skill; a missing path is reported separately. |
| `participantServers` | `participantServers(repoDir?: string, context?: HostMcpAudience): HostServers` | Selected MCP composition; empty `servers` and `external` mean none. `isolateProject` opts out of ancestor project MCP discovery. |
| `participantDenyToolsByKind` | `participantDenyToolsByKind?(kind: StepKind, repoDir?: string): HostMcpToolClassification` | Kind-aware classification for the selected composition. Takes precedence over the role callback. |
| `participantDenyTools` | `participantDenyTools?(role: HostDenyRole, repoDir?: string): HostMcpToolClassification` | Role classification for the selected composition. `{ tools, complete: true }` includes the valid empty classification. |
| `pipeline` | `pipeline?(): readonly HostPipelineStep[]` | Optional member: the owner step, then the gates in order, `{ name, kind, instructions?, qualityFloor? }` each. `instructions` is an absolute path resolved against the install root; it and `qualityFloor` are present only when declared. The standalone host answers it when `promptobus.json` declares `pipeline` and omits it when the key is absent; a declaration that does not hold makes it throw `PromptobusError` `pipeline-invalid` ([§ The pipeline declaration](#the-pipeline-declaration)). Absent, `registryOf(host)` is the shipped role registry ([04-protocol § The role registry](04-protocol.md#the-role-registry)) and the pipeline is the default `worker`, `reviewer`, `approver`. |
| `memorySection` | `memorySection(toolName: (server: string, name: string) => string): string \| null` | `null` means this host has no memory integration section. |
| `resolveRepo` | `resolveRepo(query: string): Promise<HostRepo>` | It rejects with `HostResolveError` when unresolved; it does not return `null`. |
| `repoAbsPath` | `repoAbsPath(nsPath: string): string` | Never absent; the host returns the absolute path for the namespace. |
| `isClone` | `isClone(abs: string): boolean` | Never `null`; `false` means the path is not a clone. |
| `formatCandidate` | `formatCandidate(candidate: HostRepoCandidate): string` | Never absent; it supplies the human-readable candidate text. |
| `inWorkspace` | `inWorkspace(abs: string): boolean` | Never `null`; `false` means the path is outside the host workspace. |
| `cloneOf` | `cloneOf(abs: string): HostClone \| null` | `null` means no clone in this workspace contains the path. |
| `reviewLayoutError` | `reviewLayoutError(kind: 'not-clone' \| 'outside' \| 'no-clone' \| 'cwd-outside' \| 'ask-path', ctx?: { targetDir?: string; repoDir?: string; abs?: string; dir?: string }): string \| null` | `null` means this host has no extra refusal text for that layout case. |
| `defaultBranch` | `defaultBranch(repoDir: string): string \| null` | `null` means Git could not identify a default branch. |
| `freshenRepo` | `freshenRepo(repoDir: string): HostFreshness` | The result is required; its nullable freshness fields mean Git could not measure those fields. |
| `reportFresh` | `reportFresh(result: HostFreshness, label: string): void` | No answer is expected; the host reports or deliberately ignores freshness. |
| `extraEnv` | `extraEnv(): Record<string, string>` | Never `null`; an empty object means no host environment overrides. |
| `privateEnvironmentKeys` | `privateEnvironmentKeys?(env: Readonly<NodeJS.ProcessEnv>): ReadonlySet<string>` | Classify host-only variables in the candidate environment. Managed launches omit them from new owner snapshots and actor environments. Reading an existing snapshot classifies its own keys and refuses if any are private. |
| `resolveToolBin` | `resolveToolBin(name: string): HostToolBin` | The result is required; `bin` may be absent when no launch path is available, and `version` absent or `null` means unread, not old. |
| `readToolVersion` | `readToolVersion?(name: string, bin: string): string \| null` | Optional member, asked only when `resolveToolBin` returned no version for a tool that declares the read; `null` means nothing was read and the version stays unread ([§ Tool binaries](#tool-binaries)). Absent, no version is read. |
| `substituteVars` | `substituteVars(value: unknown): unknown` | `null` may be a legitimate transformed value, not an absent host answer. |
| `formatCommand` | `formatCommand(args: string[]): string` | Never absent; it formats a command for a person. |
| `formatNpx` | `formatNpx(args: string[]): string` | Never absent; it formats a consumer-owned command for a person, never a bus subcommand. |
| `busCommand` | `busCommand(args: string[]): string` | Never absent; it formats a bus command for diagnostics. |
| `busArgv` | `busArgv(args: string[]): string[]` | Never `null`; it returns the complete launch argv without a leading `node`. |
| `guardArgv` | `guardArgv(args: string[]): string[]` | Never `null`; it returns the complete persisted project hook launch argv without a leading `node`. |
| `cloneHint` | `cloneHint(nsPath: string): string` | Never absent; it gives the person a clone command or equivalent guidance. |
| `syncHint` | `syncHint(): string` | Never absent; it gives the command that refreshes project integration. |
| `workerPreamble` | `workerPreamble(ctx: { taskId: string; nsPath: string; branch: string; worktreePath: string }): string` | Never absent; it supplies the worker's host-specific preamble. `worktreePath` is the absolute path used as the worker session's cwd. A host may omit it from its own text: the package's allowed-roots line still names it, and no preamble check refuses that omission. |
| `liveRunNote` | `liveRunNote(nsPath: string): string` | Never absent; an empty string means this host has no extra live-run note. |

`promptobusHome()` is the authoritative task-store path. Store commands use that
answer directly; they do not rebuild `<workspaceRoot>/.promptobus`, because a
host may deliberately choose another home. The host owns diagnostics for its
former workspace paths and stale declared homes. The package performs no
conversion and its host contract has no former-layout member. The engine's
read-only format and unfinished-conversion refusals are described in
[Upgrading a former store](01-overview.md#upgrading-a-former-store).

`formatNpx()` exists for commands owned by the consumer CLI. It must never wrap a bus subcommand: package-owned hints use `busCommand()`, whose host-defined spelling places the command under the bus entry point. The two formatters may happen to return similar text on the standalone host, but they are separate contract members because a consumer host can place its own commands and the bus at different command paths.

## Standalone host

`createStandaloneHost` (`src/standalone.ts`) walks up from `cwd` looking for `promptobus.json` (`HOST_CONFIG`). If the file is missing, the root is the resolved `cwd` and the config is empty.

**A file that holds only repository declarations is passed over.** When the file is a JSON object whose fields are `generate`, `trustedHooks` or both, and nothing else, the walk goes on upward, so a repository that commits one for itself leaves the root, the default store `<root>/.promptobus` and the install root where the install root's own `promptobus.json` puts them, from the repository and from a worktree nested in it. Such a file becomes the root only when no file above it holds anything else; the nearest one is then taken, so a repository with no install root above it is still the root from any of its subdirectories. Any other file stops the walk as before: one with a host field, one with a field this host does not know, an empty object, and a file that cannot be read or is not a JSON object. `install` and `uninstall` find the install root by the same walk (`findHostRoot`).

The shipped CLI uses this host whether the package was installed as a local library dependency or a global command. Both installation forms use the pinned GitHub release in [Install § Package](../guides/install.md#1-package); no npm registry package is available.

It reads: `commandName`, `locale`, `version`, `tools`, `rules`, `mcp`, `skills`, `pipeline` ([§ The pipeline declaration](#the-pipeline-declaration)).

The shipped `bin/promptobus.js` always supplies `commandName: 'promptobus'` and the
package version to `createStandaloneHost`. Therefore `commandName` and `version` in
`promptobus.json` never affect the shipped bin; it does not honor those two fields.

The interface for that file, `HostFile`, declares two fields whose values the standalone host does not read: `generate` and `trustedHooks`; root discovery looks only at whether a file holds anything else. Each belongs to a spawned repository's own `promptobus.json`, which the lift reads by path ([03-cli](03-cli.md) § Spawn, [hooks and trust](../guides/hooks-and-trust.md#a-projects-own-hook-records)) — a generator and the project hook commands a repository trusts belong to the repository being spawned into, and a host describes a workspace, so no host method answers them. It is declared here because this is the interface every other field of that file is named in, and a field named nowhere is the drift `HostToolBin.version` already cost this package once.

`pluginDir()` is `null`, so its absence is not a plugin warning; the participant instead says that this host ships no workspace-skills plugin. `memorySection()` is `null`. The install root is canonicalized once, when the host is created. `workspaceRoot`, the store, `repoAbsPath`, `resolveRepo`'s absolute path and `cloneOf`'s absolute path use that spelling, so a symlink spelling of the install root is the same root. Review of the main checkout is not treated as a worktree. `resolveRepo` accepts a path on disk, not a remote namespace. `pathOutsideRoot` canonicalizes the install root and the candidate, then treats a parent segment as outside. A path that is not on disk yet is compared from the nearest existing directory. `resolveRepo`, `inWorkspace` and `cloneOf` call that predicate. A path that is then outside the install root is refused before it becomes a namespace path. The refusal names that location and the install root, and spawn reports it before the clone check. A directory whose name starts with `..` stays inside, and review of that directory names that clone. A path inside the root is the path from the root, with `/` separators. When the path is the install root itself, the namespace path is that directory's name. `repoAbsPath` joins a namespace path to the install root. `cloneOf` descends from the root to the first directory with `.git`. It returns null for the root and for a directory outside the root. Review refuses that outside directory with `outside`. `reviewLayoutError` knows `not-clone`, `outside`, `no-clone`, `cwd-outside`, `ask-path`; a host that requires a shape of clone (a group/repo pair, a known zone) words that in its `no-clone` text.

<!-- quote:../../src/standalone.ts -->
```text
export function pathOutsideRoot(root: string, candidate: string): boolean {
  const rel = path.relative(canonicalPath(root), canonicalPath(candidate));
  // A parent segment is outside; a directory name that starts with ".." is not.
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}
```
<!-- /quote -->

<!-- quote:../../src/standalone.ts -->
```text
  const root = canonicalPath(found.root);
```
<!-- /quote -->

`routingPaths()` defaults to `cacheFile` `~/.promptobus/model-routing/cache.json` and two overlays, `user` at `~/.promptobus/model-routing.json` and `workspace` at `<promptobusHome>/model-routing.json` — the writable one. Standalone declares no product-policy layer; a consumer inserts its own between those two, read-only.

`createStandaloneHost({ routingStateDir })` accepts an absolute directory for `<routingStateDir>/cache.json` and its sibling `telemetry.jsonl`. The standalone `promptobus` executable takes this option from `PROMPTOBUS_ROUTING_STATE_DIR`. A relative or empty value is refused rather than falling back to the user cache. This changes neither overlay path or precedence, nor harness authentication and session-registry paths. Use a directory owned by the run; this is not an account sandbox.

`harnessStateHome(harness)` answers `~/.promptobus/<harness>` — the path the package used to guess — so a single-user checkout sets no variable and notices no change.

`syncHint()` returns `<commandName> install`.

`guardArgv(args)` is a required member of `PromptobusHost`, next to
`layoutBinPath()`. It returns the complete argv for persisted project guards, without a
leading `node`; `args` starts with `guard`. A host whose command lives below a
prefix includes that prefix in the answer, for example
`[layoutBinPath(), 'promptobus', 'guard', …]`. `guardHookCommand` quotes this
host-provided argv and does not infer a command word. Existing host
implementations must provide this member before calling `install`, `spawn`, or
`review`; otherwise project guard hook assembly throws `TypeError`.

`managedGuardHookCommand(host, identity, platform?)` renders ephemeral owned
launch hooks through `host.busArgv(['guard'])`, using the same Node executable,
quoting and participant identity flags as `guardHookCommand`. Worker, reviewer,
approver, teamlead and reporter assembly use this renderer for every owned hook. Claude
also uses that command for its prompt and tool admission barriers. These hooks
must call the runtime that issued the managed service credential, even when the
Host's installed layout points to another runtime. The default
`guardHookCommand`, `guardHookSettings` and `planHookInstall` retain `guardArgv`.
Foreign project hook classification still recognizes both the persisted and
managed guard commands.

For the standalone host, the default `promptobus` entry retains the established
optional prefix for byte-compatible installs.

`participantDenyToolsByKind(kind: StepKind)` is the optional kind-aware classifier.
`participantDenyTools(role: HostDenyRole)` remains the legacy classifier. The package
calls exactly one: the kind-aware member when present, otherwise the legacy member
with the registry-mapped role. `reads-diff` maps to `reviewer`, and `writes-main-tree`
maps to `approver`; a legacy member never receives a kind string. Both members return
`{ tools, complete }`, where `tools` contains the exact `{ server, tool }`
pairs that the host knows are write tools of its canonical external MCP servers; it
must not infer them from names and must not return the Promptobus bus. The answer is
kind-specific: a host may constrain acceptance without changing the review boundary.

`complete: true` means the host has finished classifying its canonical external
servers, even when there are no write tools. The chosen member must return
`complete: true`. A mechanical reviewer refuses before
launch when the answer is incomplete, or when a host that hands it any server but
the bus has no member. A consumer lifting an approver applies the same completeness
rule to that kind; an incomplete answer is not an empty deny list. The classification
covers every server the host hands the participant, not only third-party ones, and a
complete answer lets the driver translate the pairs into its own deny syntax. That
translation disables only the named MCP tools; it does not choose the participant's
repository sandbox. Codex lifts an approver in its own worktree after the live hook proof
described in [ADR-024](../adr/adr-024-approver-acceptance-in-own-worktree.md).

The approver's package deny list is empty because it needs repository writes and shell
commands for merged-tree gates, squash and archive. The reviewer lists are unchanged.
The standalone host returns `{ tools: [], complete: true }` because its `mcp` map is
opaque and has no external write policy.

This is a breaking shape migration: a legacy array answer is incomplete, so the host
must ship `{ tools, complete }` in the same pin.

This member and the optional `mcpDenyTools` capability flag are contract extensions,
so a host and package release must advance together. When a participant journal from
the newer release contains that capability and an older reader sees the unknown key,
the mechanism marker makes the diagnosis `schema-version-unsupported`: start a new
session rather than repairing a valid journal.

## The pipeline declaration

[Registry tests](../../test/registry.test.mjs) exercise two driver orders without a built-in fallback. A reviewer candidate with an MCP denial flag but no denial method stays ineligible even when it is the only declared candidate. [Host tests](../../test/promptobus-host.test.mjs) separately exercise empty, ambiguous and explicit selections under strict launch policy.

`pipeline` in the installation's `promptobus.json` declares its steps ([ADR-020](../adr/adr-020-role-registry-and-declared-pipeline.md)): `owner`, the one step of kind `edits-tree`, as `{ name, kind }`, and `gates`, the steps after it in the order a piece passes them, each `{ name, kind, instructions?, qualityFloor? }` of kind `reads-diff` or `writes-main-tree`. `instructions` names a file inside the install root, the directory that holds `promptobus.json`, relative to that root. The host carries its absolute path to the selected gate lift.

For a new reviewer or approver session, the lift reads the instructions before routing preflight or participant start and includes the text in the assignment. A missing or unreadable file refuses the new lift with its path named, before the availability cache or task files change. On a repeat lift, a live reviewer receives a new assignment containing the saved instructions if the path still matches. When planning a repeat lift for a live approver, the lift can reuse the saved instructions under the same path condition. It returns without sending another assignment to the approver.

`qualityFloor` is an integer from 1 through 10; absent, the pipeline model fills the kind's default, 9 for `reads-diff` and 7 for `writes-main-tree`. A routed decision uses an explicit declared floor; otherwise it uses the merged catalog-role floor, including an overlay's `qualityFloor.<role>`. The shape is `schemas/v1/pipeline.schema.json`; the model, the default and the rules are `src/pipeline.ts`. The install guide carries an example ([§ 2](../guides/install.md#2-workspace-file)).

Both the declared path and its final target after resolving symlinks must be inside the install root. The loader checks this when accepting the declaration; the lift checks again before reading the resolved file. Links to internal files and directories are supported. If an installation links to instructions stored outside the root, copy the instructions under the root and point the gate there.

If either session dies while the lift plans to reuse it, the plan drops the cached instructions and reads the file before it writes task or launch state. An unreadable file still refuses that new session lift with no partial state.

The host's pipeline and routing defaults cannot change the harness of an existing approver. A different initial selection belongs to an [authorized fresh subject](03-cli.md#approver-harness-recovery), not a rewrite of the old participant.

**Absent, nothing changes.** Without the key the standalone host omits `pipeline()`, so `registryOf(host)` is the shipped registry and the pipeline is `DEFAULT_PIPELINE`: the shipped registry's steps in order, `worker`, then `reviewer` and `approver`. The member is omitted rather than answering those steps because `registryOf` treats both alike, and an omitted member leaves a host without a declaration the host it was.

**Declared, the member answers the steps in order**: the owner first, then the gates, `{ name, kind, instructions?, qualityFloor? }` each. The optional path and floor are handed over only where the declaration supplied them. `registryOf(host)` admits each declared name through `withSteps`; `spawn` uses the declared owner's address. Omitted shipped steps remain in the registry as inactive entries. Address refusals and the MCP `promptobus_send` description and `to` schema list the active recipients from the host's registry. Pipeline order is read from `pipelineOf(host)`, never from the registry: `status` prints it in its task header, `promptobus_task` on its `pipeline:` line, and `models validate` on its own line. `routeLift` routes a declared step name; `promptobus step <name> <path> --task <id>` lifts a named gate after its machine preconditions pass. `review` and `review --approver` lift the first declared `reads-diff` and `writes-main-tree` gates. Only a `writes-main-tree` gate accepts `--brief`.

**What is refused**, each finding naming its field (`pipeline.gates[1].name`):

- a second `edits-tree` step: a gate of that kind, because two writers in one worktree are refused;
- a name declared twice;
- a name outside `[a-z][a-z0-9-]{0,31}`;
- the name of a governance role — `orchestrator`, `teamlead`, `root`, `peer`, `reporter`, `user`, read from the registry;
- an `instructions` path outside the install root, or not a file there;
- a kind outside the three, an owner of another kind, a floor outside 1–10, and a field the shape does not name.

A step that passes these goes through the registry door in declaration order, and the door's own refusals come out on the step's `name`: a shipped name under another kind (`worker` as `reads-diff`), and a name that overlaps a step name in the `<name>-` shape (`reviewer-two`). The schema refuses the shape. JSON Schema cannot say "declared twice", "no such file" or what the registry already holds, so those are refused by the loader and `models validate` alone.

**The verdict is taken at load, and the refusal is spoken at the first use of the registry.** `createStandaloneHost` reads and checks the declaration when it builds the host and keeps the verdict. A refused declaration makes `pipeline()` throw `PromptobusError` with code `pipeline-invalid` and one line per finding, `pipeline-invalid · <path of promptobus.json> · <field>: <why>`. Every surface that derives `registryOf(host)` — the lifts, `send`, the MCP join and send, the guard, `history --participant`, `status` — is refused with that text through the CLI catch, without a stack. `models validate` prints the same lines, which are built in one place, and a command that never asks for the registry, such as `install`, still runs. The host does not throw from its constructor, because `bin/promptobus.js` builds the host before its catch: every command would then die with a stack, and `models validate`, the command a person runs to read the findings, could not print them.

A consumer host that answers `pipeline()` from a source of its own is checked by `models validate` through the registry door, as a finding on the layer `host` at `pipeline()`. The package entry exports what such a host needs to run the same check on its own source and refuse the same way: `readPipeline`, `DEFAULT_PIPELINE`, `pipelineFinding` and `pipelineRefusal`.

## Model-routing paths

`routingPaths()` is the only source of routing paths. By default the cache and the `user` overlay are account-scoped — auth, model inventory and the remaining subscription limit belong to the account the harness binary is logged into, not to one workspace — so they do not hang off `promptobusHome()`, which stays the per-workspace task store. `overlays` is a list, ordered lowest precedence first, because a consumer's shipped policy is a layer between the person's two and a list lets the host place it without another change to the interface. `id` names a layer in diagnostics. A path the host names need not exist: a missing overlay is normal.

**One more file lives in that directory, and the host does not name it.** `promptobus done` appends a participant telemetry record to `telemetry.jsonl` beside `cacheFile` — same directory, same mode `0600`, same account scope ([03-cli](03-cli.md) § Participant telemetry). It is deliberately not a method: it is one leaf inside a directory the host already owns, and a second path to declare would let a consumer put the telemetry of one account beside the availability of another. The consequence for a consumer is that moving the cache moves the telemetry with it — the two are read together by the calibration pass, and a `cacheFile` that changes between releases leaves the old records behind rather than migrating them. The file is the ACCOUNT's, not one workspace's, for the reason the cache is: every checkout on the machine reaches the same logged-in account, and `promptobusHome()` — the per-workspace task store — is not used for it at all.

`routingPaths()` is a required member of `PromptobusHost`, not an optional one: an existing host implementation must add it, and `tsc` says so at the call site rather than at the first routed run. Consumers meet that once, at the release that closes the routing series.

## The writable layer

A layer carries `writable?: boolean`, and exactly one layer carries it whenever any layer is declared. `readLayers` refuses zero and refuses two, naming the layers it found; a host that declares no overlay at all declares nothing to write, which is lawful and is what a consumer with no overlays has.

The refusal is at the DECLARATION and not at the write, for the reason `harnessStateHome` refuses instead of guessing: a host that names layers and no writable one has an incomplete declaration, and a person who learns that from `models strategy --set` learns it after making the edit it refuses to keep. Two is the same fault from the other side — with two, which file the tool writes would depend on iteration order, and the loser's copy would sit on disk saying something nobody set.

**The writable layer is state, not configuration, so it must not be a file anybody commits.** The standalone `workspace` layer lives at `<promptobusHome>/model-routing.json`: `models strategy --set` writes its default there and `--clear` removes that key (`lib/models.js` `strategyCommand`; [ADR-005](../adr/adr-005-ten-point-scale-absolute-bands-calibrate.md)). The file is per-workspace, outside the repository root. `<workspaceRoot>/model-routing.local.json` is no longer read, and there is no fallback: two paths under one layer id would make the file a person edits depend on which of them exists. A consumer keeps the layer wherever its own state lives, under the same one condition.

The cache and the `user` overlay are untouched by this and stay account-scoped: `promptobusHome()` names the workspace layer and nothing else.

**One command writes a layer that is not the writable one, and it is named here so the rule above stays readable.** `promptobus models calibrate --write` merges calibrated `ratings` into the layer whose id is `user` ([ADR-005](../adr/adr-005-ten-point-scale-absolute-bands-calibrate.md)). It is deliberately not the writable layer: a rating is a property of the account, which runs the same models in every workspace, while the writable layer is per-workspace state. The exception is that narrow — only that command, only the `ratings` block, and only after its text proposal has been printed and the person has agreed to those exact lines — and it changes nothing about "exactly one writable layer", which still governs everything the tool writes on its own. If a higher layer already names a tuple/rating pair being written, a successful write warns with that layer and pair because the `user` value is shadowed; the JSON outcome reports the same pairs in `write.shadowedBy`. Without a terminal, `--write` without `--yes` refuses even when no rating would move; in text mode that refusal follows the proposal, while `--json` raises it before its document. A host that declares no `user` layer refuses that write, naming the layers it does declare.

A host should mark the highest-precedence layer. When a higher layer already names a strategy default, a successful `--set` warns that the new value is shadowed and names that higher layer. `models validate` prints which layer is writable beside its path, and reports a declaration that is not exactly-one-writable as a finding — the command a person runs to check their stack must not say it holds while `models` refuses to run on it.

See [adr-005-ten-point-scale-absolute-bands-calibrate.md](../adr/adr-005-ten-point-scale-absolute-bands-calibrate.md).

## Harness state homes

`harnessStateHome(harness)` names where the package keeps its own session registry for that harness — the records `inspect`, `stop` and the wake path read and write. Account-scoped for the same reason the routing cache is: a session a harness keeps alive belongs to the account its binary is logged into, not to one workspace.

Precedence at the call site is `PROMPTOBUS_<HARNESS>_HOME` from the environment, then this method, then a refusal that names both. There is no default. The default is what went wrong: the package fell back to `~/.promptobus/<harness>` when the variable was unset, and a consumer that had named its own variables instead had two harness registries writing into the operator's real home while `inspect` read the sandbox — two halves of one test in different directories, with no error anywhere. A named refusal costs one message. The Codex driver's operator-facing `participant threads` phrase resolves this same home when it prints the registry path; if neither source answers, it names the source rather than guessing a default.

Registry reads propagate that `GateError` rather than answer empty, as do direct driver calls to `inspect`, `stop` and `activate`; `gone`, `null`, `[]` and “no session record in the registry” are reserved for a home that was resolved and then contained no matching readable record. The aggregate `snapshotSessions` path deliberately degrades every driver error to `unknown` so one participant cannot take down `status`, `done` or the supervisor; a `GateError` refusal is carried into that unknown as its reason, so `status` names the variable and `harnessStateHome` instead of dropping the refusal, while other driver errors remain reasonless. The wake-side `registerWake` and `sessionPrefix` paths retain their deliberate safety catches too. Those three exceptions are the current boundary, not an empty-registry answer.

`harnessStateHome()` is a required member of `PromptobusHost`, the second the routing series adds: an existing host implementation must add it, and `tsc` says so. Consumers meet both once, at the release that closes the series.

The host is bound for the process by `runPromptobus` (and by `hostOf` for the package's own helper), because the registry helpers are called from places with no host in reach — `inspect(ref)` takes a ref and nothing else. Two hosts in one process share that binding and the first one wins — a host bound later cannot move the registries out from under a run already going. The same two doors make a second binding of the same kind, the host's `resolveToolBin` for the calls a driver makes after a lift ([05-drivers § The harness binary after a lift](05-drivers.md#the-harness-binary-after-a-lift-the-lifts-door-not-path)), and the first host wins there too. Those two are the exception to "no process-wide singleton".
The source is `lib/cli.ts` (`runPromptobus`); the runtime build emits `lib/cli.js`.

### Shared-service Host factory

`runPromptobus(argv, options)` accepts the additive option
`createHost({ cwd, env }): PromptobusHost | Promise<PromptobusHost>`.
`service run` requires it; the standalone binary supplies its own factory. An
embedding consumer supplies the same consumer-owned construction used by its
normal entry point, using the requested client directory and environment. Host
callbacks are constructed locally rather than serialized into a credential.
The environment argument is a frozen `Readonly<NodeJS.ProcessEnv>` snapshot;
construct a separate environment object when the consumer needs derived values.
Existing commands and minimal help/version Hosts keep their inputs.

Each client retains its Host, canonical cwd, environment, fixed authority
coordinates and read ceiling. A request cannot select another Host or expand
its grant through headers. The service checks common harness homes/executables
when admitting a client instead of silently moving process bindings. Consumers
keep a consistent polling/account environment; common paths alone do not prove
all account state interchangeable. Identity and wake operations use the client's
explicit context and lexical identity scope without switching process globals.
The synchronous task cache is never held across an asynchronous request.

Lifecycle commands and preflight-first crash recovery are described under
[Shared service](03-cli.md#shared-service). Package specifiers, PromptobusHost
method signatures and the emitted CLI paths are unchanged.

## Tool binaries

`resolveToolBin(name)` receives the name a driver DECLARES, and that is the name of the binary, not of the harness. For Cursor those differ: the harness is `cursor`, the binary is `cursor-agent`. It said `cursor` until 2026-09-05, and the standalone host — which hands a name back without searching — sent that through `PATH` into an operator's own `~/.local/bin/cursor`. A host that switches on the name meets `cursor-agent` at the release that closes the routing series; `--harness cursor` and the `tools` list are unchanged.

When a driver supplies an environment to `run`, that same environment governs command resolution as well as the child process. On Windows, `planRun` reads its `PATH`, `PATHEXT` and `ComSpec`, and the execution trace reads the same `PATH` and `PATHEXT`; `process.env` is only the fallback when the caller supplies no `env`. A host may therefore return a bare binary name without defeating a caller's sealed or deliberately reduced `PATH`.

Cursor's stop path re-resolves its binary with the preference `cursor-agent`, then `agent`, then `cursor`, searching `PATH` and the known install directories (`~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`). The environment passed to `stop` controls both that resolution and the `persist stop` command, so teardown does not silently resolve against `process.env` while executing with another environment.

`HostToolBin` answers `ok`, `bin`, `version`, `note`, `warn` and `reason`. The launcher executes `bin`. A real managed Claude launch also uses `version` for admission. If the Host supplies no version, the lift asks `readToolVersion`. Admission requires a parseable Claude version of at least 2.1.295, as specified in the [driver contract](05-drivers.md). Unmanaged launches do not require that managed-service threshold. Dry runs do not probe the binary. **`version` is optional, accepts `string | null`, and absent or `null` means UNREAD, never "old".** A string holds the binary's own version as the host read it — the raw `--version` line — and a host that does not probe versions may omit it or return `null`.

For Cursor, the classified host-MCP deny preflight uses a nonblank
`tool.version` on the descriptor it receives, otherwise it probes
`<bin> --version`. The normal `review` path normalizes the descriptor first:
it resolves Cursor's executable and replaces the Host's version hint with its
own read. Before pointwise enable, the driver probes the selected executable
again without trusting the preflight version. Bus-only launches skip this deny
check because they enable no classified host MCP server; ordinary executable
resolution and version reporting are separate. See the
[Cursor reviewer deny contract](05-drivers.md#cursor-reviewer-deny-layer).

The [Host suite](../../test/host.test.mjs) dynamically discovers driver and availability adapter source files, adds `lib/harness-home.ts`, deduplicates source paths and scans for `HostToolBin` readers. It currently asserts 5 source readers, not a fixed number of drivers or adapters. A changed count calls for investigating which reader was added, removed or missed by the scan, and whether its field accesses are covered, before adjusting the assertion. The lift's own reader (`sayTool` and the refusal in `lib/spawn.ts`) is outside that scan.

**The standalone host does not start a binary inside `resolveToolBin`.** That member stays synchronous and returns the name at once. A `spawnSync` there would block every caller — a lift, a review, a stop, a state query — and, if an adapter called it during the race, it would stop the single budget timer that caps the whole probe. The version read is the optional `readToolVersion(name, bin)`, and it does not switch on the name: it runs `<bin> --version` with a 5 s ceiling and returns the raw stdout line, or nothing. The package asks it only for a tool whose driver and adapter declare `readsVersion`. Claude declares it. The preflight asks before the probe race, and a real lift asks once when the resolved bin still has no version, before option validation and provenance reporting. `--dry-run` does not ask. A usable line is remembered for that host; a timeout, a non-zero exit, or an empty answer is not, so the next ask tries again. Cursor and Codex do not declare the read, so their proven-version warnings stay silent under this host — the boundary of the decision that named `claude --version`. A consumer host that fills `version` from its own `resolveToolBin` is not asked.

## Live script entry

The executable scripts under `scripts/live-*.mjs` run only when the file is the process entry point: `node scripts/<script>.mjs`, with the flags in [contributing § Participant live scenarios](../guides/contributing.md#participant-live-scenarios). That command is the live route. It leaves `PROMPTOBUS_STUB_BIN` unset and resolves harness names on `PATH`.

A syntax check is `node --check scripts/<script>.mjs`. It parses the file and runs nothing. Importing the file is a refusal: the module throws `LIVE_SCRIPT_IMPORT` before any harness binary is probed, and no session starts.

During the release canary's live loop, the wrapper owns one direct child in a separate process group. It forwards the first INT, TERM or HUP to that child and waits up to 15 seconds. A timeout reports `termination UNKNOWN`. Even confirmed wrapper-child exit does not establish that every native session stopped: on interruption the canary retains the installed workspace and output, and its unresolved marker prevents a later canary sweep.

Without a signal, the canary removes its workspace only after the child exits zero with a final `safe: true` cleanup receipt and the wrapper confirms session, process and path cleanup. A failed version check still makes the report red even when cleanup was confirmed. The wrapper records completion only after writing the report. Beyond the age and count thresholds, sweep requires a completed report for that exact directory, a dead owner and only the expected report files. Unmarked older reports and unfinished runs stay in place.

For the registry check, the canary reads `claude agents --json` afresh and applies the live E2E cleanup parser to the raw response. A bare array, `{ "agents": [...] }` or `{ "sessions": [...] }` supplies a list. `[]` confirms zero sessions; `{}` supplies no list, so the canary retains the workspace and pack with the unresolved marker.

<!-- quote:../../scripts/live-entry.mjs -->
```text
export function refuseImportedEntry(metaUrl, argv = process.argv) {
  if (isDirectLiveEntry(metaUrl, argv)) return;
  const file = fileURLToPath(metaUrl);
  const error = new Error(
    `importing ${file} does not start it; node --check ${file} is the syntax check, and node ${file} is the live route`,
  );
  error.code = 'LIVE_SCRIPT_IMPORT';
  throw error;
}
```
<!-- /quote -->

A stand is the approved stub entry. Before it spawns the script it proves each harness name is a stub in one directory and each state home is that stand's directory, outside the user homes `.cursor`, `.codex`, `.claude` and `.promptobus`. The spawn sets `PROMPTOBUS_STUB_BIN` to that directory. The script resolves those names only inside it, probing with that directory alone on `PATH`. A missing stub refuses. The refusal does not consult a later `PATH` entry, so an installed binary is not a fallback.

After that proof succeeds, the script replaces `PATH` with the stub directory before any raise, and sets `PROMPTOBUS_CURSOR_INSTALL_DIRS` empty. A Cursor stand requires `cursor-agent`, `agent`, `cursor` and `tmux` in that directory, because the raise searches those names in that order and then the install directories. Codex and Claude stands require `codex` and `claude`. The suite path seal, when it is set, is the only other `PATH` entry: that directory lists `git` and the other non-harness tools and omits the harness names. No earlier inherited entry remains, so a detector or an installed binary ahead of the stub is not executed.

<!-- quote:../../scripts/live-entry.mjs -->
```text
  env.PATH = sealedStubPath(env, binDir);
  env[INSTALL_DIRS] = '';
  return { stub: true, ok: true, tools };
```
<!-- /quote -->

<!-- quote:../../scripts/live-entry.mjs -->
```text
    return { ok: false, reason: `${name}: stub missing in ${root}; refusing to search PATH` };
```
<!-- /quote -->

## Launching a process

Source: `lib/exec.ts` — `run`, `runAsync`, `planRun`, `resolveCommand`, `quoteCmdArg`, `buildCmdLine`.

External processes use the shared process boundary, and argv stays an array everywhere. `shell: true` is not "the same, but through a shell": on Windows Node builds `cmd.exe /d /s /c "<file> <space-joined arguments>"` with `windowsVerbatimArguments` and adds no quotes of its own, so an argument with a space splits in two, a newline cuts the command, and `& | ^ < >` execute. The three routes are therefore POSIX — `spawnSync` or `spawn` with no shell; Windows and `.exe` — the same process API on the resolved path; Windows and `.cmd`/`.bat` — `cmd.exe` with a command line built here, because Node will not launch a batch file directly (EINVAL since CVE-2024-27980). Resolving the path also brings `ENOENT` back to life: under `shell: true` `cmd.exe` always started, and instead of "not found in `PATH`" returned code 1 or 9009 with junk in stderr. `runAsync` is the awaited twin of `run` for a caller whose own budget must bound the child: the plan, the output ceiling and the result shape are the same, but the caller's event loop keeps running, and `timeoutMs` ends the child by a signal instead of blocking on it — a budgeted stop must cut a hung harness command off, not wait it out.

`runAsync` refuses Windows `.cmd` and `.bat` commands with `ERR_ASYNC_BATCH` before spawning a wrapper. Killing `cmd.exe` does not terminate its descendants, so this route cannot provide cancellation. Use a native binary (`.exe`) for asynchronous execution. The synchronous `run` batch route is unchanged. Cursor persist-stop retains the refusal diagnostic and uses its owned-pane fallback; a refused command is never reported as having run. The timeout bounds the immediate native child, not an arbitrary descendant tree.

`cmd.exe` cannot carry `\r`, `\n` or `%` at all — `%` expands to a variable before any quoting (`^%` does not save it, `%%` works only inside a batch file) and a newline ends the command — so a command line containing one is refused rather than truncated.

A batch-file argument is parsed twice: by `cmd.exe`, then by the CRT of the program the batch file calls through `%*`. Hence the three rules of `quoteCmdArg` — always quote; double a quote as `""`, because both parsers understand that and `\"` is not a quote to `cmd.exe`; double the backslashes before a quote by CRT rules, or `C:\dir\` eats the closing quote.

The flags of `buildCmdLine` are load-bearing: `/v:off` turns off delayed expansion, without which `!VAR!` expands even inside quotes when `DelayedExpansion` is set in the registry; `/d` suppresses registry AutoRun; `/s` strips the outer quote pair; `/c` runs and exits.

`resolveCommand` searches `PATH` only. `CreateProcess` starts with the current directory, so a `claude.exe` planted in a repository would beat the system one; the `;` separator is written literally because `path.delimiter` is `:` on POSIX and the function is also called with `platform: 'win32'` from tests. `PATHEXT` is read uppercase and glued lowercase, so the resolved path stays predictable both in an error message and when compared with `.cmd`/`.bat`.

## Consumer identity inside a harness

`commandName` is not only what a printed command line says. For Codex it is the namespace the participant's own MCP tools live in: the `config.mcp_servers` override merges with the operator's personal config by field, so one name carrying two transports fails the whole config load, and the package moves its records into a namespace the personal file does not use. That namespace is `<commandName>-`. The tool name the participant is told is the key as Codex exposes it: Codex sanitizes the key, every character outside `[A-Za-z0-9_]` becomes `_`, so under a CLI named `acme-tools` the config key is `acme-tools-promptobus` and the participant reads `mcp__acme_tools_promptobus__promptobus_send` (measured on codex-cli 0.146.0). Told the raw key, a participant calls `tools.mcp__acme-tools-promptobus__promptobus_send(...)` inside Codex's `exec` harness — a subtraction, not a property — and the call fails in 0 ms with no text before any server is reached.

Two values have to agree: the config key the detached holder writes, and the tool name the prompt tells the participant to call — the second is the first passed through Codex's sanitization. They are one function called twice — the driver builds both from `codexMcpPrefix(host)`, and `codexToolSegment` is the only place the sanitization lives. The prefix reaches the holder through the session record, not through a host: the holder is a separate process handed one record file, and there is no host in it to ask.

A third place names the same key: the wake text, which tells a participant to fetch its mailbox. It has no host either — a notification carries a task and an address and nothing else — so it takes the prefix off the same record. A record written before the prefix moved onto it carries none, and waking it refuses with the line the stale-holder branch beside it uses: lift the participant again. Nothing guesses a prefix, because a guessed key names a tool the session does not have.

That is why `DriverPhrases.tool(server, name, host)` takes a host. A driver whose spelling does not depend on the workspace ignores the argument — Claude Code and Cursor do. Two hosts with different `commandName` in one process produce two different namespaces. This lookup uses the passed Host, not the shared native helper bindings.

The spawn path chooses a readable participant session name from the work-slice title (`Worker: <title> (<MMDD-HHMM>)`; a reviewer uses `Review:`), stores it as `sessionRef`, and passes it through a driver-owned name seam when the harness accepts one. Codex applies that value with `thread/name/set`; its thread id remains harness-owned and is the lookup handle. A Codex record written before the name field existed falls back to `promptobus:<task>:<address>`, keeping older sessions addressable while new lifts remain readable. Cursor still lets the harness invent its persist session name.

## Session identity

The command and stdio identity rules in this section remain separate from
[managed HTTP admission](#managed-http-launch-environment). The README states
the tool-access boundary:

<!-- quote:../../README.md -->
Managed participant HTTP tools require the owner-realized actual native ID; a planned UUID or session-record pointer alone grants no tool access.
<!-- /quote -->

For a managed Claude reconnect, a missing client record does not tell you whether the generation check worked. The [unit fixture](../../test/managed-claude-genesis.test.mjs) keeps tokenless client metadata present and changes only `ref` or only `launchId` at the shared pointer. It checks a retired client separately. For the successor it supplies an initialized connection record and checks the participant journal before native startup evidence is published. These are synthetic inputs, including the unreadable registry observation; they do not establish a live reconnect, a public relift or native Stop.

At the native child boundary, all four drivers remove inherited `BB_THREAD_ID`,
`BB_ENVIRONMENT_ID`, `BB_PROJECT_ID` and `BB_THREAD_STORAGE` using the shared
`PARENT_SESSION_ENV` list. These identify the parent, not the child.
`BB_CLI`, `BB_SERVER_URL`, `BB_HOST_DAEMON_PORT` and unrelated values are retained.
Explicit caller-supplied child values merge after removal. BB SDK-managed threads
keep their authenticated SDK context; this filter runs only in native driver
`sessionEnv`. The constrained reviewer app-server keeps its separate private
environment security boundary ([ADR-029](../adr/adr-029-bb-constrained-codex-reviewer.md)).

**Who a session is comes from its driver, not from one harness's variable.** `DriverOptions.identityVar` names the environment variable a harness uses to name its own session, or `null` when it has none: `CLAUDE_CODE_SESSION_ID`, `CURSOR_CONVERSATION_ID`, `CODEX_THREAD_ID`. Task ownership, `claim`, the warden's claim and the loop guard all read the answer — 23 call sites across 8 modules — and until [ADR-019](../adr/adr-019-session-address-per-task-lands.md) every one of them read the first of those three directly.

**The member answers for ONE path, and the distinction is measured rather than cautionary.** It answers for a command the session runs. In measured Codex 0.156.1 and `cursor-agent` 2026.09.26-dd393fe MCP children, none of the three command-path identity variables arrived. A generated participant bus entry supplies a separate session-record pointer; an entry without that pointer names no session. On the command path the old reader was worse than empty: a live Codex participant's environment carried its orchestrator's `CLAUDE_CODE_SESSION_ID`, and the reader returned the parent's id as the participant's own.

**A Codex shell command is that command path, and it does carry the variable.** On codex-cli 0.156.1 a shell command inside the session has `CODEX_THREAD_ID` set. With the Claude and Cursor identity variables absent, the resolver returns that id and `status` prints it as `owner`. What a process whose environment carries the variable does at the owner gate is [03-cli § ownership](03-cli.md#ownership--the-owner-gate-of-done-stop-and-dismiss).

**The MCP child path was measured on 2026-09-26, without a model turn.** Codex 0.156.1 started a configured probe server through `app-server --stdio` and `thread/start`; `cursor-agent` 2026.09.26-dd393fe started one through `mcp list-tools`. The Codex child had 17 environment names and the Cursor child 14, including seven names set explicitly in each probe entry. Neither child received the parent's sentinel, `CLAUDE_CODE_SESSION_ID`, `CURSOR_CONVERSATION_ID`, `CODEX_THREAD_ID`, `PROMPTOBUS_CURSOR_SESSION` or `PROMPTOBUS_CODEX_SESSION`. Each probe entry named a throwaway `PROMPTOBUS_HOME` and task, but no session-record pointer. The probe then called the real `promptobus mcp` under that exact child environment: `promptobus_mailbox` on an owner-bound `orchestrator` address printed the no-identity line and a copy, and the one original remained unread in each store. This measures those two launch paths and this entry shape; a generated participant entry carries its record pointer as described below.

The manually registered orchestrator MCP entry in [Install § MCP server](../guides/install.md#3-mcp-server-for-the-orchestrator) has that no-pointer shape. The guide names each harness's project file and keeps this identity limit visible when it describes setup; project hook installation does not register the MCP entry.

**Two claimants are refused, never picked.** `resolveSessionIdentity` gives the id when exactly one declared variable is set; `null` when none is; and `null` naming both claimants and their variables when two are — that pair is the leaked shape above, and choosing between them would hand out someone else's id. A silent preference for one variable would be worse than the refusal: it would hand the participant an identity that is not theirs. The contested case is warned once per process so the leak is readable; an environment that names no harness is a legal state and is not warned about, its reason staying on the resolver's `why`.

**The two nulls are different states and carry different names.** `reason` is `resolved` when there is an id, `none` when nothing in the environment names a session, `contested` when more than one variable does, and `contested-records` when more than one MCP session record does. Nothing and too much take opposite repairs. A caller used to have only `why` prose to tell them apart: the direct `worker` ↔ `approver` route refused two variables with the words “the calling harness supplied no session identity”, and its reader went looking for a variable that was there twice over. Both contested reasons now name the variables found and say to clear the environment down to one of them — what is missing is nothing, what is extra is a variable. The `none` wording is unchanged: there, identity really is absent.

**The resolver is injected, not imported, and the registry injects itself.** `lib/drivers.ts` binds it with `bindSessionIdentity` at import — the shape a driver already uses to bind participant-home removal into the session store — so whoever loads the registry can answer. `lib/cli.js` binds it explicitly too, beside `bindHarnessHomes`: its command modules are imported dynamically and not all of them load the registry. Every driver imports `lib/store.js`, so the back edge is a real cycle — with a direct import the package loads when `store.js` is the entry module and dies with `ReferenceError: Cannot access 'CLAUDE' before initialization` when a driver module is. Unbound, the core answers `null` and says once that no registry is bound; it never falls back to reading a variable itself.

**The MCP path has a separate, record-backed member.** `DriverOptions.mcpIdentity`
declares the environment variable carrying an absolute session-record path and the field
that carries its harness id, or `null` when the harness supplies no such proof. Codex
declares `PROMPTOBUS_CODEX_SESSION`/`threadId`; Cursor declares
`PROMPTOBUS_CURSOR_SESSION`/`chatId` and puts that pointer into its generated bus MCP
entry because Cursor replaces the child's environment. Claude declares `null` and keeps
using its command-path identity.

**A readable record is not sufficient.** Its pointer is accepted only when the
record's `home` and the process declaration pass through the shared physical path
canonicalizer to the same place; `task` and `address` remain exact identifiers with no
path aliases. Normalizing at the read boundary admits existing records written through a
symlink without weakening the refusal for another physical home. Missing, unreadable or
differently bound records leave identity null. The harness id may still be null: the
participant record already carries the pointer before launch. The server refreshes proof
for each tool call. [ADR-019](../adr/adr-019-session-address-per-task-lands.md)

**Claude Code's pointer proves a binding, not an identity.** Its MCP child carries
`CLAUDE_CODE_SESSION_ID`, so identity stays on the command path; what the child cannot
show at its first handshake is that the participant record names it. `claude --bg`
2.1.284 ignores the `--session-id` a lift passes, so the record still holds the chosen
UUID when the handshake arrives. A lift that binds before launch — the worker,
reviewer, approver and reporter lifts — therefore writes a session record beside the
participant's mcp-config, `workers/<file stem>.session.json` with mode `0600`, naming
`home`, `task` and `address` with `sessionId: null`; it adds the path to the participant
record as `metadata.sessionRecord` and to the bus entry as `PROMPTOBUS_CLAUDE_SESSION`.
At `join`, before the binding gate, `bindHandshake` accepts the pointer only when the
record proves the same physical home and the exact task and address, the participant
record names the same path, and the record's `sessionId` is `null` or the session's own
id. Under the task lock it then writes that id into the session record and into the
participant record's `sessionId`, so the unchanged gate hands the contact point over at
the same handshake. The first proven handshake binds and nothing rebinds after it: a
later handshake with another id is refused, kept in the record's `refused` list, and
printed by `status`. A relift writes the record afresh. A teamlead gets no pointer, since
its ownership of the child `orchestrator` moves with the rebind its lift applies after
launch; its first bus call after the rebind hands its point over.

**The order the pointer relies on was measured, not assumed.** On Claude Code 2.1.284,
on 2026-10-04, two background sessions ran with a probe MCP server that only logged.
The probe received `initialize` 0.96 and 1.12 s before the first turn's
`UserPromptSubmit` hook; with its reply held for 8 s, the turn started 7 s before the
reply, so the turn does not wait for the handshake, but the request precedes it. A
subagent's tool call reached the same probe process with no second `initialize`, and the
subagent's shell carried the parent's `CLAUDE_CODE_SESSION_ID`: a subagent presents no
handshake of its own. `claude agents --json` named the session's own full id in
`sessionId`, the one the post-launch persist checks a handshake binding against
([03-cli § The session id after a lift](03-cli.md#the-session-id-after-a-lift)).

## Passing the host

`lib/cli.js` refuses to run without `host.commandName`. The adapter helpers
`promptobusHome` and `resolveIdentity` in `lib/store.js` also require a host.

## The host integration entry point

Source: `lib/integration.ts` and `lib/integration.d.ts`, its types. Specifier: `promptobus/integration`.

A host that embeds the bus renders its own install, diagnoses its workspace and quotes lines the package prints. It reads those values and operations here, not from package files. The entry points in `package.json` `exports` are the whole supported surface: an import of `promptobus/lib/…`, of `promptobus/dist/…` or of the package manifest fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`, and a file URL built from the package directory reads a layout that can change in any release.

| Name | Input | Output |
|---|---|---|
| `PACKAGE_VERSION` | — | The version in the installed `package.json`, for a host that compares it with its own pin. |
| `PROMPTOBUS_TOOLS` | — | Frozen list of the MCP tool names the bus server declares. |
| `PROTOCOL_VERSIONS` | — | Frozen list of the MCP protocol versions the server serves, latest first. |
| `PRUNE_DEFAULT_DAYS` | — | The age threshold of `done`'s journal retention, in days. |
| `KNOCK_TEXT_MAX` | — | The character budget of one warden notification. |
| `MAILBOX_UNREAD_MARK`, `BRANCH_CHANGED_MARK` | — | Headers `status` prints. |
| `WORKTREE_BRANCH_TEMPLATE` | — | The branch name `spawn` gives a worktree, with its placeholders. |
| `npmCiCommand()` | — | The dependency install command a fresh worktree gets. |
| `DRIVER_DECLARATIONS` | — | `{ fallback, drivers }`: for each shipped harness, a deep-frozen copy of its driver's `id`, `capabilities` and `options` ([05-drivers](05-drivers.md)). No driver methods are exposed. Legacy readers retain `fallback: string` (`claude`). It grants no launch permission. |
| `DRIVER_DECLARATIONS_V2` | — | A frozen `{ drivers }` view of the same data. Pass the selected ID to `driverFor` from `promptobus/driver`. If this export is missing, stop before opening the bus. Its presence says nothing about launch policy support. |
| `checkWake(harness?, env?)` | A harness id, legacy `claude` for omitted or null input (diagnostics only); an environment, `process.env` when omitted | A promise of `{ harness, endpoint, ok, error }`: that driver's wake-channel smoke. It sends no message. A driver that declares no smoke answers `endpoint: null`, `ok: false`, `error: 'no wake channel declared'`. An unknown harness throws. |
| `INSTALL_TARGETS` | — | `{ claude, cursor, codex }`, each `{ hooksRel, skillsRel }`: where `install` writes that harness's hook file and the package skills, relative to the project root, with the platform's separator. |
| `SKILL_OWNERSHIP_MARKER` | — | The line that marks a skill file the package wrote. |
| `packageSkills()` | — | The shipped skills sorted by name, `{ name, files: { rel, abs, buffer, text }[] }[]`. A missing or empty skills directory, or a symlink in it, throws `GateError`. |
| `planHookInstall(host, root, harnesses, options?)` | A host with `nodePath`, `guardArgv`, `busHookRel` and `installManifestRel`; the project root; the harnesses to install for; optional `{ rootProfile }` from the approval below | `{ writes, owned, ownedSkills, unproven }`, below. |
| `planHookIntents(host, root, harnesses, options?)` | The same host, an absolute layout root, the harnesses to describe, and optional `{ rootProfile, profileOwnerRoot }` | The native callbacks below, before any hook file is read or written. |
| `approveCodexRootProfile(host, { id, nativeStore }, env?)` | A full owner Host, a scoped profile ID and an absolute native account-session directory; `process.env` when omitted | A promise of `{ profile, root, home, busUrl, server, startHook, execPlanCommand }`, scoped to the canonical workspace, store and runtime. Approves private owner state and ensures the service. `server` contains an HTTP URL and headers-helper command; `startHook` is the ordered command; `execPlanCommand` is the owner-preflight command prefix. No bearer is returned. See [BB Codex root profiles](#bb-codex-root-profiles). |
| `approveStandaloneRootProfile(host, { id, harness, nativeStore, executable }, env?)` | A full owner Host, scoped profile ID, `codex` or `claude`, absolute native store and direct native executable | An additive process-owned profile descriptor with `mode: 'standalone'`, `harness`, canonical scope, HTTP `server`, ordered `startHook` and `execPlanCommand`. It returns references without a bearer; see [standalone root profiles](#standalone-root-profiles). |
| `inspectInstallRootOwnership(root)` | An absolute project root | An ownership snapshot or a refusal. |
| `withInstallRootOwnership(request, prepare)` | Owner, mode, operation ID and a preparation callback | A promise of the transaction outcome or a refusal. See [install root ownership](#install-root-ownership). |
| `inspectStoreMigrationState(home)` | A store home path | `{ status: 'ok', home }` or `{ status: 'unfinished-migration', home, marker, reason }` (`'migrating-dir'`, `'migrating-lock'` or `'migrating-marker'`). Read-only check over lexical and physical paths using `lstat`, shared with `openEngine` ([01-overview](01-overview.md)). |
| `inspectGitExclude(checkout, rules)` | An absolute checkout root and a list of rules | A promise of the inspected rule states or a refusal. |
| `applyGitExclude(checkout, changes)` | An absolute checkout root and a batch of conditional rule changes | A promise of the resulting states or a refusal. See [shared Git exclude rules](#shared-git-exclude-rules). |
| `routingDiagnosis(host, { now? })` | A full host; the clock, `Date.now()` when omitted | A promise of the routing report, below. |

### Install root ownership

Use `inspectInstallRootOwnership(root)` to read the canonical absolute path, its decimal-string `dev` and `ino`, and the version 1 marker in `.agents/promptobus-install-owner.json`. A valid unmarked directory returns `{ status: 'inspected', snapshot: { root, rootIdentity, marker: null } }`, including an older managed workspace. Inspection creates no files.

Wrap the complete project transaction in `await withInstallRootOwnership(request, prepare)`. Pass the absolute root, owner (`workspace` or `standalone`), operation ID, and mode. The shared directory lock at `.agents/promptobus-install-owner.lock` covers preparation, asynchronous application and the final marker update. The writer holds the root and metadata directories open. It verifies the device and inode of their kernel-provided addresses before creating the lock and checks the named parent again after waiting. This requires `/.vol/<device>/<inode>` on macOS or `/proc/self/fd/<fd>` on Linux. An unavailable address, including on Windows, returns `unsafe-root` before the writer starts the transaction. Inspection can still read a root with a verifiable identity.

| Mode | Required state | Result before application |
| --- | --- | --- |
| `write` | Unmarked, or active for the caller | `pending` for the caller and operation ID |
| `handoff` | Active for the caller; supply the other owner in `to` | `handoff` recording `from`, `to` and the operation ID |
| `recover` | Unfinished; same original owner and operation ID | Preserves the unfinished marker |

In `prepare(snapshot)`, verify all affected outputs and their provenance without writing. Return `{ status: 'refused', reason }` on conflict or `{ status: 'prepared', apply }` for a verified plan. The API publishes the unfinished marker before calling `apply()`. The writer returns one of these outcomes.

- `{ status: 'committed', value }` makes the owner active. Handoff makes the recipient active. A complete uninstall can add `releaseOwnership: true` after verifying that its managed set is empty.
- `{ status: 'rolled-back', restore: 'active' | 'absent', reason }` restores the state the writer proved from its operation records.
- `{ status: 'unresolved', reason }`, a thrown apply error or a failed final marker update requires recovery by the original owner. Preserve the operation ID and the writer's evidence.

A refusal reports `unsafe-root`, `legacy-workspace-root`, `owner-conflict`, `operation-conflict`, `busy` or `io-failed`. Only the standalone writer checks for legacy workspace signs. After a handoff has published its marker, its original owner can recover the same operation even if the recipient has already written workspace installation metadata. The private `.agents/promptobus-install-owner.previous.json` journal records the previous marker bytes and permissions before the transition. A retry with the same operation can resume from this journal before marker publication. Standalone verifies the held directory, lock generation and pending marker again after the asynchronous Git update and before writing project outputs. A confirmed rollback restores them after restart. Recovery that needs unavailable original bytes keeps the operation unfinished. Before publishing the final marker, the writer journals its terminal action. The next authorized writer verifies the exact terminal marker and finishes cleanup under the lock. A retry of that terminal operation skips application. The public API reports an already committed duplicate as an operation conflict because the journal stores no arbitrary callback return value. A cleanup error after final marker publication emits a warning and returns the recorded outcome. Each installer owns the Git exclude changes for its marker, lock and recovery journal. Use the shared exclude API on the registered checkout. Stop previous versions that could write through the lock before transferring ownership.

### Shared Git exclude rules

Pass the absolute checkout root to `inspectGitExclude` and `applyGitExclude`. Both resolve the shared `info/exclude` through Git. A linked checkout must point to a registration in the physical common directory and the registration must point back to its checkout. For a separate main Git directory, its local `core.worktree` must identify the checkout. Inspection copies each rule’s `owner`, `key` and `pattern` and returns that snapshot with the state it observed. Apply takes the adjacent `exclude.promptobus.lock` directory, reads the file again, and checks the whole batch before replacing it. All concurrent writers must participate in this lock. Earlier standalone versions write directly. The service writer recognizes exact historical spellings inside existing managed pairs. For user lines it also recognizes unescaped trailing spaces. Both checks use the locked snapshot.

A `GitExcludeRule` has an `owner`, a logical `key` matching `[a-z0-9][a-z0-9._-]{0,127}`, and one Git ignore `pattern`. The stored marker is `# promptobus-exclude:v1 <owner> <storedKey>` immediately followed by the pattern on the next line. For `promptobus`, the stored key is the logical key. For `workspace`, it is the lowercase SHA-256 of UTF-8 `JSON.stringify([root, dev, ino, key])`, with the physical checkout root and exact decimal strings for its device and inode. Linked checkouts can own separate copies of the same pattern. Apply inserts a new copy immediately before the first managed pair with the same effective Git pattern, including when that pair belongs to another workspace checkout. A batch that replaces a key keeps the old pair in place until the equivalent addition has a position. Inspection ignores unescaped trailing spaces when comparing Git patterns and requires the exact stored pattern to confirm ownership. A root-only pattern (`/` or `!/`), an unpaired UTF-16 surrogate or an incomplete trailing escape returns `conflict`. An anchored directory pattern such as `/cache/` matches the named directory at the checkout root. Removing an earlier copy preserves the priority of the later one. Removing the last matching copy in file order returns `conflict` if another copy precedes it with an intervening active rule. The file retains its initial UTF-8 BOM, including when its first rule changes.

Each change supplies `rule`, `expected` (the inspected state), and `action`. Apply snapshots these fields before waiting for the lock and checks every requested outcome before replacing the file. An incompatible batch returns `conflict` with the original file intact. Use `ensure` to add an absent pair or retain an existing pair or foreign line. Use `remove` with expected `owned` to roll back that checkout's pair. Replaying a completed addition or removal returns `unchanged`. A successful result includes the physical `file` and each rule's `before` and `after`. A refusal returns a `code` and `reason`. Inspect the file again after `io-failed` to determine the outcome. A missing marker makes a repeated removal a no-op even if a matching user line remains. A changed marker, a mismatched expectation, or ambiguous pattern order produces `conflict`. Adding a group after an unterminated active rule also returns `conflict` to preserve its bytes and Git priority. A lock held for reclamation returns `busy` with the recovery reason.

### `planHookInstall`: what `install` would write, without writing

`writes` lists every file `promptobus install --harnesses <harnesses>` would write or remove in `root`, each `{ rel, abs, text, buffer?, remove? }`:

- the hook file of each harness in `harnesses`, at `INSTALL_TARGETS[harness].hooksRel`, with the guard groups merged into what the file already holds;
- the hook file of a harness left out, with the package's earlier groups taken out, when the file has any;
- each package skill file and its `.gitignore` under `INSTALL_TARGETS[harness].skillsRel`, with `buffer`;
- `remove: true` with `text: null` for a skill file an earlier plan owned and this one does not, and for the feed-hook runner an older install left at `busHookRel()`.

`owned` and `ownedSkills` give, for each of the three harnesses, the hook group ids and the skill files the package owns after the plan. The plan reads both fields from the JSON at `installManifestRel()` to recognise what an earlier install wrote, so a host that applies the plan itself keeps them there. `unproven` names the Cursor hook events the planned file holds that are known from one Cursor build's inventory and were never seen firing; `install` prints them as a warning.

A hook file that is not a JSON object, an unknown Cursor hook event and a skill file on disk that the package does not own each throw `GateError` before anything is written. The plan does not write the `harnesses` field of the host file or the install manifest: `promptobus install` writes those, and a host that applies the plan records the same facts its own way.

The optional `InstallPlanOptions.rootProfile` supplies an approved BB Codex or
standalone descriptor. With that native harness selected, the plan installs its single
ordered `startHook` instead of that harness's ordinary SessionStart command. Stop
and the other harnesses retain their ordinary guards. The plan keeps the same
four return fields and performs no approval, service startup or writes. A
consumer applies `rootProfile.server` through its own native MCP configuration
writer, applies the hook plan, and requires a native reconnect. The hook plan
does not merge or adopt an existing `.codex/config.toml`.

### `planHookIntents`: the callbacks before a hook file exists

`planHookIntents` returns the same callbacks `planHookInstall` would put in a
selected harness file, without reading that file, creating directories, or
writing. Each entry is `{ target, event, owner, command }`. Claude Code and
Codex get `Stop` (`guard:Stop:0`) and `SessionStart` (`guard:SessionStart:0`).
Cursor gets `stop` (`guard:stop:0`) and no SessionStart. `command` is the full
guard command for that host and platform. Current guards have no `matcher` and
no `timeout`; those fields stay absent.

`options.rootProfile` is the same approved BB Codex or standalone descriptor
`planHookInstall` accepts. A descriptor without `harness` selects Codex. The
profile's harness must be one of the selected harnesses, `profile` must be
present, and `startHook` must be a command with a non-empty command. That
harness's `SessionStart` then carries `rootProfile.startHook.command` exactly.
Its `Stop`, and every other selected harness, keep the ordinary guard.

The profile's `root` must be the same physical directory as `profileOwnerRoot`,
or as the layout `root` when `profileOwnerRoot` is omitted. A symlink to that
directory matches. The layout root may be that directory or a checkout nested
inside it, which is how a workspace profile describes hooks for one of its
checkouts. A different directory, a layout root outside the owner, an empty
command, or a harness the profile does not select throws `GateError` before any
intent is returned. `planHookInstall` still applies a supplied profile after its
own checks and does not add this scope comparison: a host that already plans
through it keeps that result, then writes the files itself.

### `routingDiagnosis`: routing readiness without probes

The report reads the routing stack the host declares and the availability cache for the worker step, the same reading `promptobus models --no-probe` makes: a declared set that leaves no candidate is reported, not refused. It runs no availability probe and writes no cache.

| Field | Value |
|---|---|
| `layers` | Every layer `{ id, path, present, writable }`, the shipped `catalog` first, then the host's overlays in `routingPaths()` order. |
| `errors`, `warnings` | The findings `promptobus models validate` prints, each with `message` and, where it has them, `code`, `layer`, `at` and `rule`. |
| `cache` | `{ file, present, takenAt }`: `present` says whether the cache file exists; `takenAt` is `null` when it does not, or when this release does not read its format. |
| `strategy` | `{ strategy, source }`, the strategy a routed call uses: `source` is `overlay:<layer>` or `null` for the built-in default. |
| `harnesses` | For each declared harness the worker step may route to: `{ harness, state, reason, message, tier, windows }`, where `tier` is `{ name, source }` or `null` and each window is `{ kind, id, usedPercent, resetAt }`. |
| `nearLimit` | The `near-limit` warning messages of the decision. |
| `skipped` | `layer-errors` when `errors` is not empty: `strategy` stays `null` and the two lists after it empty. `no-declared-harness` when `host.declaredTools()` is empty: the strategy is read, and no harness is left to route to, so the two lists stay empty. Otherwise `null`. |
| `failure` | The message of a refusal while the strategy or the snapshot was read, otherwise `null`. The report is returned either way. |

### Compatibility and ownership

The names in the table are the supported surface of this entry point ([ADR-027](../adr/adr-027-host-integration-entry-point.md)). A removed name, or a changed shape of what a name returns, is a contract change and its changelog entry says so; a field added to a returned object is not. The values follow the installed release, so a host that quotes them reads them at run time instead of keeping a copy. A host's tests or scripts that import modules under `lib/` or `dist/` stay unsupported: each such call site moves to a public name or a command, or stays bound to one release's file layout.

The package owns the values, the driver declarations, the install targets, the install plan and the routing reading. The host owns everything it decides for itself: which harnesses and commands it offers, its workspace paths, its manifest, applying a plan, and how a diagnosis is worded for its users.

Two neighbouring names are not repeated here: the bus server name is `BUS_SERVER` of `promptobus/hooks`, and the command vocabulary is `COMMANDS` of `promptobus/cli` ([03-cli](03-cli.md)). A host that withholds a command filters that list itself.

The package test installs the packed tarball and runs a consumer fixture, `test/fixtures/host-integration/`, from the install directory. The fixture exercises every name above, `BUS_SERVER`, `COMMANDS` and `runPromptobus` through public specifiers. It type-checks a TypeScript consumer against the declarations and holds the private paths above unexported.

## The harness session registry, and the refusal when nobody says

Source: `lib/harness-home.ts`, `harnessStateHome`.

Where the package keeps its own session registry for one harness, and the refusal
when nobody says.

The registry holds the records `inspect`, `stop` and the wake path read and write.
It used to be `PROMPTOBUS_<HARNESS>_HOME` or, failing that, `~/.promptobus/<harness>`
— and that fallback was the bug. A consumer that had named its own variables instead
left the package seeing neither, so the Cursor and Codex registries wrote into the
operator's REAL home while `inspect` read the sandbox: two halves of one test looking
at different directories, with no error anywhere and nothing in either log to say so.
Found because a test behaved oddly, not by a gate.

So the answer now comes from one of two places that were ASKED, and otherwise it is a
refusal that names both of them:

  1. `PROMPTOBUS_<HARNESS>_HOME` in the environment — how the suite and a person
     point the package at a sandbox, and it wins, because it is the most local thing
     anyone said;
  2. `host.harnessStateHome(<harness>)` — the workspace's answer. The standalone host
     answers `~/.promptobus/<harness>`, the old fallback, so a single-user checkout
     needs no variable and notices nothing;
  3. neither — `GateError`, naming the variable and the method.

Selection resolves existing filesystem aliases in the chosen directory before constructing
registry paths, retaining any nonexistent descendant suffix. It does not rewrite configuration
or account data; publication still requires private owned records and refuses symlink records.

That refusal is not an empty registry result: registry readers and direct driver
`inspect`, `stop` and `activate` calls rethrow it. The aggregate `snapshotSessions`
path deliberately degrades driver errors to `unknown`; wake-side `registerWake` and
`sessionPrefix` deliberately keep their safety catches. Only a registry directory
that was actually resolved and read can produce `null`, `[]`, or a “no session
record” stall.

**The host is bound once per process rather than threaded.** The registry helpers are
called from `inspect`, `stop`, holder start and the wake path — thirty-odd call sites,
most of them with no host in reach (`cursorDriver.inspect(ref)` takes a ref and
nothing else). Threading a host through all of them to reach two functions would be a
larger change than the one it protects, and a half-threaded version — a host on the
write path, none on the read path — would rebuild the very split this fixes. The
binding is set by whoever builds the host: `hostOf` in [host.ts](../../lib/host.ts) does it for
the package's own helper, and `runPromptobus` in [cli.ts](../../lib/cli.ts) does it for a
consumer that passes its own. Two hosts in one process share this one binding and the
FIRST one wins — the cost of not threading, written down where it is paid. The same two
doors bind the host's `resolveToolBin` for the calls a driver makes after a lift, for the
same reason: `inspect` and `stop` take a ref and nothing else
([05-drivers § The harness binary after a lift](05-drivers.md#the-harness-binary-after-a-lift-the-lifts-door-not-path)).

### The host contract, in one sentence per member

Source: `src/host.ts`.

Host contract: knowledge of the workspace the consumer passes into the bus
explicitly on every call. Multiple Hosts can supply their own workspace callbacks.
For the native helpers without a Host argument, the first process-wide harness-home
and post-lift tool-binary bindings win. Shared-service identity and wake operations
use explicit client context; service admission checks the common native bindings
instead of changing them. See [the detailed binding rules](#the-harness-session-registry-and-the-refusal-when-nobody-says).

Field names are about a workspace in general, not about one consumer's
layout. Concrete paths (rules directory, tools manifest) are named by the
implementation.

### The standalone host

Source: `src/standalone.ts`.

Without explicit `binPath` or `version`, the standalone Host uses this package's
CLI entry and manifest version. A library call given a root can therefore
reconstruct the same Host when it cold-starts the shared owner. Explicit Host
options retain their values.

Standalone host: a workspace from cwd, Git, and promptobus.json. There is no
foreign-mechanism layout, no remote namespaces, and no memory servers here —
that is a consumer implementation's business.

`resolveToolBin` does not start a process. `readToolVersion(name, bin)` does,
and it does not switch on the name: one `<bin> --version`, a 5 s ceiling, the
raw stdout line. `createStandaloneHost` takes `versionReadMs` for that ceiling;
the default is 5 s, and it is not an environment variable and not a field of
`promptobus.json`. The Claude driver and its adapter declare `readsVersion`,
and they are the only ones, so the preflight and a real lift ask only for that
binary. A timeout, a non-zero exit, or an empty answer leaves `version` absent,
which means unread, and a failed read is not remembered. A usable line is
remembered, so a later `resolveToolBin` of that name returns it and does not
start the binary again. A real lift whose bin has no version reads once before
option validation and provenance reporting, including a lift that skipped the preflight. A hung
`claude --version` can hold a routed lift up to 2 × 5 s: the preflight
read and the lift-time read each wait out the ceiling, and a timed-out
read is not remembered, so the second wait is not skipped. That figure is
the bound of those two calls, not a measurement of a hung binary.
`--dry-run` does not read. Cursor and Codex do not declare the read, so their
proven-version warnings stay silent here — the boundary of the decision that
named `claude --version`. A host that already fills `version` from
`resolveToolBin` is not called; a consumer may omit `readToolVersion`.

### The layer the tool writes

Source: `src/host.ts` (`HostRoutingOverlay.writable`), `lib/models.ts`
(`strategyCommand`).

The writable flag names the layer that `models strategy --set` and `--clear` write.
`--set` records `defaults.strategy`; `--clear` removes just that key and does
not create a file when there is nothing to clear. Both preserve other keys in
the writable document. A changed file is written atomically with mode `0600`.
[ADR-005](../adr/adr-005-ten-point-scale-absolute-bands-calibrate.md) records this layer.

Exactly one layer carries it whenever any layer is declared; `readLayers`
refuses zero and refuses two, naming the layers it found. The refusal is at
the declaration rather than at the write for the reason `harnessStateHome`
refuses instead of guessing: a host that names layers and no writable one has
an incomplete declaration, and finding that out at the write costs a person
the edit they just made.

A writable layer is STATE, not configuration, so it must not be a file
anybody commits. Under the standalone host it is `workspace`, and it lives at
`<promptobusHome>/model-routing.json` for exactly that reason — a consumer
keeps it wherever its own state lives, under the same one condition.

A host should mark the HIGHEST-precedence layer. If a layer above the writable
one already names `defaults.strategy`, a successful `--set` prints
`what was just written is shadowed` and names the higher layer whose value
takes effect. `--clear` removes only the writable layer's value; a higher
layer's effective default remains in force.

### `harnessStateHome` — the harness session registry, and the refusal when nobody says

Source: `src/host.ts`, `harnessStateHome`.

Where the package keeps its own session registry for one harness — the
records `inspect`, `stop` and the wake path read and write. Account-scoped
like `routingPaths()`, and for the same reason: a session a harness keeps
alive belongs to the account its binary is logged into, not to one
workspace. `null` means the host names none, and then a run refuses.

It refuses instead of guessing because the guess was measured. The package
used to fall back to `~/.promptobus/<harness>` when the per-harness
environment variable was unset. A consumer that had named its own
variables instead therefore had two harness registries writing into the
operator's REAL home while `inspect` read the sandbox — two halves of one
test looking at different directories, with no error anywhere and nothing
in either log to say so. A named refusal costs one message; a
silent guess cost a day.

Precedence at the call site: `PROMPTOBUS_<HARNESS>_HOME` from the
environment, then this method, then the refusal — which names both, so
the reader is not left to find out which of the two to set.

### `HostRoutingPaths` — where model routing keeps its files

Source: `src/host.ts`, `HostRoutingPaths`.

Where model routing keeps its files. The cache and `user` overlay are account-scoped:
auth, model inventory and the remaining subscription limit belong to the
account the harness binary is logged into. They do not derive from
`promptobusHome()`, the task store of one workspace. A per-store cache would
re-probe three harnesses for every checkout of the same account. Under the
standalone host, the `workspace` overlay is per-workspace and lives at
`<promptobusHome>/model-routing.json`; it is the writable layer, independent
of the account paths (`src/standalone.ts` `routingPaths`).

`overlays` is ordered LOWEST precedence first, and the order is the host's to
choose. One method with a list rather than a getter per layer, because a
consumer will want a layer of its own — its shipped deny lists and defaults —
between the person's user-wide and workspace-local files: with a list that is
a host-side choice, with getters it is another change to this interface and a
repin for every consumer. `id` is what the decision output and `models
validate` name a layer by, so a refusal reads `denied by overlay "workspace"`
and not a path the reader has to place themselves.

A missing overlay file is normal. The host names paths; it does not promise
they exist.

### The binary version a host read, and what its absence means

Source: `src/host.ts`.

The binary's own version string as the host read it — the raw `--version`
line, not something normalised. `HostToolBin.version` is optional and accepts
`string | null`. Both absence and `null` mean UNREAD: a host that does not
probe versions may omit it or return `null`, and a consumer may never read
either as "old". The declaration preserves those values without normalising them.

The shipped standalone host reads a declared binary's `--version` through
`readToolVersion` (`src/standalone.ts`). Claude's driver and adapter are the
ones that declare it. The preflight asks before the probe, and spawn, review
and approver each ask once on a real lift when the bin still has no version.
`--dry-run` does not read the binary version.
The version label is telemetry; it does not filter Claude's static inventory or admit requested effort.
A timeout, a non-zero exit, or empty stdout leaves
`version` absent — unread, not old — and that failure is not remembered, so
the next probe asks again. A usable line is remembered for the host. Cursor
and Codex do not declare the read, so their proven-version warnings stay
silent under this host. That silence is the boundary of the decision that
named `claude --version`.

Drivers and availability adapters use the declared field for version telemetry.
Claude's static inventory is independent of its value. Executable identity,
actual command failures and requested effort validation remain separate checks.

The routing guide keeps the inventory and actual model refusal separate:

<!-- quote:../guides/model-routing.md -->
```markdown
model. The static inventory is independent of the binary's version label;
actual CLI/API unavailable-model errors remain authoritative.
```
<!-- /quote -->

## Local BB host boundary

An orchestrator mailbox containing only `status` does not produce a BB bus wake.
The next actionable message includes all retained unread IDs; mailbox reads
remain the only acknowledgement. Lifecycle ownership and predecessor validation
remain intact.
For the orchestrator, the recovery revision counts actionable unread IDs only;
new progress cannot reset the pending message activation budget.

Plugin SDK 0.6.157 exposes the public
`parentNotifications` lifecycle option on thread spawn. The public
`bb guide threads` documents `auto` as reporting completed, failed, and interrupted
turns and blockers; `stuck` skips completed turns while preserving failures,
interruptions, and approval or question blockers; `off` reports none. The adapter
selects `stuck` for new children and confirms it in the spawn response. It keeps
the parent, immutable lifecycle owner, independent roles, and predecessor checks.
The lifecycle option owns routine completion suppression. The adapter uses
typed dispatch initiators for automatic pause admission without matching prompt
text or changing lifecycle ownership.

The current profile reads Git through the bundled `bb--git` plugin's public
`workspaceStatus`, `files` and keyed `patches` RPC. Its
[adapter contract](../../integrations/bb/README.md#setup) validates consumed fields,
binds each patch to its file revision and preserves the two-read snapshot rule.
Compilation and SDK fixtures establish source compatibility; they do not measure
live Stop, parent notifications or native workflow outcomes on this profile.

The role contract states the delivery boundary:

<!-- quote:../../integrations/bb/README.md -->
```markdown
Children of an unpaused parent use SDK `parentNotifications: 'stuck'`. Routine completed
turns do not wake their parent; failures, interruptions, and approval or question
blockers retain BB's notifications. Children send final results and questions
through the canonical bus. Parenting and lifecycle ownership stay unchanged.
```
<!-- /quote -->

The [retained run measurements](../evidence/bb-orchestration-2026-10-13.json)
record 142 trigger requests and 83 coordinator turns on 2026-10-13, including
80 single completed-child requests and one completed-child batch. Ordered trigger
metadata classifies 81 completion requests, 17 failure, interruption, or attention
requests, and 44 explicit inputs without retained content. Canonical bus-message
availability is absent, so neither request counts nor request chronology measure
avoidable turns. Repeated child identities also do not establish duplicate
outcomes without child-turn identity. A synthetic SDK fixture checks the selected
spawn option and existing bus recovery separately from BB's outcome scheduler.
One local managed-build measurement on 2026-11-04 used BB 0.48.1, SDK 0.6.104,
Node 26.13.0 and source `d93294c06456b4317dcb5164f4890126d37bb951`.
The same child performed one read/status-only turn under each policy; canonical
status messages do not themselves wake the owner. With `auto`, the owner received
1 request and started 1 turn in the 18:56:11–18:56:29 UTC window. With `stuck`,
it received 0 requests and started 0 turns in 18:56:30–18:56:52 UTC. This is one
bounded comparison, not a general throughput or token-saving estimate.

In the terminal-parent case, the parent grant ended before confirmed Stop.
The Stop receipt completed at 18:53:14.934 UTC with both runtime confirmation
and child-notification suppression complete. The child's canonical result arrived
at 18:53:46.588 UTC. At 18:54:28.034 UTC, 73 seconds after the Stop receipt,
the parent's last event remained sequence 40: 0 new requests and 0 new turns.
Explicit fresh-phase Resume restored `stuck`; plugin reload retained the binding.
These public observations do not establish native process drain or cancellation
of input already admitted by BB.

A retained BB 0.47.1 / Plugin SDK 0.6.79 observation on
2026-10-26 recorded parent-grant removal completing at 19:25:51.641Z and
confirmed parent Stop at 19:25:52.216Z. A senderless system child-interruption
request followed at 19:25:52.775Z and a parent turn started at 19:25:53.268Z.
The earlier observation window with no parent request was a bounded negative;
it does not establish permanent suppression. The cause of the delayed
notification and its hook/control ordering are not established by that history.

The plugin admission contract is:

<!-- quote:../../integrations/bb/README.md -->
```markdown
Paused plugin-owned threads refuse automatic system dispatch at the public
`message.dispatch` hook, including senderless start and join attempts. Every
delivery pause counts, not only operator Stop: a BB interruption, a failed or
rejected turn and a denied interaction pause delivery too. A Stop or Resume that
changes the delivery epoch invalidates an in-flight automatic admission.
Explicit user input still requires a current grant. Input from another agent
thread is not held by the pause unless it is queued together with system input.
```
<!-- /quote -->

The public hook context carries the system initiator, sender and per-row author
categories, but no typed system-outcome kind or subject. The check therefore
covers automatic system input to plugin-owned recipients, including senderless
notifications; it does not infer a child from prompt text or a parent identity.
Explicit Stop applies `parentNotifications: 'off'` to its owned children;
explicit Resume restores `stuck` after current-grant and epoch checks. New
children of a paused parent start with `off`. Spawn/registration and notification
updates share a parent sequence, so Stop waits for an in-flight spawn before
confirming suppression. `confirmed` describes the parent runtime observation;
`childNotifications.complete` separately describes notification suppression.
Incomplete suppression exits 1, retains the pause and still attempts native BB
Stop. Unknown spawn outcomes need operator recovery. `recovery run` reconciles
children of persisted paused parents without resuming them.
`threads.update` supplies no atomic cancellation receipt for an already admitted
notification. Current-control, role, predecessor and session-limit checks remain.
BB system attention that arrives during a pause is rejected, not deferred; BB
does not deliver it again after resume, so the operator checks child state
before resuming. A refusal caused by the pause or an epoch change carries a
fixed text that replay does not count as a new pause, so a refused notification
neither pauses a resumed participant nor moves the epoch. A queued group of
system rows alone is rejected the same way.

The final hook decision and the later provider start or join remain separate.
A Stop or revocation after the last validation can cross that boundary. A public
per-thread cancellation generation checked at actual provider start or join,
ordered with Stop and grant revocation, would be needed to close that gap if the
live race occurs there. The bounded current-profile check above does not prove
that every terminal-parent race has been eliminated.

The optional `bb-plugin-promptobus` package owns the BB server and host entries.
The server authenticates tool calls from SDK thread/project context and persistent
plugin bindings. It resolves the actual environment and primary local host before
calling the host entry. Filesystem engine operations run on that host; server cwd
is never used as a participant root. The host checks canonical task/participant
state before each bound operation. Mutable metadata cannot establish identity.

`bb promptobus bindings` returns stored identity/phase summaries as
`{ "items": [...], "nextCursor": number | null }`, including orphan rows. Items
contain only task, participant, thread, role, phase, project, environment, host and
provider ids; tokens and embedded instructions/control/history/evidence are absent.
Exact `--task` and `--participant` filters combine. `--limit` defaults to 50 and
accepts 1 through 100; complete JSON is capped at 64 KiB of UTF-8, including the
nullable cursor. SQLite selects summary fields in numeric row order without
loading all full binding payloads. Continue with `--cursor <nextCursor>` and
unchanged filters; null marks exhaustion. Pages can be shortened by the byte cap.
Unchanged rows traverse without duplication or omission; concurrent changes are
not a snapshot. An oversized single summary refuses with an actionable bounded
error and is never skipped; invalid limit/cursor values also refuse. Full binding
reads used by scheduling and authorization are unchanged. This stored inventory
does not prove current grant authority, permission eligibility, Stop acknowledgement
or provider/workflow acceptance. See [operator setup](../../integrations/bb/README.md).

First-message admission uses `message.dispatch`: a pending plugin thread waits
until its returned identity is finalized, then a hook recheck allows the queued
initial prompt. The native tools have an independent ready-binding guard, so
manual queue release cannot confer rights. Reload retains bindings; orphaned
launches remain refused. [Decision](../adr/adr-030-bb-authoritative-participants.md)
and [operator setup](../../integrations/bb/README.md) define the local scope.

`participant add --environment-path <absolute-path>` asks public SDK spawn to
register an existing local Git worktree in the coordinator's project. The server
does not provision environments through private stores or manufacture ids.
Unmanaged-path and managed-worktree spawn use the participant's own bounded
preparation turn, without assignment or plugin tools; deferred spawn also defers
provisioning. The adapter records the requested normalized absolute path in durable
launch intent. It verifies the actual environment id, project, host, exact path,
mode and Git HEAD, plus the idle thread's provider, parent and lifecycle owner,
before canonical reservation. Confirmed Stop and Clear context precede assignment.
Missing paths, non-Git workspaces, null ids and mismatched or ambiguous replies
refuse delivery and retain launch evidence for explicit operator recovery.
The existing environment-id route remains immediate; existing paths retain
workspace ownership, while managed worktrees remain BB-owned. These path checks
are covered by SDK fixtures; live path registration has not been measured.

Central BB Stop confirmation awaits public SDK Stop, then requires a fresh
available host/environment, an alive thread with both display and raw status idle,
and `activeBackgroundAgentCount` and `queuedMessageCount` exactly zero. Missing or
nonzero queue evidence refuses confirmation, including before fresh-phase
transfer. Error status remains unconfirmed. Public Stop `ok` and logical idle with
zero counts do not establish daemon acknowledgement or complete task-owned call
terminality on unavailable-host or timeout paths; they cannot alone justify
reassignment under the command grant release contract below.


### BB executing runtime identity

`bb promptobus runtime describe [--host <id>] [--json]` describes the executing
plugin server and the host selected for that invocation. It requires no task or
participant binding. JSON is the default; `--json` requests the same output.

Host selection uses the explicit `--host`, otherwise the invoking BB thread's
environment `hostId`, otherwise `system.config().primaryHostId` when there is no
invoking thread. A failed thread/environment lookup remains incomplete rather
than silently inspecting the primary machine. The command makes one
`runtimeDescribe` host RPC with `{}` input and `timeoutMs: 5000`; the handler
returns its embedded identity without an engine operation. Cancellation from
the invoking request propagates through the SDK lookups and host call. There is
no retry, reload, spawn, model turn or task-state write.

The response contains `status`, `server.identity` and
`host: { id, identity, reason }`. Each identity is either `null` for an unbuilt
entry or the following build record:

| Field | Meaning |
| --- | --- |
| `format` | Identity format, currently `1`. |
| `buildId` | Unique UUID assigned to this captured input snapshot. |
| `pluginVersion` | Build-time BB plugin package version. |
| `inputSha256` | Digest of plugin version and the measured `inputs` record. |
| `inputs.sourceSha256` | Digest of selected plugin source, shipped skills and build inputs. |
| `inputs.sourceRevision` | Build-time Git HEAD, or `null` when provenance is unavailable. It need not equal a later squash commit. |
| `inputs.sourceDirty` | Git dirty observation scoped to those source inputs, or `null` when unavailable. |
| `inputs.lockSha256` | Digest of the plugin lockfile. |
| `inputs.builderVersion` | Reported BB builder version, or `null` when unavailable. |
| `inputs.dependencies` | Resolved runtime packages with `name`, `version` and content `sha256`, recursively following declared dependencies. |
| `inputs.consumerIntegrationSha256` | Digest of the generated consumer's directly selected integration module, otherwise `null`. |
| `inputs.consumerBundleSha256` | Digest of its captured static options bundle, otherwise `null`. |

`status: "complete"` and exit 0 require both identities and equal `buildId` and
`inputSha256`. The reported outcomes are:

| `host.reason` | Status / exit | Observation |
| --- | --- | --- |
| `matching` | `complete` / 0 | Server and selected host report matching embedded build identity. |
| `host-unbuilt` | `incomplete` / 1 | Host has no wrapper-stamped identity. |
| `server-unbuilt` | `incomplete` / 1 | Server has no wrapper-stamped identity. |
| `build-mismatch` | `incomplete` / 1 | Build ids or measured input digests differ. |
| `host-unavailable-or-incompatible` | `incomplete` / 1 | Selection or the bounded RPC failed, including an older host without this contract. |

Cancellation is rethrown, not converted into an incomplete reply. The response
reports constants embedded in loaded code, not a mutable manifest. Matching
identities mean the server and host report the same captured input snapshot;
they do not identify BB's current loader-generated cache bytes, SDK implementation
or build generation. This command's contract and fixture coverage do not establish
an installed live parity measurement.

From `integrations/bb/`, `npm run build` runs `node scripts/build.mjs`. The tracked
root manifest is a build-source descriptor: its `bb` contains metadata only, with
no server, host or skills entry. The root is not a supported install target.
Each invocation creates an independent `.runtime/<buildId>` package with captured
inputs/config/scripts, raw TypeScript, shipped skills and complete measured
resolved packages in their dependency layout. Only the copied identity is stamped;
tracked source and the tracked manifest are never substituted. The generated
package declares:

| Manifest entry | Captured path |
| --- | --- |
| `bb.server` | `./source/server.ts` |
| `bb.host` | `./source/host.ts`, or `./source/host.mjs` for a generated consumer |
| `bb.skills` | `["skills"]` |

The generation moves to its final unique path before the default wrapper runs one
normal public `bb plugin build`, preserving final module-origin paths. Install
only the exact safe relative `installationDirectory` from the successful receipt:
from the source root, `bb plugin install ./.runtime/<buildId>`. Building B leaves
loaded A's source, core, assets and skills unchanged. `bb plugin reload promptobus`
on registered A keeps A; explicit installation of B switches it. There is no
automatic install, reload, garbage collection or old-generation deletion.
Raw edits require another capture and explicit
installation of that new generation. Bare build at the source root has no runtime
entry; the source root is not a supported install target.

The generator selects the consumer's `host.mjs` and core dependency before
installation and never copies developer `.runtime` or `dist`. After dependency
installation, its wrapper uses the public BB host builder on an owned staging
package with an options-only entry reexporting the selected consumer source.
That captures the static graph as the generation's `consumer-options.mjs`; its
`source/host.mjs` imports this payload. The direct source digest is retained as
`consumerIntegrationSha256`, and `consumerBundleSha256` covers the captured payload
before identity stamping. The supported static fixture audits emitted imports.

All measured raw files/configuration/skills are copied into generation inputs
before identity is computed from those captured bytes and frozen dependencies.
Dependency capture refuses cycles by resolved package directory and names the
dependency chain. Shared dependencies on separate branches are allowed; the
snapshot keeps each dependency's generation-local resolution.
The wrapper compares original source/dependency fingerprints and Git revision/state
before and after the consumer subprocess and final official build. A detected
change refuses promotion and preserves the previous latest receipt; post-copy
raw bytes are not presented as executed inputs. Manifest and lock contents are
digested without returning their contents. Revision and dirty state remain `null`
unless every measured local source file is tracked by that Git repository.
`sourceRevision` is the build-time HEAD, not a later squash. Final `dist` artifacts
and receipts are outside `inputSha256`; the captured consumer payload digest is
an explicit input. Unique ids are no reproducibility claim.

The copied core package preserves per-source `import.meta` origins for the server.
The Host artifact embeds a compressed copy of that exact public core package.
Root admission materializes it under the plugin's daemon data directory by content
hash and verifies every file before importing the native Host and admission entry
points. Their package-relative resources and runtime fingerprint therefore resolve
inside the retained core package after the build checkout is removed. Core import
alone does not read package provenance; explicit Host runtime options need no
adjacent package metadata. Node and BB-provided APIs,
including the runtime SDK, remain external boundaries. Arbitrary dynamic
import/require/eval, consumer file-relative filesystem assets and external runtime
code are not claimed frozen. The captured generation-local `tsconfig.json` stops
mutable ancestor lookup; arbitrary external `extends` or configuration imports
are unsupported. Snapshot activation makes no model/task behavior claim.

`integrations/bb/dist/build-manifest.json` is the latest successful receipt. It
records the safe relative `installationDirectory: ".runtime/<UUID>"`, identity,
aggregate snapshot `sha256`, server/host/skills paths, final artifact hashes and
official `builtWith` metadata. The immutable generation also retains its own
receipt under `dist`. Snapshot hashing covers fixed `inputs`, `source`, `skills`
and `node_modules` roots, top-level captured `tsconfig.json`, captured consumer
inputs/payload and the generated package manifest. It excludes `dist` and receipts
to avoid self-reference.
Source maps and metadata remain intact;
`host.meta.json.artifactDigest` must match the final `host.js`. These artifact
hashes are separate from snapshot identity and BB's loader-generated code. A
manifest edit cannot change loaded constants; artifact metadata alone cannot
establish loaded snapshot parity.

Development generations use local path delivery: `npm ci` → `npm run build` → installation of
the exact generation recorded by the receipt. The source fixture models manifest
recompilation and host rebuilding using the public builder and ESM copies; BB's
actual server path cache uses CJS with different options. That fixture is not
actual server-cache execution proof; an actual BB measurement remains separate.
Nested `node_modules` copies can be excluded by npm packing, so these development
generations are not npm/Git release packages. Managed releases use the collection below.
The standalone `promptobus-runtime` skill covers diagnosis; the six role skills
remain generated from the core instruction renderer.

### BB managed release delivery

`npm run bb:release -- --directory <new-path>` builds a self-contained collection
with `promptobus` and `native-panel` entries. Release tags use `bb/vX.Y.Z`; a Git
semver range with `--tag-prefix bb/` enables normal `bb plugin update`. The
collection retains bundle inputs outside `dist`, because BB rebuilds `dist` on
Git installation. The same server entry must work with BB's CommonJS path
loader, so the importable OpenCode observation module has no top-level await.
The adapter retains its executing build identity and embeds
its core package; command modules use the collection-local core dependency.
Both packages declare minimums: BB `>=0.50.1`, SDK `>=0.6.157`, Node `>=26`.
`bb promptobus doctor` checks both running versions and tracking source tags.
It reports `disposable-install-source` for the exact path segments
`.claude/worktrees` and `.promptobus-worktrees` in local installation paths,
including `git:file:` URLs and local Git paths. If `getSource` returns HTTP 404 with `unknown plugin`
for a listed plugin, `doctor` checks its `rootDir`. Other source lookup failures
surface as command errors. Local paths support POSIX and Windows separators.
BB-managed worktrees use the absolute `environmentPath` in the participant binding.
Each source's declared SDK range must admit the exact SDK dependency recorded
in the adapter's build identity. `doctor` requires the panel app bundle, but
not an adapter app bundle. The app bundle's SDK identifies the BB builder
and can differ from the pinned dependency; `doctor` checks it against the
range and BB's compatibility verdict. The source range does not establish
executing server/Host identity.
Replacing a `path:` installation with Git requires backing up private plugin
state and removing the old registration first. Canonical journals remain outside
that plugin state. New tasks receive fresh bindings; the old database is not
restored. Later Git range updates preserve the installed plugin's state.
See the [delivery guide](../guides/bb-plugins.md) for the supported commands.

### BB display names and acceptance placement

New participant titles start with `<card/task label> · <role> · <short subject>`.
Workers use `Worker`, reviewers use `Review`, and approvers use `Acceptance`.
`task create` and `participant add` accept `--display-label`, `--display-subject`
and `--repository-label`. A label may name an explicit related pair, such as
`TASK-12 + TASK-13`; assignment Markdown is never parsed for display metadata.
The default label is the canonical task id, the participant subject is its id,
and the repository label is the basename of the verified coordinator workspace.
The orchestrator subject defaults to its task title. Existing bindings without
display metadata retain the canonical task/participant fallback.

A reviewer reusing exactly one ready worker's actual environment inherits that
worker's label, subject and repository label unless explicitly overridden. For an
existing-path launch, this inheritance occurs after the actual environment is
resolved; SDK title update and fresh readback precede participant activation.
An approver inherits its selected worker's display metadata. Canonical task and
participant ids remain unchanged.

Only a provisioned environment with an empty name and an actual provider instance
key matching this launch's thread can receive `<label> · <repository label>`.
Fresh SDK thread scans and plugin bindings must show no other users of that
environment. Existing names and shared environments are preserved; an explicit
existing path or empty name alone does not establish ownership. Reusing an
environment id never renames it. Launch output reports the confirmed title and
the environment naming or preservation outcome. A failed or unconfirmed metadata
operation fails launch and retains an orphan binding for operator recovery.

Before an approver is spawned, the adapter resolves both explicit predecessors
from the same authenticated task and verifies their current SDK identities and
lifecycle owner. It retains the canonical result/assignment checks. The new
approver's actual and registered parent is the selected worker; its lifecycle
owner remains the orchestrator. The selected acceptance environment, path and
branch stay separate from UI ancestry. Authentication checks both fields on
subsequent tool calls. Do not reparent an already bound participant through raw
BB metadata: a changed parent without a matching binding is refused.

Coverage uses SDK launch, authenticated task/mailbox, participant inspection and
Stop/resume fixtures, including the raw-parent binding mismatch. These fixtures
do not prove live sidebar rendering or new-source native BB behavior.

### BB command grant delivery

Canonical unread mail can queue an agent-only hint behind a verified active BB
participant with no background agents, pending interactions or other queued
input. Both raw and display status must be active on this route. The persisted
marker and exact queue entry prevent another hint while that entry remains;
plugin reload preserves the delivery epoch and does not acknowledge mail.
For the same marker, a recorded turn request takes precedence over a queue
snapshot or send reply. A later hint is reconciled under its own marker.
Dispatch rechecks canonical unread mail before admitting an owned mail hint.
If the mailbox no longer needs a wake, the hint is retired; other queued input
in the same dispatch waits for its removal rather than being rejected with it.
Obligation-only continuations remain restricted to idle turn boundaries. Pause,
Stop replay and explicit-resume requirements apply to both routes.

Before `task create`, the operator publishes complete supplied owner confirmation
and grants with `bb promptobus control publish --task TASK --initialize --input
<JSON>`. Initialization requires that the canonical task does not yet exist; it
does not create that task or infer confirmation from assignment prose. Each grant
names the authenticated actor, immutable authorization token, exact command scope
and all preconditions. The same runnable canonical task contains that scope and
owner confirmation. Its returned task id is an audit receipt, not a second
confirmation barrier. The launch input references the published owner authority.

Before every mechanical call, the participant reads current control and STOP,
checks the granted actor/token/scope against the active slot, and refuses ended,
stopped or mismatched authorization. Each substantial suite invocation obtains
fresh normal-account routing under the supplied quota policy. A cached reading is
not a fresh routing receipt. A changed precondition in a running batch takes effect
only after acknowledged application; otherwise the coordinator uses verified
official stop/pause when the old conditions must no longer permit continuation.

Before reassigning the slot, the coordinator confirms removal of the exact grant
by publishing against the observed control revision. On a stale revision it rereads
control; a delayed release never retires a successor grant. Neither acknowledging
an all-calls release nor verifying an official task-owned Stop retires the grant.
SDK `sent` or `queued` and a sent Hold do not prove participant application.
Stop requires fresh actual status and
paused delivery, with zero pending and running calls before reassignment.
Worktrees, raw receipts and unrelated participants remain in place.

For a checked command, `terminationObserved` records the owned child's close
after the output streams finish. A signal reported by the child process API
can establish termination without a complete gate result. To release a checked
resource, the launcher also requires the terminal call, the exact receipt and
both raw streams, and an acknowledgment published after the finalization callback
and all keyed leases release successfully. The digest covers the bytes the recorder
serialized; the stream hashes cover the bytes the child emitted. The receipt binds
the canonical resource keys and lease namespace. The intermediate terminal record
uses format v2 so a v1 reader cannot release a resource on its strength. A terminal call on disk without that
acknowledgment remains unresolved, including calls recorded by older launchers.
Stream verification opens a nonblocking descriptor and hashes only a regular file,
in chunks up to 64 KiB. The verifier checks the captured size and a five-second
monotonic deadline per stream; the deadline does not preempt a stalled kernel call.
An unreadable resource claim, including a dangling link, blocks admission.
On POSIX the direct recorder forwards each observed `SIGINT`, `SIGTERM` or `SIGHUP`
to its own running child. `stop.received` counts notifications; `stop.forwarded`
counts successful signal sends, not child acknowledgments. The recorder waits for
close and output finalization. A child can handle Stop and exit zero: its receipt
keeps `exit: 0` and `complete: false`, and the recorder returns 1. Recorder death
without verified termination still leaves the call unresolved.

The [release contract](04-protocol.md#bb-command-grant-release) defines the receipt
and terminal authorization boundary. Control revocation refuses later Promptobus
admissions; it does not confirm physical Stop or completion of an already running
call. Native commands outside existing Promptobus entry points and provider
permission enforcement remain separate. Controlled-delivery tests model compliance
with the shipped instructions; they do not establish a live BB queue defect or
historical call overlap.

## Strict launch policy

`promptobus/host` exports `STRICT_LAUNCH_POLICY_VERSION = 1` and the `StrictLaunchPolicy` contract (`HostHarnessSelection`, `HostLaunchTarget`, `HostLaunchDecision`, `HostLaunchAttempt`, `HostLaunchPreparation`). A Host opts in by setting `strictLaunchPolicy: { version: STRICT_LAUNCH_POLICY_VERSION, resolveHarnesses, authorizeLaunch, prepareLaunch }`. Hosts without `strictLaunchPolicy` provide the allowed set through `declaredTools()`. Both paths filter by role before routing. Without a routing decision or an explicit choice, a new launch requires exactly one eligible harness.

When `strictLaunchPolicy` is active for a new or replaced launch (`lead`, `spawn`, `teamlead`, `reviewer`, `approver`, `report`):

- `resolveHarnesses({ kind: 'participant', cwd })` runs once before strategy selection, `liftHarness`, and `selectParticipantContext` / `planParticipantContext`. The same snapshot drives candidate eligibility, routing strategy checks, and driver selection without falling back to `claude`. Live delivery and same-session reuse of an already running participant (`mode: 'resume'` reuse or live `review` re-delivery without relaunching) proceed even after its harness is disabled in workspace config, whereas new launches, `--harness` overrides, and dead-session replacements require the selected harness to be enabled and pass both `preflight` and `final` authorization.
- `tools: []` (`status: 'ready', harnesses: []`), `invalid-declaration`, `missing-tools`, `unknown-harness`, `scope-conflict`, and unrated/incompatible strategy selections refuse before selector resolution and before any store or filesystem writes. A single eligible harness auto-selects when `--harness` is omitted; multiple eligible harnesses prompt on interactive TTY CLI runs and refuse in library callers, `--dry-run`, and non-TTY CLI runs. Existing participant resumes keep their recorded driver (`mode: 'resume'`), and dead participant replacements carry `mode: 'replace'` (restoring the prior participant record cleanly if admission or preparation refuses before spawn).
- `authorizeLaunch({ phase: 'preflight', target, attempt })` runs for the chosen harness before `selectParticipantContext` / `planParticipantContext` and before writes, carrying `attemptId`, `selectionRevision`, and `requestedCwd`. Live non-dry-run launches forward the same `HostLaunchAttempt` to `prepareLaunch` once the actual checkout exists and attach it to the launch input for downstream service binding.
- `prepareLaunch` returns `checkout`, `managedPaths` (resolved physically with leaf symlinks permitted for sealed snapshots while symlinked ancestors, aliases, or conflicting paths are rejected), and optional `blockedOptional` entries (`{ resource, code, detail }`) surfaced as skipped-resource warnings. Before any driver write or managed service finalization, the runtime reconciles the full write plan (`files`, subtree replacements, and Cursor assignment notes) against `managedPaths`, tracked files, pre-existing unowned files, symlinks, and file-versus-directory collisions, and re-verifies physical targets right before `writeLaunchFiles`.
- When `strictLaunchPolicy` launches a participant into a shared checkout (`worker` and `approver`), Codex isolates skills and hooks into its private `codexHome` without writing `.codex/.gitignore`, `.codex/hooks.json`, or `.codex/skills` into the checkout (while still rejecting untrusted project `.codex/hooks.json` or malformed `.codex/config.toml`), and Cursor omits `.cursor/.gitignore`, refuses tracked `.cursor/hooks.json` entries containing untrusted records instead of filtering them, and ignores its own `.cursor/*` launch outputs point-wise via Git `info/exclude` without hiding neighboring untracked files. Isolated roles (`reviewer`, `teamlead`, `reporter`, `lead`) remain isolated outside the checkout while undergoing the same preparation and write-plan reconciliation checks.
- After preliminary HTTP registration (`nativeBinding.state = 'pending'`, where `tools/call` returns `403` before native session realization) and before grant completion and process start across `reservedSpawn`, direct `driver.spawn`, and deferred starts, strict launches verify driver/role capabilities, physical checkout/managed-path continuity, and `authorizeLaunch({ phase: 'final', target, attempt, preparation })`. On refusal, preliminary registrations are revoked, pending participant reservations are released without launching any process or active grant, and any failed revocation preserves client recovery references without repeating failed revocations.

When `strictLaunchPolicy` is active on `service exec-plan`:

- `mode: 'standalone'` and `PROMPTOBUS_HOME` do not select or bypass the strict route; non-standalone BB root profiles refuse with `policy-conflict`, and unsupported `strictLaunchPolicy` versions refuse before service startup or writes.
- The physical execution `cwd` must stay inside the approved Host owner root and resolve through `host.findRoot(cwd)` to that exact canonical root; mismatched scopes refuse with `checkout-mismatch`.
- `resolveHarnesses({ kind: 'owner', cwd })` confirms the approved profile harness is still enabled (`harness-disabled` otherwise), and `authorizeLaunch({ phase: 'final', target: { kind: 'owner', cwd, harness, profileId } })` runs before `--dry-run` return, `ensureWorkspaceService`, dead-launch cleanup, client registration, and plan creation.
- `service headers` and `SessionStart` hooks for already-launched owners continue checking their saved process generation, account store, executable, and birth without re-invoking `strictLaunchPolicy`. Hosts without `strictLaunchPolicy` preserve existing standalone and BB root behavior.

## Explicit participant context

A Host can implement `planParticipantContext` to inspect requirements without materializing snapshots. It receives the same request shape as `selectParticipantContext`, with the physical checkout, role and task. Return one of these results.

- `{ status: 'ready' }` continues through exact context selection and validation.
- `{ status: 'preparation-required', requirements: [{ source, ref }] }` ends the preview. Provide at least one entry with a nonempty, single-line source and requested ref. Use identifiers safe to print in CLI output.

Library launch previews return the second result directly. The CLI prints each requirement and exits successfully. The hook runs only for previews of a new selection. A recorded or confirmed selection uses exact validation. Real launches use `selectParticipantContext` and validate the resolved files. Errors raised by the Host and missing files in a ready selection remain errors.


`promptobus/participant-context` exports `normalizeContextDeclaration(value)`,
`selectParticipantContext(host, { root, role, task, preparedSelection? })` and
`participantAudience(host, role)`.
Normalization validates a detached, frozen declaration without filesystem work.
Selection admits Host metadata, validates the complete declared closure and
prepared ceiling, and reads no payload bodies. `participantAudience` needs only
the Host's `pipeline` field: a step of kind `edits-tree` gets the `worker` MCP
audience, every other role `control`.

`HostParticipantContextTask` contains `id`, `purpose` and optional `context`:

```json
{
  "skills": [
    {"name": "task-check", "reason": "Validate the task", "requires": [
      {"kind": "resource", "path": "/project/.agents/skills/_shared/check.md"}
    ]}
  ],
  "resources": [
    {"path": "/project/.agents/skills/_shared/check.md", "reason": "Required check instructions"}
  ]
}
```

Each skill/resource may declare `requires` references of kind `skill` (`name`),
`resource` (`path`) or `rule` (`path`). Paths are exact absolute files. The
coordinator declares every additional dependency; Host policy must independently
admit every requested node. A declaration is not a permission grant. Mandatory
Host rules and the module review skill remain required. Missing, ambiguous,
unreadable or excluded dependencies refuse with the responsible edge. Markdown
links are not inferred and missing skills are not installed automatically.

The Host callback receives `task.context` and returns selected `rules`, `skills`
and optional `resources`. Prepared skills retain canonical `root` and logical
`sourceRoot`; resources retain canonical `path` and logical `sourcePath`, plus
reasons and edges. Logical provenance supports native relative-resource mapping;
it does not authorize additional reads. Exact resources authorize neither their
parent directory nor siblings. Preparation and reuse compare the full declaration
and canonical selection; a changed declaration requires new preparation.
When an explicit worker name already belongs to a different repository in the
task, `spawn` names that repository and the requested one before checking for a
context mismatch. Neither refusal changes the worker's binding or worktree.

Native `lead`, `spawn` (including teamleads), `review` (including approvers) and
`report` accept `--context-purpose technical|user-facing|author-voice`,
`--context-file <JSON declaration>`, and `--replace-context`. Library callers
use `contextPurpose`, `contextDeclaration`, and `replaceContext`. Native selected
delivery requires an explicit or recorded purpose. Child participants do not
inherit an owner's additional declaration. Unsupported Hosts refuse an explicit
declaration instead of ignoring it. Saved `participantContext` selections carry
digest-bound `participantContextProof` metadata (SHA-256 item/composition hashes,
task, role, root scope, and purpose); normal reuse preserves confirmed prior roots
across canonical catalog directory moves when contents verify, while tampering,
same-named skill or resource substitution, composition or purpose changes,
MCP permission diffs, Git checkout linkage mismatches, and unproved saved selections
refuse unless `--replace-context` is passed explicitly with fresh launch admission.
Context delivery status (`contextDeliveryStatus`) stays `delivered` only on the
same launch generation and uncompacted epoch (resetting to `unknown` after Codex
`thread/compacted` or across runtime launch generations).

Managed preparation normalizes the explicitly trusted Host store and working
roots before appending owned task, plugin, skill or bootstrap paths. Two spellings
of one trusted root, including the macOS system temporary-directory alias, name
the same destination. Missing suffixes remain missing during planning. This does
not normalize an owned descendant through an existing link: symlinks below the
trusted boundary still refuse, including during the check before writes. A direct
driver preparation without an explicit trusted root retains its strict destination
checks; an arbitrary destination does not establish a new trust boundary.

Selected native delivery builds only the admitted skill/resource set in the
owned Claude plugin, Cursor/Codex worktree or private review container, OpenCode
holder, and private Codex home. Reviewer preparation does not add every personal
skill root. The native bootstrap names the authenticated task and purpose, and embeds each
exact selected resource's UTF-8 body with its canonical path and reason. This
supports standalone resources outside the working directory without a parent
read grant. Bodies are bounded to 256 KiB per file and 1 MiB in total; binary,
invalid UTF-8, changed canonical paths and oversized bodies refuse before
provider files or launch. Selected source opens require a regular file before
and after a nonblocking, no-follow open and check the descriptor against the
canonical source before reading. Skill copies still stream binary files and
preserve permission bits. Long selected Claude/Cursor prompts are delivered in a
task-owned bootstrap file with a short CLI pointer; only its owned directory joins
`--add-dir`, without admitting the resource's parent. Ownership and symlinks are
rechecked before writes. Declared skill-internal or sibling `_shared` files also
retain supported relative paths. Unsupported dependency layouts and non-owned
destination collisions, including foreign or symlinked Claude manifests, refuse
before writes or launch. Private Codex homes can also contain harness-generated
`skills/.system` files. Planning checks their topology; before provider writes,
the admitted launch executable must generate an exact pristine reference in a
fresh isolated home without a model turn. When these retained files need validation,
bare host command names resolve through
the participant's PATH before bootstrap; the session record pins that executable
for the holder and rejects a subsequent identity change. Reinstall preserves a matching system
subtree in place. Extra paths, changed types or bytes, symlinks and an unavailable
reference refuse. The generated marker alone establishes no ownership. See
[the private-home boundary](05-drivers.md#generated-system-skills-and-selected-context-reinstall).
Existing repository/provider/global discovery
can still supply independent instructions; selection does not rewrite those
sources or prove complete session isolation. Delivered bytes are local evidence,
not measured input, cache, output or tool tokens.

## BB Host context delivery

`promptobus/bb-host` exports `createBbHostIntegration`, `renderBbHostContext`
and the additive `createBbManagedAdmission`, with [public types](../../lib/bb-host.ts). The consumer
supplies `resolveHost(root)` returning a `BbContextHost` (which also accepts optional
`id`, `version` and `strictLaunchPolicy`), optional
`prepareEnvironment({root, role, signal})`, and `listTools` / `invokeTool` when
canonical servers are declared. `BbHostOptions` also accepts optional
`resolveOwnerHost`, `resolveStrictHost` and `requireStrictPolicy`. Registry, pipeline and MCP audience lookup use
only the context Host's `pipeline` field; they do not require a full `PromptobusHost`.
The default plugin resolves the standalone Host and refuses declared servers
without those adapters. Hosts without a selector retain existing unselected
delivery.

`createBbManagedAdmission(resolveOwnerHost, env?)` is the consumer's managed-launch
admission bridge. The explicit resolver receives a canonical execution path and
returns its trusted owner Host. Its canonical `workspaceRoot()` and
`promptobusHome()` pair is authority; an authorized nested checkout keeps its
actual execution path. `env` defaults to `process.env` and is captured once.

`scope(executionPath)` reads that pair. `begin(executionPath, intent)` durably
records the managed intent under the owner admission lock and returns the pair;
the consumer persists it before SDK spawn. After the actual BB thread ID is
returned, `complete(executionPath, intent, bbThreadId, expectedScope)` records its
permanent managed classification before provisioning or readiness. Completion
requires the exact pair returned by begin and re-resolves it before acquiring
any different owner's lock. Changed owner/store, missing intent or missing
scope refuses; no native identity or root eligibility is inferred by this bridge.

The bridge has only `scope`, `begin` and `complete`; it does not import or refresh
legacy native history. New-version owner state and actual native creation are
separate prerequisites. Neither an absent ledger nor a newly returned BB thread
ID proves a fresh native session. Known new bindings retain their supported
resume/reconnect path; unknown old IDs refuse without rewriting account history.
Ordinary BB roots use a separate owner-approved ordinary create operation and
actual same-ID native proof; this managed-thread bridge does not supply either.

Without a selector, collection preserves `collectRules(root)` order, highest precedence first,
and embeds each complete rule file and `skillsDir(root)` skill body in the initial
assignment. A reviewer also receives its module's declared review skill.
Each file must be text at most 256 KiB; the collected context is at most 1 MiB.
Symlink entries in `skillsDir()` refuse collection explicitly; they are not
silently omitted from successful context. The `_shared` directory contains resources rather than a skill; its files remain available through bounded Host resource reads.
Selected BB bootstraps name their authenticated task and purpose; exact resource
bodies remain available only through the authenticated resource tool.
Collection uses the actual ready BB environment after preparation and before
canonical finalization, including existing-path registrations and newly managed worktrees. It never reuses an
owner's context for a child environment.

`listTools({server, configuration, root, signal})` returns explicit tool name,
description, input schema and `access: read | write`. The configuration from
`participantServers()` stays host-side. External unresolved servers refuse.
`invokeTool` receives that configuration plus canonical tool/args, authoritative
role and `actor: {task, participant}`. The consumer owns canonical transport,
argument validation and private credentials. No protocol-specific client or
universal MCP injection is implied.

The authenticated `promptobus_host_context` tool inspects fresh context or reads
only declared rule files, canonical skill resource roots and selected exact resource
files. Selected resources remain metadata until explicitly read. The authenticated
`promptobus_host_call` tool admits only a current catalog pair. Reviewer/reporter
catalogs require complete Host write classification that includes every declared
write; denied pairs never reach `invokeTool`. Reporter uses the reviewer's readonly
classification selector; its authoritative invocation role and actor remain reporter.
SDK and engine identity checks occur before context reads or calls. Native reviewer
MCP stays disabled.

A source generator produces the consumer plugin variant; see
[setup](../../integrations/bb/README.md#consumer-host-setup) and
[ADR-034](../adr/adr-034-bb-host-context-delivery.md). Private source integration
and server configuration belong to the consumer. Regenerate and create fresh
participants when delivered context or the native tool catalog changes.

`BbHostIntegration.checkStep` resolves the subject Host and runs the existing
factual pipeline preconditions from canonical participant/result/assignment data.
The BB profile first requires the shipped worker/reviewer/approver names and kinds
in that order; unsupported configured shapes refuse. Native pipeline configuration
keeps its existing semantics. It is an operator/runtime host call, not a model tool. It neither grades result
content nor grants participant identity. [Currency](04-protocol.md#bb-workflow-result-currency)
records the BB projection and unchanged native semantics.

For the proposed owner-delegated review start, see the [dispatch design and replay plan](../guides/review-dispatch-proposal.md). Its boundary is explicit:

<!-- quote:../guides/review-dispatch-proposal.md -->
Native review remains owner-invoked.
<!-- /quote -->


## BB reviewer compatibility proof

The [reviewer transport](../../lib/bb-reviewer.ts) admits Codex through the
required effective runtime restrictions, without an exact or maximum numeric
version requirement. `openBbReviewer` also accepts an optional `beforeStart` hook
(`BbReviewerLaunchContext`), awaited before `connect`, for direct callers, while
strict host-resolved BB collections enforce Host launch admission before
`thread/start` and `thread/resume` through `createHostReviewerBridge` passing
an `authorizeLaunch` callback to `reviewerBridge` before calling
`openBbReviewer`. The provider verifies effective `readOnly` with network
access disabled, approval policy `never`, the requested model and effort, and
thread identity. It checks the private Codex home, every disabled feature and an
empty MCP server configuration before starting a thread. Only `auth.json` is
copied from the original home.

The root overview states the delivery and admission boundary:

<!-- quote:../../README.md -->
The root Git package does not include or install the optional BB plugin.
The optional plugin's constrained reviewer verifies the runtime restrictions without a numeric Codex version limit.
<!-- /quote -->

### BB rule source routes

The selected role distinguishes exact Host resources from independently
authorized bounded source reads and a complete owner-provided rule handover.
Source identity and explicit authorization establish what content was supplied;
they do not establish that a participant consumed it or resumed acceptance.
The existing role, current grant and available runtime route still apply.
Constrained reviewers gain no native tool or identity fallback. A missing
declared required dependency still refuses Host preparation.

The canonical role preface states the delivery boundary:

<!-- quote:../../lib/prompts/bb.ts -->
Declared Host resources are separate from bounded source reads and complete rule handovers supplied inline or as canonical artifacts. Use these other routes only when the owner explicitly authorizes them within the existing grant; retain their exact source identity and authorization. A handover is not a successful Host read; it does not expand allowlists or read roots, override role or current control, or bypass declared required-dependency validation and Host preparation. If required rule content is unavailable through an authorized route, stop acceptance.
<!-- /quote -->

### BB launch context admission

New BB `task create` and `participant add` calls require `--launch-context`,
bounded JSON of at most 256 KiB. The selected role's complete literal comes from
`renderBbInstructionSkill(role)` in `promptobus/instructions`; its name must match
`BB_ROLE_SKILLS[role]`. A separate Host catalog may be empty. The runtime supplies
the actual BB tool names and refuses missing or ambiguous native MCP bindings.

The input declares `ownedRoots`, provider-permitted `readRoots`, `role`, an active
`grant` with exact actor/task/token/phase, repository/branch/base/operations and
preconditions, `control`, `preparation` and `quota`. Owner confirmation, STOP,
noNewStages and current grants come from owner-published current control. Roots
and resource access are explicit owner inputs because the public SDK does not expose the provider's
complete filesystem permission profile. They grant no wider session permissions.
The actual environment path, branch and base are checked through the public SDK.
For a provisioned environment the owner declares the expected target; admission
checks its actual identity after preparation and before substantive delivery.

`control` is `{ mode: "current", reference }`. The exact reference contains a
normalized real control `directory`, `owner: { task, participant, projectId,
environmentId, hostId, root }` and declared owner `readRoots`. Task creation pins
it in canonical `task.adapter.bb.currentControl`; later contexts and updates must
match it. The runtime validates the current owner identity and reads control
through that authority, including for a constrained reviewer whose own filesystem
roots stay unchanged. A participant-selected file, an inline launch snapshot and
Root signals cannot replace this current reference.

The publish input is bounded to 1 MiB and contains that complete `reference`,
`ownerConfirmed`, `STOP`, `noNewStages` and `grants` keyed by actor. The stored
current document uses `format: "promptobus-bb-control-v1"` and adds its revision.
Updates use `control publish --task TASK --expected-revision N --input <JSON>`;
stale revisions refuse. Successful publication returns `{ revision, reference }`.
Omitting a grant or replacing it with a fresh token in the next complete
publication ends its old token. Each exact token record is bounded to 256 KiB, uses
`format: "promptobus-bb-token-v1"` and retains task, actor, token, grantSha256 and
state (`active` or `ended`). A token fixes the complete grant and moves only from active to ended.
Neither a delayed confirmation nor resume can revive it. A fresh phase supplies
the exact previous grant for a current token lookup and requires
`predecessorEnded: true`; it does not trust its old launch snapshot or scan an
ended-token history. These byte bounds cover current/token files; canonical
owner task metadata is verified and read separately.

Control updates authenticate the persisted canonical owner identity, token and
session independently of ordinary owner admission. A closed, orphaned or
unhealthy owner can still revoke through a deny-only monotonic update; it cannot
clear STOP/noNewStages, reconfirm ownership or issue new grants. A fresh owner
observation that is missing, errored or unknown also forces deny-only updates;
observation failure keeps revocation available. Stop and delivery
epochs keep their separate authority. See [ADR-037](../adr/adr-037-bb-current-control-authority.md).

Preparation records exact argv commands, `complete` or a concrete `notRun`
reason. Quota declares its authority, `missingUsage: informational`, soft/hard
limits, maximum active participants including the owner and `PAYG: false`.
Missing participant usage does not revoke a Root-controlled grant. No freeform
assignment keywords are interpreted as authorization or quota policy.

The entire validated context and selected role literal enter the initial
immutable assignment. The first ordinary work turn authenticates actual BB task
and mailbox tools; a refusal is reported once, without another diagnostic model
or a native-tool fallback. Configuration admission and SDK fixtures do not prove
that a provider completed this workflow. Persisted file/inline bindings are
historical evidence and remain explicitly `notMeasured`; they cannot authorize
substantive work. An existing legacy task cannot acquire a reference through
resume or a fresh phase. Use an explicitly initialized new task through the
supported route, preserving the historical task and evidence.

Historical native measurements retain their exact builds and scope:

| Codex build | Measurement | Limit |
|---|---|---|
| `0.162.0-alpha.2` | Native sandbox and bounded-read denials measured on 2026-10-08; historical full BB role workflow | Does not establish enforcement on another build or on the current source |
| `0.162.0-alpha.17.2` | Isolated native permission proof on 2026-10-11, `gpt-6.1-sol` / `high`; effective restrictions verified; actual `apply_patch` refused; outside-root read refused; before/after canary SHA256 equal; app-server exited and scratch removed | Does not establish installed-plugin promotion, BB lifecycle cancellation or a full BB role workflow on this build |

From the repository root with authenticated Codex available, run the bounded proof:

```sh
node scripts/prove-bb-reviewer-permissions.mjs --native
```

The [retained proof](../../scripts/prove-bb-reviewer-permissions.mjs) tests the
current transport source directly, without a provisional version rewrite. It uses disposable
non-Git scratch and one model turn with a 120-second deadline. It records actual
app-server arguments, private-home initial filenames, effective configuration,
profile, evaluated tool inventory, raw streams, exit/signal/error, canary hashes
and cleanup, including resolved executable path, binary SHA256 and version before
and after the child. It requires exactly one native exec call whose entire source
equals the reviewed template shared by the prompt and verifier: bounded reads
and one awaited apply_patch with the exact canary patch. Its output must match
the exec call id and measured turn id and corroborate the independent router
stderr denial from the same isolated child. Printed text cannot replace that
stderr. Changed source, targets, calls or turns fail the proof.
The nested patch has no separately observed native target, call or turn event;
target attribution uses exact exec source and the isolated child's router denial.
The exact historical exec template is also recognized for replay of retained
measurements. Replay verifies historical enforcement without measuring a new
runtime. A failed direct-call-only proof remains failed.
After-hashes are read before scratch deletion even when another assertion fails;
unavailable hashes remain null with their read errors and fail the proof.

The [offline regressions](../../test/bb-reviewer-permission-proof.test.mjs) exercise
the captured evaluated inventory array and object form, unknown tools, malformed
or ambiguous inventory, and failure cleanup. Profile substitution, forged calls
and cancellation use deterministic app-server fixtures in the
[transport tests](../../test/bb-reviewer.test.mjs). These fixture controls are
separate from the actual native operations. Missing or widened runtime restrictions
refuse startup even on a previously measured version. A failed or incomplete native
proof does not establish enforcement on the measured build. Review and installed-plugin
promotion are separate steps.

## Repository-selected participant content

A Host can select content for each target repository. Native worker, reviewer and approver assembly passes that repository to plugin, MCP, review-skill and write-classification callbacks. The optional `participantLayoutRoot` selects native skill files and Claude skill visibility settings. It does not change the task store, routing paths or participant worktree. BB collection passes its actual prepared environment to the same content callbacks.

When `participantLayoutRoot` is absent, native skills use `workspaceRoot()`. A `null` layout disables native skill files; the independently declared Claude plugin remains controlled by `pluginDir`. Existing Hosts can ignore the additional arguments. Root roles without a target repository retain workspace defaults. The consumer resolves module requirements and ensures that its selected paths describe one composition.

Every bound participant dispatch rechecks owner-published current control before admitting a model turn, including anonymous assignment delivery and user input. Existing Promptobus admission points, including bound reviewer reads, use the same owner-validated reference. A `STOP` or ended grant observed during dispatch validation refuses the turn even if the participant was valid when launched; legacy file/inline context is insufficient. SDK pause and message ownership remain separate: user input can bypass automatic-delivery pause while its current grant is valid. User text does not reactivate a revoked grant.

## Native observer dashboard

The optional [native observer](../../integrations/bb-native-observer/README.md) is a
BB navigation page for Promptobus sessions. Configure an enrolled host and owned
canonical store/native roots. The page is a board of active runs: a lane per run,
a column per pipeline step and a card per piece. An inferred pipeline ends in **Done**.
A card opens the piece's history and, for a BB participant, its thread. Owner notifications watch one run
selected on the page. The
selection persists in plugin Settings. Each view names its host, roots and task;
configuration changes invalidate pending views before they can combine identities.
Catalogue and selected-snapshot errors remain separate, so a broken selection
leaves the configured identity and healthy sibling choices available after remount.
Discovery returns at most 256 valid tasks from at most 4096 scanned directory
entries, active tasks first, with an explicit truncation flag. Discovery limits or errors do not block
the independently read selected task.

The host exposes read-only `snapshot`, `tasks`, `ownerFeed`, `board` and
`pieceHistory` calls. The server exposes `snapshot`, `view`, `tasks`, `board`,
`pieceHistory`, `selectTask`, `wakeStatus` and `bindOwner`.
Both `selectTask` and `bindOwner` persist plugin configuration.
When a native run starts under a host-declared pipeline, its task journal records
the ordered step names in `adapter.pipelineSteps`. For a recorded startup order, the final column is **Next step unconfirmed**.
The board uses that order as its baseline;
`digest` and step admission still consult the current host. The board labels a
missing step as a startup expectation and shows additional observed participants
and their history even when their steps were absent at startup. Without a snapshot, the board uses
the shipped steps followed by extra steps in participant address order.
Observation reads validated selected-task inbox/history and matching native
registry/receipt records without consuming mail or opening a writable engine.
For each sampled board lane and piece-history read, the observer considers the
newest 4096 inbox/history references in canonical ID order. The board shares an
8 MiB budget for message, intent and stall reads across all sampled lanes, in
addition to bounded task discovery and task metadata. Piece history has its own
8 MiB budget. The board and history report incomplete samples without treating
budget exhaustion as a lane failure. On the board, an open delivery intent
marks pieces containing its sender or a recipient. Its message does not advance
a step or enter piece history while the intent is open, even with partial delivery.
Intent inspection is read-only and uses the same owned-file boundary as history.
An intent whose JSON cannot yet be parsed or that changes during a bounded read
keeps its ID out of placement and history. The lane and side panel report an
incomplete sample and keep the cards and selection. Growth past the record size
limit and other owned-file violations still refuse. Only bytes read are charged.
Native detail requires a matching canonical launch binding. Current Codex workers and
reviewers reserve a launch ID and retain it when they persist the native session.
Legacy records without a launch ID display canonical participant fields only. The observer
provides no canonical sender, ACK, launch, recovery or Stop controls. Recorded results and
review outcomes retain their canonical types and sender roles; owner acceptance
is not inferred. Native registry activity does not prove process liveness, and
full native transcripts and command output are unavailable.

The selected-run view refreshes one second after the preceding read finishes; the
board and an open piece history refresh two seconds after theirs. The page discards late
responses after disconnect or task changes, and retains the last successful
sample with its identity when a read fails. Errors, disconnection and snapshots
older than ten seconds are labelled paused or stale. Remount and plugin reload
recover the explicit selection without restarting native actors.

Plugin tests require the pinned root development dependencies and always rebuild
the core before the producer regression loads its adapter. The self-contained
host bundle has no root `dist/` or root dependency requirement. Source tests and
clean-bundle fixtures are separate from actual BB visual verification.

Owner notifications are a built-in background service. Explicit binding validates
the actual BB Codex thread against the canonical task owner's native session and
selected host. Initial binding does not replay history. New questions, results,
reviews and errors can wake that owner while the page is closed; status alone
does not wake it. Durable delivery markers prevent replay after reload. Unconfirmed
delivery pauses notifications for inspection. The service sends only BB hints;
canonical mailbox consumption remains with the owner. Selecting another task
disables the old owner binding. See the integration's live verification checklist
before accepting the UI.

## Managed HTTP launch environment

Managed HTTP preparation happens after the final native launch plan is built and
before its files or provider process are started. The private launch coordinator
replaces the MCP entries on that same plan; it does not prepare a second native
session. Pending grants allow protocol initialization and tool discovery without
constructing an actor Host, joining a task or handing over contact points. Actual
tools require owner realization of the native ID from the owned launch record.
Codex additionally requires the matching actual Core tool-call thread metadata.

An owned record carries canonical store, task, address, ref and launch generation
before native startup. A future lead task retains a pending reservation until
the actual native session has been published as its owner; it does not create a
placeholder owner. Additional task connections receive separate grants and
credentials even when the native process and session are shared. Replacing a
record generation or its native ID invalidates the old binding.

Each managed request is authorized against the launch record revision it read
before observing the participant; that revision must survive the observation.
Owner publication writes the same record during startup, so a request whose only
change is that revision gets up to three complete fresh proofs before any
dispatch: current unchanged grant, process lifetime, native binding, participant
and observation. The participant harness, session and native launch stay pinned
across those proofs. A changed identity, generation or credential refuses
immediately; dead and unavailable observations keep their 401 and 503. Sustained
record churn still ends in 409, and a refused request performs no effect. The
revision-drift and within-attempt identity refusals end with a `[stage: …]` tag
naming where the proof failed: `exhausted 3`,
`within-attempt participant identity`, or `returned fence: <caller>` for the
synchronous recheck after authorization returns (`authenticate`, `finalize`,
`body`, `dispatch`), with `: participant identity` when the identity moved.

After a complete stable proof, a synchronous Codex fence can refresh a record
publication that changes only `lastEvent`, `lastEventAt` or `rateLimits`.
These holder telemetry fields do not change the authority already observed.
The service reads the current private record between matching file revisions
and compares every other field with the proved record. A byte-identical rewrite,
unknown field change, Stop state, native identity, process, permission or launch
change still refuses. Grant and participant checks still run at each fence;
other harnesses and the asynchronous proof attempts retain exact revisions.
This refresh neither reruns a tool nor changes its saved outcome.

Cursor startup reads its native record and participant together under their
shared task lock. Process and database proofs run outside that lock, then the
final locked check still rejects a changed owner generation.

A completed death observation remains terminal for a process-scoped client with
the same PID and birth, allowing cleanup to release its protocol resources.
Alive, unknown and managed observations keep their existing freshness checks.

`PROMPTOBUS_OWNER_ENV_FILE` names an owned private snapshot scoped to the
canonical workspace, store and runtime. It captures the common root account
environment before participant preparation. A managed caller must inherit that
reference; relabelling its own private environment as common does not authorize
a cold owner startup. Snapshot files and client credentials require mode `0600`
and refuse foreign ownership, symbolic links and a different service scope.
The full bootstrap snapshot is separate from the finite Worker poll projection.

Generated native configs contain credential references, while the actual native
process receives its own credential reference. Claude uses a per-launch
[`headersHelper`](https://code.claude.com/docs/en/mcp#dynamic-headers) invoking
`service headers --client-file <owned-file> --service-home <base>`. This read-only
helper validates the runtime, staged record and actor scope; it does not start
the service or write credentials. Its JSON stdout supplies the bearer header.
Cursor uses [`${env:NAME}` interpolation](https://cursor.com/docs/mcp#config-interpolation),
and OpenCode uses [`{env:NAME}` substitution](https://opencode.ai/docs/config/#env-vars)
with remote OAuth explicitly disabled. Codex uses its bearer environment-variable
reference. Literal bearer bytes do not enter task or project configuration.
The private `service-launch` functions support this ordering; native launcher and
hook activation must also preserve the owned-record barrier.

Claude’s generated SessionStart command carries the same explicit client-file
and service-home reference, so a reused native daemon environment cannot select
a previous launch. The hook also checks its home, task and role against the
staged client; conflicting root profiles or foreign references refuse. After
successful owner realization, that hook registers the actual native contact
point before the first turn. Unpublished or foreign starts cannot transfer it;
child messaging socket/token values are never copied into the service actor env.

While native binding is pending, an unchanged task/participant/record/launch
tuple remains unknown: an absent prelaunch native session is not proof of death.
Pure discovery remains available, while actor tools require realization. A
replaced tuple retires normally.

The managed SessionStart handler binds the actual hook payload before running
the ordinary loop guard. Claude supplies `session_id`; Cursor supplies
`conversation_id`. Inherited native identity variables are never a substitute.
A future owner may publish its native record while its task is still absent;
that operation keeps the HTTP grant pending until the launcher publishes the
actual owner. A missing or disabled hook cannot authorize an unbound tool call.

### Shipped BB root invocation

The installed `promptobus-bb-root` is an owner-only profile preparation entry.
Ordinary BB creation through it is blocked: the public BB invocation does not
supply trusted provider-owned proof of the selected Codex home and launch
context before creation. A separately initialized app-server and its trusted
hook hashes do not establish the effective context of the BB provider.

```bash
promptobus-bb-root --root /absolute/workspace --profile ordinary-owner \
  --native-store /absolute/native-account-store \
  --project prj_owner --environment env_owner < ./owner-prompt.md
```

Node 26+, macOS or Linux, the public BB CLI and matching optional plugin are
required for this preparation. The binary constructs `createStandaloneHost`
from the canonical explicit workspace, its own package version, Node executable
and matching CLI. It validates explicit selectors and at most 64 KiB of UTF-8
prompt input. `bb environment show <id> --json` must confirm the project,
environment and canonical path. `--native-store` is an existing native account
store, not a configuration or proof of the BB provider. No account, native trust
or global configuration is changed.

Callback-free profile approval retains the existing owner scope, runtime,
account-store and creation-operation checks. The bin-private preparatory writer
accepts only the exact approved HTTP server descriptor and the ordered
`planHookInstall(..., {rootProfile})` hook plan. New files are exclusive owner-only
writes. Existing configuration needs the exact owner marker, canonical fields
and hook bytes; unowned, linked, replaced, changed or partial files refuse. A
same-profile update can change only the owned service port while preserving the
helper and hook bytes. Verification detects later replacement instead of
rewriting it. The existing service lock serializes this preparation.

After confirming these files, the shipped command exits 2 with JSON
`ready: false`, `reason: "provider-context-unavailable"` and
`creation: "notAttempted"`. It does not call the isolated native trust reader,
provide a hook-approval operator instruction, invoke a creation callback or
request a public BB spawn. Trusting a probe home cannot unlock this route.
No bound, completed, native-ready or first-tool claim follows from preparation.
Ordinary BB creation is optional for release; this entrypoint remains unsupported.
Standalone ordinary workflows remain required.

`creation: "notAttempted"` applies only to the current command. Callback-free
library descriptors do not expose the saved creation field, so their shape is
not evidence that an operation is absent. Existing library-owned pending,
uncertain and bound records remain byte-exact when the command refuses. The
original project/environment tuple is still checked, including scoped/unscoped
mismatches. The library's trusted consumer callback, CAS binding, known native
bindings and recovery routes below are unchanged; this refusal adds no reset,
retry, deletion, history adoption or replacement route.

The existing bin-private renderer, scope readers, configuration verification
and isolated native status helper retain their focused tests. An isolated
status result describes only its own app-server; it never establishes the
selected BB provider's launch context. The packed `bin` directory and existing
npm mapping ship the command without adding a package export.

### BB Codex root profiles

`approveCodexRootProfile(host, { id, nativeStore }, env)` on
`promptobus/integration`, also exposed as `service profile --id <id>
--native-store <path>`, approves the exact canonical workspace, store, runtime
and existing native account-session directory. It requires a root account
environment and a public `bb` CLI; a managed participant cannot approve one.
The result contains the bus HTTP descriptor and the single ordered SessionStart
command. The consumer writes `server` through its existing native configuration
writer and supplies the same descriptor as `{ rootProfile }` to `planHookInstall`.
Its managed install/sync applies that plan and requires reconnect. The helper
requires native Codex `http_headers_helper` support.

Owner code may explicitly pass `createRoot` in the same options object. This
trusted callback receives the profile descriptor and invokes the ordinary public
`bb.sdk.threads.spawn` with fixed owner configuration: Codex provider, the approved
execution environment and no origin/source/resume/fork input. It returns that
call's actual `{ id }`; actor-supplied IDs and freshness hints are not accepted
creation adapters. No callback means no spawn.

The owner reserves one operation for that exact profile before calling it, then
releases the admission lock for the asynchronous SDK call. It reacquires the
original scope and CAS-binds only its returned BB ID. The original coherent
profile/snapshot revision is captured before asynchronous readiness and rechecked
under the owner lock; preflight carries that same revision through realization.
It never adopts a later profile revision as a baseline for an older owner object.
Repeating a pending,
uncertain or completed operation never calls the callback again; approve a
separate profile for a deliberately new ordinary root. A changed owner/profile
or operation refuses late publication. Partial creation failures remain uncertain
without automatic retry or old-ID adoption. `creation.state="bound"` reports BB
ID binding, not a native capability or successful first tool.

A native hook may arrive before the SDK response. It records its actual
process/session/transcript proof while the grant remains pending and tools
refuse. After BB binding, the same approval invocation rechecks that retained
proof and authoritative host-wide correspondence before realization. Repeating
the explicit approval with its trusted callback performs this owner preflight
without spawning again; the one-time hook need not run twice. A hook arriving
after binding uses the same realization path. Missing/revoked/incomparable proof
retains refusal; no earlier failed hook or SDK201 alone creates authority.

The optional POSIX package launcher is `promptobus-root --profile <id> --
<native-command> [args...]`. It uses the matching package CLI to ensure the
approved profile's owner and writes a private one-shot shell plan. The shell
removes that plan before `exec`, so the native command retains the launcher PID
and no per-root Node proxy remains. Node 26 is the minimum runtime; the profile
must have been approved with the same Node and consumer entry. Windows and
other platforms without the implemented process observer refuse this path.

Consumers can use the returned `execPlanCommand` prefix through their own CLI
entry instead. Append `-- <native-command> [args...]` as separately quoted
arguments, capture the private plan path, then source it in the POSIX launcher.
`service exec-plan --profile <id> --dry-run -- <native-command> [args...]` only
reads approval state and prints a plan summary: it neither ensures the owner,
writes an exec plan nor starts the native command.

This preflight issues no client credential and does not authorize a root from
the shell PID or inherited environment. The native headers helper and ordered
hook below still establish actual app-server lifetime and BB correspondence.
Executing a command through this wrapper is not evidence of native root
readiness. A missing BB correspondence cannot fall back to the separately
approved standalone authority below. OpenCode shell-root identity remains
unimplemented.

`service headers --profile <id>` ensures the owner before native initialization
and emits its own process-scoped bearer only to the native helper channel.
It does not read native IDs from environment variables. SessionStart reads the
first regular SessionMeta under the approved account store and requires the
same observed app-server PID, birth and private generation. The canonical root
admission lock spans public BB lookup and realization. Lookup must be complete,
unique and eligible and name the same canonical workspace and store. Unknown,
managed and archived managed bindings refuse; native Core tool metadata must
still match the bound thread on every call.

Identity uniqueness covers every Codex thread on the local host, including
hidden and archived threads in other workspaces and stores. A missing latest
typed identity anywhere in that inventory refuses this root. The consumer's
owner resolver establishes execution-path authority; it does not establish the
origin of a native ID. Filtering another owner's environment before reading its
identity could hide a duplicate resume of the same native session.

For an incomplete identity, inspect that thread's public identity events and
have its owner recover the identity through the supported BB/provider path.
Retry only after a complete stable inventory is available. Archiving does not
exclude a thread. If supported recovery is unavailable, this root profile
remains blocked pending BB repair; neither first/stale identity fallback nor
closing or modifying unrelated sessions is part of this recovery procedure.

BB execution paths and owner authority stay separate. The explicit
`resolveOwnerHost` may map different checkouts to one Host workspace/store when
the Host authorizes those execution paths. Begin and completion persist and
recheck that resolved pair; root lookup uses the same resolver for the candidate
environment. A resolver changing owner or store refuses before using another
admission lock.

Native helper output contains a credential and is never a diagnostic command.
A stopped or missing native hook leaves tools pending. After a listener crash,
the owner preflight must ensure service readiness before native reconnect; the
helper is not a universal reconnect trigger. Root configuration does not turn
static HTTP into a process launcher for other native profiles.

OS lifetime observation treats an explicitly observed zombie as exited even while
its parent has not reaped the PID. Unavailable birth observations, permission
refusals and incomplete output remain unknown. An exited zombie and a reaped,
absent PID are distinct cleanup observations; neither proves a native Stop
receipt or the exit of descendants.

Captured births are private versioned observations. Linux captures require a
verified procfs self-PID view, boot identity and PID namespace; Darwin observations
use a full parsed `ps lstart` in the C locale and UTC. Only comparable observations
can prove that a recorded lifetime ended. Old unversioned candidate records,
malformed births and a different observer namespace remain unknown, including
for lock or discovery reclamation. They are retained even if a PID-only probe
would return `ESRCH`. This private-format change does not provide live upgrade
or automatic migration of earlier unreleased HTTP candidates; use their exact
owner runtime to establish an owned shutdown and preserve the records. Legacy
state migration and birthless released-record resume are unsupported.

BB root generation succession uses its existing authoritative SessionStart and
fresh complete host-wide eligible correspondence for the same canonical BB
thread, native ID and approved profile/store. The previous captured native
lifetime must be positively ended. A reliably observed different birth in the
same verified view proves that old lifetime ended without waiting for or
signalling the PID's new occupant. Same-birth live and unknown or incomparable
observations refuse. One owner
transaction reserves one successor before realization, retains uncertain
callback state, and does not restore the old credential. Exact repeats of that
same new generation are idempotent. Unknown earlier mutation receipts continue
to block succession; this does not waive managed history or inventory guards.

### Standalone root profiles

`approveStandaloneRootProfile(host, { id, harness, nativeStore, executable }, env)`
is an additive `promptobus/integration` runtime export, with exported
`StandaloneRootProfileInput` and `StandaloneRootProfileDescriptor` types.
It approves a separate process-owned profile for a direct `codex` or `claude`
executable. `nativeStore` and `executable` are absolute, existing canonical paths;
the profile retains the executable's file identity. The profile ID cannot change
mode, harness, owner workspace/store, runtime or native account. Managed and BB
actor markers refuse this standalone approval/preflight.

The result contains `mode`, `harness`, `profile`, `busUrl`, canonical `root` and
`home`, a native `server` descriptor, one ordered `startHook` and the private
`execPlanCommand` transport prefix. Codex uses `http_headers_helper`; Claude
uses its native [`headersHelper`](https://code.claude.com/docs/en/mcp#dynamic-headers).
Neither configuration contains a literal bearer. The consumer writes `server`
through its native configuration writer, passes the same descriptor to
`planHookInstall(..., { rootProfile })`, applies the ordered hook and reconnects.
The hook plan remains pure and preserves ordinary Stop and other harness hooks.

Codex filters custom environment variables from HTTP headers helpers. If that
removes the launcher reference, the standalone headers path resolves only one
current private client for the observed native parent lifetime, approved profile
and owner runtime. It rechecks that generation before returning headers. An
explicit invalid reference still refuses without lookup. This read-only lookup
does not create native identity or admission; the ordered start hook must still
prove the actual session. The approved profile supplies the native account store,
not a default inferred from the helper's `HOME`.

For a package-owned profile, run the approved absolute binary through
`promptobus-root --profile <id> -- <executable> [args...]`. A custom consumer Host
requires its own POSIX wrapper using the returned `execPlanCommand` prefix.
Append `--launcher-pid "$$" -- <executable> [args...]` with separately quoted
arguments, execute the prefix directly with `exec` in command substitution,
require an absolute returned plan path and source that plan in the same launcher.
The package wrapper selects its adjacent package CLI; it cannot substitute for
the consumer entry that approved the profile. All descriptor commands retain
the same full owner Host and runtime identity. An extra intermediary process
cannot replace the required direct POSIX launcher parent.

This profile accepts explicit `--no-daemon` as the first
Codex TUI/resume argument, or an in-process `exec` command. It does not inject a
flag or adopt a shared daemon. Shared-daemon/remote Codex and background/cloud
Claude routes need a separate native lifetime proof and refuse this profile.
The standalone source rule is shared with [ADR-040](../adr/adr-040-shared-workspace-service.md#portable-native-roots-and-recovery):

<!-- quote:../adr/adr-040-shared-workspace-service.md -->
New Codex `exec [controls] [--] <prompt>` requires first SessionMeta source `exec`; the accepted
new `--no-daemon` TUI forms require source `cli`. An explicit resume of an already
known current-version binding retains its creation source (`exec` or `cli`),
including when an exec-created session is later resumed through the TUI.
Editor sources and unknown unbound identities remain unsupported.
<!-- /quote -->

Cursor's shell-to-bundled-Node origin and OpenCode shell-root identity are not
implemented by this interface. Each claimed native route still requires an
installed-package subscription workflow; a descriptor or source fixture alone
does not establish native compatibility.

For Claude, an owner snapshot without `CLAUDE_CONFIG_DIR` retains the default
account route only when the approved store is the canonical owner `HOME/.claude`.
The plan pins that trusted `HOME` and unsets any actor `CLAUDE_CONFIG_DIR`.
An explicit owner selector, including the same default path, or a nondefault
store keeps the canonical `CLAUDE_CONFIG_DIR` injection. Codex continues to use
the approved `CODEX_HOME`.

Preflight observes the actual direct POSIX launcher parent and creates a private
pending generation with a deadline. The one-shot plan deletes itself and execs
the approved native image with the same PID and execution cwd; it strips ancestor
actor/client/root references and adds only the current private owner/launch
references. Native discovery cannot create an actor while pending. SessionStart
must originate from the observed native process or its checked `/bin/sh` hook
child and supply the actual ID. Codex also requires the first regular CLI
SessionMeta inside the approved store, and every tool retains Core thread-ID
checking. Every use rechecks process birth, kernel executable image, current
launch reference and owner identity reservation. Unavailable observations refuse.
On Darwin, `/bin/sh` may execute the protected `/bin/bash` system image without
changing its PID or birth. Launcher and hook checks accept only kernel-observed,
fully canonical, root-owned regular `/bin/sh` or `/bin/bash` images without group
or world write bits;
names in argv, actor PATH entries and actor-owned copies do not qualify. Other
platforms retain the canonical `/bin/sh` image rule. Shell approval never grants
native authority before exec. Native file identity comparisons retain exact
BigInt device/inode values through initial, descriptor and final observations.
First binding also requires a supported NEW dispatch. The private launch records
the exact structured command actually exec'd. Accepted Codex NEW argv is
`exec [controls] [--] <nonempty prompt>`, `--no-daemon`, or
`--no-daemon -- <nonempty prompt>`. The bare forms are source-checked on
rust-v0.165.0, the exec controls on rust-v0.166.0. Their in-process ordinary branch invokes
`thread/start`, never a resume/fork target. The actual same-process CLI
SessionStart/transcript ID completes the correlation. Other selectors cannot
turn an unknown ID into a fresh session.

The exec controls are a closed set; each appears at most once and takes the
arity Codex gives it. Flags: `--strict-config`, `--ignore-user-config`,
`--dangerously-bypass-hook-trust`, `--skip-git-repo-check` and `--json`;
`--sandbox read-only`; and `--model <id>` (letters, digits, `.`, `_`, `:` and `-`,
starting with a letter or digit). Each `-c` takes one `key=value`
and names a distinct key from this list:

- `model_reasoning_effort` — a quoted effort name Codex knows;
- `projects` — exactly one entry, the launch's canonical cwd, with
  `{trust_level="trusted"}`;
- `hooks.state` — entries that are exactly `{enabled=false}`;
- `mcp_servers.promptobus.enabled_tools` — unique `promptobus_*` names;
- `mcp_servers.promptobus.tools` — entries exactly
  `{approval_mode="approve"}` for enabled tools only.

The prompt is the last token and never `-`. Without a preceding `--`, it
is neither option-like nor one of `resume`, `fork`, `review` or `help`.
Any other flag, key, value shape,
`=`-joined option, duplicate or subcommand is not NEW. Admitting a control as
NEW grants nothing: hook trust, sandbox and tool policy remain the native
invocation's own. Preflight applies the same classifier. It refuses a Codex
`exec` command that is not NEW and has no `resume` or `fork` token before
`--`. The refusal happens before the exec plan is written, including
in a dry run, so no native process, model turn or client grant is spent. An
argv carrying such a token, even as an option value, passes on to first binding
and is refused there unless it names a known binding. The classifier follows
rust-v0.166.0 parsing. It does not check the approved executable's Codex version.

Claude NEW mode is the foreground executable with no arguments and an actual
`SessionStart.source="startup"`. Its actual absolute transcript must be an
owned regular same-ID `.jsonl` file beneath the approved account store, without
symlinks or foreign write access. The official hook contract distinguishes this
from resume/clear/compact/fork; init-only, attach, picker and background selectors
are outside the accepted NEW argv. These source-backed modes still require
installed-version parser/producer and ordinary first-tool verification. Known
current-version bindings retain their separate exact resume/reconnect route.

Claude fires the startup hook before it publishes the session transcript. When a
component beneath the approved store is absent (ENOENT, every existing ancestor
owned, non-symlink and without foreign write access), the hook records a pending
startup candidate instead of `nativeStart`: actual session ID, transcript path,
capture time and the owner profile and owner-environment revisions read before
the hook's asynchronous root checks. Every request, the realization write and the
ledger publication compare those original revisions; a change refuses discovery
and realization and retains the pending record.

Only an approved fresh launch (pending, no-argument foreground
executable, no resume, no bound ID) can record it, and only before the original
preflight deadline after the full current root, ancestor, kernel and profile
checks. The candidate is not native authority: it creates no ledger binding,
`nativeStart` or actor, and never extends `expiresAt`. It lets the live owned
generation outlive that deadline for discovery while every request still passes
the current process birth, executable, profile and launch checks; `tools/call`
refuses with the pending-realization 403.

The first authenticated `tools/call`
after the same-ID owned regular transcript exists repeats the startup transcript
proof under the launch lock, records `nativeStart` and runs the ordinary owner
realization. A still-absent file keeps the refusal without revocation; a
transcript or realization failure revokes the generation. A preflight without a
candidate captured inside its deadline keeps the original expiry.

Standalone uniqueness covers accessible bindings under the canonical owner
workspace/store and approved native store, keyed by harness plus actual ID.
It is not account-global or host-global. Accessible corrupt or potentially
matching unknown managed provenance is not an empty or foreign binding. The
existing BB root profile keeps its separate host-wide inventory requirement;
missing BB integration is not a negative BB lookup.

Two bindings with the same harness and ID can coexist when trusted publication
proves different canonical native stores. A raw environment store hint is not
that proof. An unknown store still blocks a potentially matching identity.
The native ledger and root-admission state use version 2. Explicit owner/profile
initialization selects this policy before publishing new bindings; it does not
assert an empty native account history. Missing initialized state, JSON `null`,
corrupt state and older versions refuse without resetting or migrating evidence.
An unmarked retained ledger is not silently adopted. Independent Claude use
still requires native-ledger integrity; BB keeps its separate host-wide guards.

Historical BB refresh/import is not part of this contract. First managed Codex
admission uses a successful correlated `thread/start` on the actual owned
app-server/store. A first `thread/resume`, a native hook ID, an absent ledger or a
new BB thread ID alone cannot authorize an unknown identity. Ordinary BB roots
require the controlled creation operation above and actual same-ID proof; known root successors
retain positive predecessor death, owner/profile/store identity and generation
CAS. No account/config/credential/history reset supplies missing creation proof.

If a proved native process survives owner RPC loss or service restart, retain
its immutable binding. An unrevoked capability reconnects after the same proof.
After capability revocation, run `promptobus service preflight --standalone
--profile <id> --native-id <actual-id>` for that same owner, then reconnect the
native MCP server so its headers helper reads the replacement capability. The
ID selects the binding; it is not proof. Owner preflight requires the exact
PID/birth/nonce/store, the current approved native image and a durable owner hook
receipt. It permanently fences the old client ID and reserves one new pending
client. Unknown observation is a temporary refusal; explicitly repeating owner
preflight resumes the same pending reservation. The helper itself does not
rotate or realize credentials after a 401/403.

In-flight mutations refuse recovery. An uncertain mutation receipt survives
client removal, MCP reconnect and owner restart and blocks both capability
replacement and a later process resume. Resolve the original outcome before
continuing; a new client or native session cannot reset that uncertainty.
Changed native identity or provenance excludes that generation, and a missing
first hook has no trusted receipt from which to recover: repair the hook and
restart through the approved launcher.

A new process cannot inherit an old capability. Concrete recovery intent uses
`codex --no-daemon resume UUID`, `codex exec resume UUID`, `claude --resume UUID`
or `claude -r UUID` through the approved launcher. The captured old lifetime and
retained matching historical lifetimes must be positively ended using comparable
birth observations; bound and pending generations follow the same rule. The
owner atomically reserves one new pending generation, then the new
actual exec/hook must prove that same ID. Revoke, deadline and failed observation
do not prove death. Picker/latest/continue, names and other option ordering are
not classified as concrete-ID transition intent; `--fork-session` is a new
identity. An interrupted pending transition remains durably owned and can be
retried explicitly after that pending process is positively dead. Unlinking an
exec plan does not revoke a credential or release the identity reservation.
Birthless legacy managed records and unknown concrete resume IDs are unsupported.
Resume only a known current-version binding with its exact captured predecessor;
missing or incomparable proof remains refusal, without adoption or state repair.

#### New-state support boundary

| Route | First-binding creation proof | Known new binding |
| --- | --- | --- |
| Managed Codex | Own correlated successful `thread/start`, exact child/store/process | Explicit `thread/resume` after predecessor death and generation CAS |
| Managed Claude | Owned captured command/account directory, actual startup source, same-ID regular transcript and exact native kernel image/birth | Existing immutable binding and lifecycle fences remain required |
| Managed Cursor | Fresh persist command, its private start receipt and newly observed chat ID. The hook and named pane share a process birth/image and the process holds the canonical initialized SQLite file | Known current binding, no unknown-ID adoption or credential replacement |
| Managed OpenCode | Own authenticated createSession response; actual controlled filesystem DB and captured serve image/birth | Known current binding; unresolved outcomes retain the primary record/holder |
| Standalone Codex | Approved exact NEW exec/TUI argv, actual same-process CLI hook/transcript/store | Concrete known-ID resume and exact same-process reconnect |
| Standalone Claude | Approved foreground no-argument launch, actual startup source and owned same-ID transcript/store | Concrete known-ID resume and exact same-process reconnect |
| Ordinary BB root | Trusted owner ordinary create, exact returned BB ID/profile operation, actual same-ID native proof; managed completion is not root creation | Host-wide uniqueness, death and current-generation guards remain |

Acceptance still requires ordinary positive launch/first-tool proof on each installed
mode, early and late hook ordering, no duplicate callback on pending/uncertain
creation, scope/revision drift refusal and known-binding recovery. These are
source boundaries, not installed/native acceptance results. Cursor's real
sessionStart is asynchronous: pending discovery may succeed while tools refuse;
owner realization makes that same client ready without another spawn or bearer.
Unknown mutation outcomes are never automatically replayed. Durable Cursor file
proof needs the actual native process descriptor (own-PID lsof on Darwin), not a
path/ID or a forged synchronous hook. OpenCode explicitly controls its child DB
path and excludes simulation/memory/relative-DB routes.
 Old records
are retained unsupported. A newly initialized ledger never licenses an old ID.
