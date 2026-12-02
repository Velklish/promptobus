# Model routing: the catalog and overlays

The catalog is the maintainers' rating of tuples and ships inside the package. An overlay is a JSON file a person or a consumer writes to change what the catalog says — weights, ratings, allow and deny rules, the role floors, the pay-as-you-go policy — without forking anything.

The decision behind all of it is [ADR-005](../adr/adr-005-ten-point-scale-absolute-bands-calibrate.md); the command surface is [reference/03-cli.md](../reference/03-cli.md) § Model routing. This guide is the operational half: what is in the catalog file, how the layers combine, and the file to copy.

## Routed roles and the schema boundary

`ROUTED_ROLES` in `lib/model-routing/catalog.js` is the frozen runtime source for the routed participant vocabulary: `worker`, `reviewer` and `approver`. Catalog merge, validation, resolution, live-tuple accounting and telemetry consume that source. `RULE_ROLES` in the catalog and `ROLES` in the resolver remain compatibility exports only; each is the same object as `ROUTED_ROLES`, not a copied list.

The model-routing JSON schemas remain static artifacts. The parity test in [test/model-routing-catalog.test.mjs](../../test/model-routing-catalog.test.mjs) compares their role enums and closed property maps with `ROUTED_ROLES`, alongside the runtime default maps. Adding a routed role therefore updates the canonical list, its role-specific defaults and the static schema artifacts in one change.

`ROUTED_ROLES` names catalog roles, not every routed address. A declared routed step is admitted by the registry, uses its step kind's catalog role for ratings and live-tuple accounting, and keeps its own step name in decisions and telemetry. An address with no routed catalog role — such as `orchestrator` or a future role deliberately left unrouted — is rejected as unknown for policy role keys and resolver selection, and excluded from live-tuple accounting. Telemetry separately includes teamleads and the root orchestrator with a recorded identity or model; this does not widen catalog or resolver admission.

<!-- quote:../adr/adr-005-ten-point-scale-absolute-bands-calibrate.md -->
A named model with an explicit or unambiguous effort overrides the catalog role filter with `role-not-rated-named`, which names the requested role and the rated roles. Unambiguous means one catalog effort for that model on the named harness, or across harnesses when none is named, counted before policy and availability filtering.
<!-- /quote -->

Unnamed routing keeps the role filter. Overlays cannot widen or patch tuple `roles`; the schema and validator still refuse those fields, and catalog assessment requirements remain unchanged. Allow and deny layers apply to named routing except `deny.pools`, which an explicit `--model` can waive with a warning. Native inventory, availability, subscription exhaustion and PAYG safeguards still apply.

## The layers

```text
canonical catalog → host overlays, lowest to highest → CLI constraints
```

The host names the overlays and their order — `routingPaths().overlays`, lowest precedence first ([02-host](../reference/02-host.md)). The standalone host declares two:

| Layer | Standalone path | Whose it is |
|---|---|---|
| `user` | `~/.promptobus/model-routing.json` | preferences that follow the account across workspaces |
| `workspace` | `<promptobusHome>/model-routing.json` | a local exception for this repository set — and the writable layer |

A consumer that ships its own policy inserts a layer of its own between them; that is a host-side choice and needs no change here. A missing overlay file is normal, not an error: the host names paths, it does not promise they exist.

**Exactly one layer is the writable one**, whenever any layer is declared, and it is the layer `promptobus models strategy --set <name>` writes `defaults.strategy` into ([reference/02-host.md](../reference/02-host.md) § The writable layer). Under standalone that is `workspace`, and it sits inside the task store rather than in the repository root because the tool rewrites it: state, not configuration, and not a file anybody commits. **`<workspaceRoot>/model-routing.local.json` is no longer read and there is no fallback** — two paths under one layer id would make the file a person edits depend on which of them exists — so rules kept in the old file have to be moved by hand.

The host names a third routing file beside the two overlays, and it is not a layer: the availability cache, `~/.promptobus/model-routing/cache.json` under standalone, mode `0600`. Nothing in it is edited by hand — it holds what the harnesses last answered, and the one command that changes it deliberately is `promptobus models --clear-exhausted <harness>`. The `user` overlay and the cache sit under the home directory rather than the workspace because they follow the account the harness binaries are logged into, not one checkout; the `workspace` layer is per-workspace, which is the whole of what its id says ([reference/02-host.md](../reference/02-host.md) § Model-routing paths).

## What a layer may change, and how it combines

Three combining rules, and they differ on purpose.

| Field | Rule | Why |
|---|---|---|
| `weights.<strategy>` | the named set is replaced whole | a half-replaced set silently stops summing to 100, and the resolver would divide a component back by a weight nobody chose. Only the four ADR-005 strategies have one: `balance` orders tuples inside a harness by `balanced`, so re-weighting `balanced` re-weights the inside of `balance` with it |
| `deny.<kind>` | the lists of every layer are unioned | a ban written in any layer stands, and no layer above it lifts one |
| `allow.<kind>` | the lists of every layer are intersected | one rule then covers both lists — a layer's rule survives every layer above it |
| everything else | field by field | naming a field is how an overlay changes it; not naming it is how it leaves the layer below alone |

"Everything else" is `penalties`, `bonuses`, `qualityFloor.<role>`, `balance.band`, `balance.spendUnit`, `payg.allow`, one rating of one tuple (`ratings.<tupleId>.<rating>`) and one tuple's canonical priority (`priority.<tupleId>`). `reviewerQualityFloor` is still read as an alias for `qualityFloor.reviewer`; a layer that states both is a `quality-floor-alias` warning and the explicit key wins.

**Allow lists of different kinds hold at once.** `allow.harnesses` and `allow.models` are not alternatives: a tuple has to be named by every allow list that exists, and it is excluded by the first one that does not name it — `allow: { harnesses: ["claude"], models: ["claude-opus-5"] }` admits the Claude tuples that run `claude-opus-5` and nothing else. Deny is the mirror image and needs only one hit. The resolver applies allow before deny.

**A ban is final from below.** [ADR-005](../adr/adr-005-ten-point-scale-absolute-bands-calibrate.md) decision 5 made the deny lists accumulate: your file and a consumer's policy file both hold, whichever sits higher.

```text
// ~/.promptobus/model-routing.json    // a consumer's policy layer above it
{ "deny": { "models": ["a"] } }        { "deny": { "models": ["b"] } }
// merged: deny.models = ["a", "b"]
```

For a consumer policy layer that is the intended behaviour: its bans hold whatever a person writes. To try a model forbidden by a model or tuple ban, change the layer that wrote it — `promptobus models validate` prints each deny rule and its layer. An explicit `--model` may waive a pool ban with a warning. No allow list reaches a ban, because deny is applied after allow. Neither list can be cleared: the overlay schema refuses `deny: {}` and `deny: { models: [] }`, and every denied name must exist in its selector vocabulary.

**An allow list can now be unsatisfiable.** Because allow lists intersect, two layers narrowing different ways admit nothing at all, and every tuple is denied by policy from files that both say "allow". `validate` names both layers as `allow-intersection-empty`; without that check the symptom would be an empty candidate list with no explanation.

**Three more selectors**, and they work in `allow` and `deny` alike:

- `flags` names a mark the availability snapshot carries on a model — `no-zdr` and `off-allowance`. `deny: { flags: ["no-zdr"] }` takes every model the harness marks that way out of automatic selection. `off-allowance` is denied by the resolver even when no overlay names it: OpenCode model ids ending in `-free` or `-contributor` carry it, and `account.opencode.denySuffixes` adds further suffixes. It is checked against a closed list, so a typo is refused rather than silently matching nothing. A harness that lists no models has no flag to match, so an overlay flag rule gives no guarantee on such a harness — a run reports that as the `flag-not-in-inventory` warning. The built-in `off-allowance` ban does not raise that warning when no model carries the mark;
- `pools` names `cursor:auto` or `cursor:api`. Put `"deny": { "pools": ["cursor:api"] }` in an overlay to keep automatic routing in the included Cursor pool. A named `--model` can still use a denied pool and raises `pool-denied-named`. If no pool membership is available, a pool deny holds out Cursor until a probe or retained membership identifies its auto models;
- `byRole` scopes a rule to a catalog role or a declared step. `deny: { byRole: { security: { harnesses: ["cursor"] } } }` applies only to `security`; a `reads-diff` step also takes `byRole.reviewer`. Their denies union and their allows intersect. `models validate` refuses an unknown step name against the host's declaration.

Cursor's `quotaCost` also follows its pool: an `api` model uses band 10 for scoring and the balance spend penalty; an `auto` model uses its catalog band. The adapter's bucket list and billed event rows establish auto membership, stored as `autoPoolModels` separately from percentage windows and retained across a failed refresh. If `autoPercentUsed` is absent, known auto models remain in that pool while the api window binds known api models. When a refresh changes membership without usable new percentages, the old windows retain their ages and appear in the snapshot with `poolWindowsUnbound: true`; routing treats their remaining allowance as unknown until a fresh window is measured. The decision JSON repeats the flag in the Cursor availability row, and `models` labels the old windows `unbound: membership changed` beside their percentages. Its `unknown-remaining` warning names this cause. Without an auto list, pool membership is unknown, the catalog cost band applies, and an api window alone binds no tuple by guess. When no harness has a paceable window, `balance` takes the least-used measured pool within each harness before comparing their representatives by score.

An overlay cannot add or remove a tuple. Rating rows are the maintainers' work and go through the catalog; a person who wants a tuple gone denies it.

The top layer is the command line. `--harness`, `--model` and `--effort` are carried through untouched — they are constraints the resolver applies, and the CLI never silently replaces a value a person named. A lift whose `--model` no tuple of the merged catalog names is not routed at all: it runs the id as typed, still under the allow and deny lists in force for every spelling of it, so a newly released model works before the catalog rates it ([reference/03-cli.md § An explicit model the catalog does not rate](../reference/03-cli.md#an-explicit-model-the-catalog-does-not-rate)). `--allow-payg` is different: it is a policy change and is applied at this layer. It is opt-in only, so its absence does not undo an overlay that opted pay-as-you-go in.

## The catalog file

The shipped catalog contains 82 rated tuples across four registered harnesses. These are source counts, not a live listing or an account qualification.

`models/catalog.json`, shipped through `files` in `package.json`, valid against [catalog.schema.json](../../schemas/model-routing/catalog.schema.json). One row per thing that can actually be launched: `role + harness + model + effort`.

**Cursor carries effort inside the model id.** `lib/driver-cursor.ts` appends `-<level>` to `--model` when it is given an effort, and the level is a flat suffix of the id — `claude-opus-5-thinking-max`, `gpt-5.6-sol-high`. So a Cursor tuple's `model` is the full id and its `effort` is `null`; the resolver must not add an effort for it, or the run would lift `…-max-max`. Claude and Codex take the level as a separate flag, and their tuples name it.

Read the id, never the display name: `cursor-agent models` prints `claude-opus-5-thinking-high` under the name "Claude Opus 5 1M Thinking", with no level word in it, while `gpt-5.6-sol-high` is printed as "GPT-5.6 Sol 1M High". Nothing checks a Cursor id before liftoff — a wrong one dies in about two seconds with empty stdout and reads as a harness fault — so the listing is captured in [test/fixtures/model-catalog/](../../test/fixtures/model-catalog/README.md) and every Cursor row is pinned against it.

**Claude rows name a full model id, never an alias.** `claude --model` takes both — its own help says "an alias for the latest model (e.g. 'fable', 'opus', or 'sonnet') or a model's full name (e.g. 'claude-fable-5')" — and the alias is the trap. A row keyed on `opus` is a rating of whatever the vendor points that alias at today: when it moves to a new model, the row keeps its `quality`, its `speed`, its `quotaCost`, its `assessedAt` and its evidence, and starts describing a model nobody assessed. Nothing goes red — the staleness warning fires on the calendar rather than on a re-point, and this harness publishes no inventory for `models validate` to compare against (no `models` subcommand, no `--list-models`, on 2.1.251 and still on 2.1.263). So the rows name `claude-fable-5-1`, `claude-fable-5`, `claude-opus-5-5`, `claude-opus-5`, `claude-sonnet-5` and `claude-haiku-4-5`, the "latest" behaviour of an alias is given up on purpose, and a new model gets a new rated row. The 2.1.263 baked `aliases.haiku` entry points to `claude-haiku-4-5`, and its one-turn liftoff succeeded on 2026-09-09, so `haiku` is the one proven alias carried in the driver even though help omits it; `claude-mythos-5-1` was refused and remains out.

**The `fable` alias moved, and that is the rule being demonstrated rather than a problem for it.** When the Fable rows were written, the binary's baked catalog said `fable:{default:"claude-fable-5"}` beside `best:"fable"` and an empty `alias_migration` (2.1.251, read offline). On 2.1.263 it says `fable:{default:"claude-fable-5-1",per_provider:{gateway:"claude-fable-5"}}` and `latest_per_family.fable:"claude-fable-5-1"`, with `alias_migration` still empty. Under a row keyed on `fable`, that one edit in someone else's binary would silently have re-pointed a rating assessed against Fable 5's 95.0 % at a model nobody had assessed, keeping the `assessedAt` date that says otherwise. Under id-keyed rows, nothing happened: the `claude-fable-5` rows go on meaning Fable 5, and Fable 5.1 got rows of its own with its own evidence, its own hypothesis and its own date.

**Both Fable ladders ship, because the binary still starts both.** The decision was a read rather than a courtesy: 2.1.263's baked table holds `claude-fable-5` and `claude-fable-5-1` as separate first-party rows of `family:"fable"` — `display_name` "Fable 5" and "Fable 5.1", knowledge cutoffs January 2026 and June 2026 — both are in the binary's own array of accepted ids, `alias_migration` is empty so nothing is rewritten, and Fable 5.1's row names `fallback_3p:"claude-fable-5"`, the vendor's own statement that the predecessor is still served. A rated row is dropped when the vendor stops serving the model, which is a fact to be read out of that table; an alias moving off an id is not that fact. What the two ladders differ on is only what is published about them — Fable 5's `quality` cites a SWE-bench Verified figure, Fable 5.1's states a hypothesis, and the row says which.

A pinned id is only worth pinning if the binary takes it, and there is no listing to check that against. Two of the original three families were run once, on 2.1.251 on 2026-09-05; Haiku and Mythos were checked on 2.1.263 on 2026-09-09:

```text
claude -p --model claude-opus-5   --max-turns 1 'reply with the single word ok'   → ok
claude -p --model claude-sonnet-5 --max-turns 1 'reply with the single word ok'   → ok
claude -p --model claude-haiku-4-5 --max-turns 1 'reply with the single word ok'   → ok
claude -p --model claude-mythos-5-1 --max-turns 1 'reply with the single word ok'   → refused: "There's an issue with the selected model (claude-mythos-5-1). It may not exist or you may not have access to it."
```

The Mythos refusal is account-dependent: that message is the only evidence separating no access on this account from no such id.

**Neither Fable id was run.** Both were read out of the binary instead — `claude-fable-5` off 2.1.251, `claude-fable-5-1` off 2.1.263 — and that was judged sufficient because the read answers a strictly stronger question than the turn does. A successful turn proves the binary accepted the string; the binary's own baked model catalog is where that acceptance comes FROM. On 2.1.263 it names both ids as first-party rows of `family:"fable"` and lists both in its array of accepted ids, and `alias_migration` is empty. A turn could not have distinguished either id from a near neighbour the binary also takes; the catalog read names the exact strings. It also costs nothing against the plan, which matters more for the top-tier family than for the other two.

That is the check to repeat when a row is added — the offline read first, and a minimal turn only where the binary's own table cannot answer — with the method recorded in the row's `evidence`. A name the binary does not take fails at liftoff instead, where it reads as a harness fault. The set of ids the driver accepts and reports as its inventory is `MODEL_IDS` in `lib/driver-claude.ts`, and the suite pins every Claude row against it. The static dictionary is independent of the binary's version label. It is not a live model listing or a guarantee that every build accepts each id; actual CLI/API unavailable-model errors remain authoritative. Version discovery remains telemetry and does not remove model ids ([03-cli](../reference/03-cli.md#claude-code-what-its-adapter-asks)).

The lift is untouched: `--model opus` is as lawful as it ever was, and the driver's own default model is still the alias. What changed is what a *rating* may be keyed on. Cursor's hazard is the opposite shape — its ids carry the level, so a row must not also name an effort — and Codex's ids come from a listing the binary answers.

**Codex inventory is home- and visibility-specific.** On codex-cli 0.146.0, the measured command was `/opt/homebrew/bin/codex debug models`, run with the participant's exact `CODEX_HOME` and with each row's `visibility` recorded. That participant home returned ten rows: `gpt-5.4-mini` was present but `visibility: hide`, alongside three other hidden rows; two runs in the same home at `2026-09-12T14:12:47.696Z` and `2026-09-12T14:12:49.760Z` matched exactly. The same executable with `CODEX_HOME` unset was unstable across three calls on 0.146.0 — 8, 7 and 8 rows, not one stable seven-row set ([03-cli § Codex availability](../reference/03-cli.md#codex-availability)) — so a bare count from either home is not a participant inventory on that build. The resolver's hidden-row behavior is covered separately by the `model/list` adapter tests: it keeps the raw hidden row for snapshot fidelity, filters it from selectable inventory and prints a matching catalog tuple as `model-not-in-inventory`; catalog membership is therefore not a promise that every home exposes the model. It is not inferred from the debug listing: on codex-cli 0.156.1 the row names and hidden marks match — the two rows `debug models` marks `hide` come back from `model/list` only under `includeHidden: true`, and then with `hidden: true` ([03-cli § Codex availability](../reference/03-cli.md#codex-availability)). `models validate` stays offline because it has no participant home to inspect.

**On codex-cli 0.156.1 the owner's home and a participant home answer alike.** On 2026-09-23 the same command ran twice with `CODEX_HOME` unset. It also ran twice in a participant home built by the driver's own `makeParticipantHome`: a copy of `auth.json` and a config that trusts the working directory, with no MCP table. All four payloads were byte-identical, each with nine rows. Seven are `visibility: list`: `gpt-6-astra`, `gpt-6-sol`, `gpt-6-luna`, `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna` and `gpt-5.5`. Two are `hide`: `gpt-reserve` and `codex-auto-review`. The ladders were `low` … `ultra` for Astra, both Sols and Terra, `low` … `max` for both Lunas, and `low` … `xhigh` for `gpt-5.5`. So the 0.146.0 difference between the two homes did not recur on this build. `gpt-5.4-mini` was listed in neither home, and its catalog rows stay. On 2026-09-25 the four calls were repeated with the same byte-identical answer, and `model/list` was asked in both homes, with no turn: the two payloads were byte-identical, the seven `list` rows and no `hidden` one. The two `hide` rows come back only with `includeHidden: true`, which the adapter's preflight and the holder's start-path check both now send. On codex-cli 0.164.0, `model/list` returned eight visible rows and two additional hidden rows under `includeHidden: true`; a live `gpt-reserve` turn completed and its worker sent a status ([capture evidence](../../test/fixtures/codex-app-server/0.164.0/README.md)). The catalog now rates each listed effort for `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna` and `gpt-5.5`; the five added rungs use the existing base rows' ladder arithmetic.

**The GPT-6 rows** take the full ladders that listing offers, and their bases were rated by the steps below. Every page was opened on 2026-09-23.

- `codex-gpt6-astra-max` cites Terminal-Bench 2.1 under Codex CLI, 87.4 % ±0.9, which bands 9 on the Codex CLI pair. The SWE-bench Verified leaderboard this catalog reads carries no GPT-6 row. Its page does show a site-wide "Current leader · BenchAlign" banner naming GPT-6 Astra at 88.47, 90 % interval 84.0–92.9. That is the site's aggregate over 196 models, not a SWE-bench Verified figure, and it names no harness. The 2.1 page names no effort, so the figure sits on `max`, as described in [Re-rating a row](#re-rating-a-row). The Terminal-Bench 4.0 leaderboard does name the effort, and it puts Astra's `high`, `xhigh` and `max` level within one interval: 57.9 %, 57.9 % and 58.2 %. So the one-band-per-step ladder rates `high` and `xhigh` lower than that leaderboard measures them. Astra has no predecessor, so the successor rule does not apply.
- `codex-sol-max` is re-placed at a `quality` hypothesis of 8. It had been 10 on a Terminal-Bench 2.1 figure of 88.8, which the page no longer carries. Every measure that was opened and covers both neighbours puts GPT-5.6 Sol at max below Astra at max, which is 9, and above Terra at max, which is 7:
  - Terminal-Bench 4.0 under Codex: Astra 58.2 %, Sol 37.3 %, Terra 21.5 %.
  - Terminal-Bench 3.0: Sol 34.6 % against Terra 20.8 %.
  - The Artificial Analysis Intelligence Index: Astra 53, Sol 47, Terra 42.

  The only band strictly between 7 and 9 is 8. None of these figures has a pair for Codex, so the rating stays a hypothesis. The same pass re-banded its `speed` to band 2, at 72.6 tokens/s where it had been 90. Its `quotaCost` takes the vendor promotion of $4 / $20 and lands in band 4; the vendor says the promotion is in force at least through 2026-11-21. The list price of $5 / $30 would give band 6.
- `codex-gpt6-sol-max` and `codex-gpt6-luna-max` have no SWE-bench Verified or Terminal-Bench figure. Each is a hypothesis at its predecessor's band: 8 for Sol and 6 for Luna, and each moves when its predecessor does. The vendor post with the head-to-heads, `https://openai.com/index/introducing-gpt-6-sol-and-luna/`, answered HTTP 403, so none is cited. The one common measure that could be opened, the Artificial Analysis Intelligence Index at max, puts each successor level with its predecessor: 48 against 47 for Sol and 37 against 37 for Luna.

**The Grok 4.7 rows** are Cursor rows whose ids drop the `cursor-` prefix the Grok 4.6 ids carry: `cursor-agent` 2026.09.23 lists `grok-4.7-low` … `grok-4.7-xhigh`, each with a `-fast` twin that the catalog does not rate, as it rates no `-fast` id of any family. The base is `high`, like its predecessor's, and every page was opened on 2026-09-25.

- `quality` is a hypothesis of 8, the band of `cursor-grok-high`. The one figure a pair could band is Terminal-Bench 2.1 under Vals AI, 73.41 % at xhigh, which gives 5. The predecessor was placed by 2.1 figures under other harnesses, and every head-to-head on xAI's launch page puts 4.7 above 4.6, so the successor rule keeps 8. Terminal-Bench 4.0 lists 4.7 at 37.6 % under Grok Build, beside GPT-5.6 Sol at max, quality 8, at 37.3 % under Codex; that pair is keyed to Claude Code, so neither figure is banded.
- `speed` cites Artificial Analysis at 52.4 tokens/s, band 1, and `quotaCost` the xAI list price of $2 / $6, blended $4, band 1. The Grok 4.6 rows keep their `quotaCost` of 10, a hypothesis from a local usage spike: xAI now lists grok-4.6 at the same $2 / $6 (docs.x.ai/developers/pricing, opened 2026-09-25), but whether Cursor's `cursor-grok-4.6` is that model is not established — the Cursor display name moved from "Cursor Grok 4.6" to "Grok 4.6" between the 2026-09-05 and 2026-09-25 listings — so no price is attached. On ratings alone the `quality`, `balanced` and `economy` weights put 4.7 above 4.6 at every rung, while the `speed` weights keep 4.6 ahead on its speed band; a local correction of the `quotaCost` band goes through `models calibrate`.

**Three of the four harnesses have catalog-rated reviewers.** The reviewer floor is a quality of 9 on the ten-point scale ([ADR-005](../adr/adr-005-ten-point-scale-absolute-bands-calibrate.md)), and fifteen rows qualify. They are Claude Code's Fable ladders and both Opus ladders at `high`, `xhigh` and `max`, Codex's `gpt-6-astra` at `max` and `ultra`, and Cursor's `kimi-k3` at `max`, whose SWE-bench Verified 93.4 bands 9. No Sol rung is a reviewer, because both Sol base rows sit at 8. Under the old 1–5 relative ranks no Cursor row cleared the floor at all; that was a property of a five-step scale over a narrow field rather than a rule about Cursor, and it is exactly what absolute bands were meant to fix. OpenCode's only catalog tuple is rated for worker, not reviewer or approver. That limits automatic catalog selection, not the [native driver's lift support](../reference/05-drivers.md).

**The same three harnesses have catalog-rated approvers.** The floor is 7, and 15 Claude Code,
12 Cursor and 16 Codex tuples reach it with an assessed base row at the same floor.
Cursor offers the Gemini 3.8 Flash high and medium, Grok 4.7 and 4.6 medium through
xhigh, Kimi K3 low, high and max, and Gemini 3.7 Flash high rows. The GLM 5.2 max
row is excluded even though its interpolated quality reaches 7: its assessed high
base row has quality 6. Each approver works in a separate worktree based on local main, and
the clone root receives its acceptance commit by fast-forward
([ADR-024](../adr/adr-024-approver-acceptance-in-own-worktree.md)). Codex refuses
a clone-root project hooks file it did not write, or a config file whose TOML
cannot be parsed, before creating the worktree. A valid clone-root config did
not add a server or override the participant home in a live probe.
The Cursor lift was proven with `gemini-3.8-flash-high` from the api pool;
[05-drivers § Approver worktree](../reference/05-drivers.md#approver-worktree-project-layer-and-publication)
records its hook, bus, permission and clone-root evidence.
The lift is `review --approver` once a reviewer result is on record; acceptance work makes costly
state changes, and [ADR-024](../adr/adr-024-approver-acceptance-in-own-worktree.md)
records why that work rejects 6 without buying the independent defect discovery of 8.

**Upward interpolation never makes a rung a reviewer or approver.** An effort step raises the interpolated `quality` by one band, so a rung above its base row can cross a role floor on arithmetic alone — an unmeasured rung claiming a role its measured base never earned. So a tuple is rated for automatic selection as `reviewer` or `approver` only when its own effective rating AND its base row's effective assessed rating are at that role's floor. Effective means the general `ratings` with that tuple's `roleRatings[role]` override applied, exactly as the resolver scores it. `codex-gpt55-xhigh` is the live reviewer case: it interpolates to quality 10 from a base row assessed at 8, and remains outside reviewer. `models validate` refuses a catalog that says otherwise.

**Money is not `quotaCost`.** A row carries both and they are different facts. `ratings.quotaCost` is a 1–10 band of how much of the *subscription* a run on that tuple spends, and it is scored on every routed pick. Money lives in `prices` (per million tokens) and `billing`, it is never scored at all, and it reaches a decision as one gate: a `billing: "payg"` row is excluded as `payg-not-allowed` unless `--allow-payg` or an overlay's `payg.allow` admits it. Every row shipped today is `billing: "subscription"` with all three prices `null`, because money per token is meaningless for a run billed against a plan. That is not the same as "no price is known": the vendors' published list prices ARE the basis of every `quotaCost` band, blended as `(input + output) / 2`, banded against the dated $2.50 → 1 / $30 → 10 anchor pair and cited in the row's `evidence`. A promotional price never moves the anchor — it applies to the model's own figure while the cited promotion is in force, and the row's `evidence` names the list price, the promotion and the band the list price would give, so the row is re-banded the day the promotion ends — they are evidence for a subscription rating, not a price this package would ever charge against. Reading a low `quotaCost` as "cheap in money" is the mistake this split exists to prevent. The `gpt-5.6-sol` max records in [the calibrate fixture](../../test/fixtures/model-routing/telemetry.jsonl) are scaled to agree with `codex-sol-max`'s promotional band 4. When the row re-bands at the promotion's end, rescale them.

**An unrated model is not a tuple.** The catalog holds only models the maintainers assessed against a source they named: every row carries `source` and `evidence`, and a model nobody could assess at all gets no row.

**A hypothesis is a row that says so, not a row that is missing.** Where no figure can be cited for *that exact model and effort rung*, ADR-005 refuses to invent one — but it does not refuse the row: the rating is named in `evidence.hypothesis`, the reasoning behind the band is written in `evidence.text`, and the row ships. Dropping it would remove a model from routing just because a leaderboard has not measured it. Of the 23 base rows (rows without `evidence.interpolatedFrom`), 13 carry a `quality` hypothesis. What `validate` refuses is a rating with neither a source, nor an interpolation from a base row with evidence, nor a stated hypothesis.

**`evidence` says which of its numbers are published and which are not.** The field takes the v1 string still, but the shipped rows use the object form ADR-005 asks for — `{ text, sources, interpolatedFrom, hypothesis }` — and `validate` reads it: for each of `quality`, `speed` and `quotaCost` the row must either cite a figure in `sources` (the benchmark or price source, its version, the agent harness where the page names one, the figure, the size of the field the band was cut from, the URL and the date it was seen), or be marked `interpolatedFrom` a base row with a citation or hypothesis, or name that rating in `hypothesis` — "no citable figure for this model and effort rung, and here is the reasoning instead". A rating in none of the three is a `catalog-invalid` error. So "rated from a source" is now a machine-checkable claim rather than a promise in prose, and a reader can tell at a glance which half of a row rests on a published number. A model the account exposes and the catalog does not rate never enters automatic selection — `promptobus models` shows it as an `unrated` runtime row and nothing picks it.

### Canonical priority

`priority` is the resolver's last tie-break but one, and the catalog assigns it by a convention rather than by a schema rule:

- tuples are grouped in driver registry order (`REGISTRY` in `lib/drivers.ts`): `claude` → `cursor` → `codex` → `opencode`. The groups do not interleave;
- inside a group the tuples run from the highest quality down;
- initial numbers go in steps of ten; a rung added later takes an unused gap between two tens, preserving existing priorities and their relative order.

`validate` enforces this as a warning: a catalog that breaks the convention still routes, because priority only ever breaks a tie, but a drifting file should say so out loud. The two warnings are `priority-duplicate` (two tuples share a priority, so the tie-break falls through to the tuple id) and `priority-not-canonical` (a harness block starts inside the block above it, or quality rises as priority rises inside one block).

### Re-rating a row

A rating is a band: an integer from 1 through 10, produced from one published figure and the dated anchor pair of its benchmark, version and agent harness. It reads no field, so adding or removing a model moves no other model's band. Four steps, and the fourth is what makes the third checkable:

1. **Find the figure, with its version and its harness.** A number without both is not a figure ([ADR-005](../adr/adr-005-ten-point-scale-absolute-bands-calibrate.md)): the same Grok 4.6 was reported at 88.4 on Terminal-Bench 2.1 and 26 on 3.0, and Claude Fable 5 scores 83.8 under Claude Code and 80.4 under Terminus 2 on one version. Where several figures exist, take the harness this catalog runs the model on; where none does, take the highest published one and say in `evidence.text` that this fallback was used. The source order is ADR-005's and is unchanged: SWE-bench Verified, then Terminal-Bench, then Aider polyglot, then the vendor model card. When the page names no effort, a ladder with `max` uses that base rung by catalog convention, not as a claim about the harness default. A ladder without `max` uses the model-specific harness default only after that default has been measured and matched to a catalog rung. Until then the figure cannot be cited for an effort rung; keep the rating a hypothesis.
2. **Pick the anchor pair** for exactly that source, version and harness from the table in ADR-005 § Absolute bands. If that source, version or harness has no pair, do not compute a band from it or reuse another version's pair: keep the rating as a hypothesis against measured neighbours, name the reasoning in `evidence.hypothesis` and `evidence.text`, and add the anchor through a dated ADR/catalog-wide decision first. Adding one re-bands the whole catalog.
   **Even when the pair exists:** under the successor rule, a successor is the next vendor version in the same model family and its predecessor is the previous version. If the successor's figure differs in benchmark, version or agent harness from the source triple on which the predecessor's band rests, the computed band cannot demote the successor below the predecessor when the vendor's published head-to-heads put the successor ahead on every comparison. The predecessor's band means the corresponding effort rung. Record the figure and its computed band in `evidence.text`, not in `evidence.sources`: a rating named in `evidence.hypothesis` cannot also carry a citation, and `validate` rejects that row. Keep the successor rating as a hypothesis at the corresponding predecessor-rung band until a figure for the successor is published from the source triple on which the predecessor's band rests; then apply steps 1–2 normally.
3. **Compute the band**: `clamp(1 + roundHalfUp((figure − floor) / (ceiling − floor) × 9), 1, 10)`, rounding half up. SWE-bench Verified under 60 → 1 and 96 → 10: 96.0 → 10, 95.0 → 10, 93.4 → 9, 85.2 → 7, 80.6 → 6, 78.7 → 6.
4. **Cite it in the row.** `evidence.sources` gets the figure with its `basis`, `version`, `agentHarness`, `provenance`, `url` and `date`; a promotional figure also carries `validUntil`, `listFigure` and `listBand`. When the vendor publishes an end date, `validUntil` is that date. When no end date is published, it is the last date the promotion was observed in force; `promotion-expired` then reminds maintainers to re-verify or re-band. Without either date, the promotional figure is not cited. `evidence.text` names the anchor pair the band came from, in the row's own words — `quotaCost uses blended list price $2.50→1 / $30→10: $15→5`. `validate` refuses a rating with neither a citation, an interpolation from a base row with evidence, nor a stated hypothesis, so step 4 is not paperwork: skip it and the catalog stops loading.

The no-`max` bases with interpolated rungs in the current catalog have these outcomes:

| Base row | Outcome for a figure without a stated effort |
|---|---|
| `codex-gpt55-medium` | `codex-cli 0.156.1` reports `gpt-5.5.default_reasoning_level: medium` from `CODEX_HOME=<fresh empty directory> codex debug models` (also `--bundled`), with `medium` in its listed ladder. Terminal-Bench 2.1 lists GPT-5.5 under Codex CLI at 83.1 % ±1.1 without an effort. Its `quality` now cites that figure at `medium`, band 8. |
| `codex-mini-medium` | Neither command lists the exact `gpt-5.4-mini` model, so its default is unmeasured. The bundled `gpt-5.4` row is a different model. No no-effort figure can be cited on this ladder yet; `quality` is a hypothesis. |
| `claude-sonnet-xhigh` | The SWE-bench Verified table lists Sonnet 5 at 85.2 % without an effort or agent harness. The resolved Claude Code 2.1.280 binary's baked Sonnet 5 row says `default_effort: "high"`, not `xhigh`; no model turn was made. The figure cannot cite this base row's `quality`, which remains a hypothesis at band 7. |
| `cursor-gemini-38-high`, `cursor-grok-47-high`, `cursor-grok-high`, `cursor-gemini-37-high` | These Cursor rows have `effort: null`: the model id itself names the variant. Each base `quality` is a hypothesis. A figure must name that exact Cursor model variant; no separate default-effort rung can be inferred. |

`cursor-composer-2.5` and `cursor-gemini-pro` are single rows without interpolated rungs, so the ladder rule does not apply to them.

**No published figure is still a rating, not a gap.** Name it in `evidence.hypothesis`, place it against the neighbours that DO have figures, and write the placement reasoning in `evidence.text`. What is never done is a mechanical translation: a band on the old 1–5 scale does not become a band on this one by `× 2 − 1`, because the two scales were cut from different things.

**Effort rungs are arithmetic from the base row**, and only two of the three ratings move: `quality = clamp(base + steps, 1, 10)` and `quotaCost = clamp(base + steps, 1, 10)`, while `speed` is the base row's unchanged. Throughput belongs to the model and its serving stack, not to how hard it is thinking; the extra output tokens of a deeper effort are the `quotaCost` step. One band per step and not two: a two-band step spans eight bands over a five-rung ladder, so both ends run into the clamp and a top-tier model's low rung ends up in the same band as the cheapest model in the catalog. Rungs that clamp to the same three ratings all stay — the effort is still a launchable choice — and `models validate` says so with `ladder-indistinguishable`.

**A local run can argue with a band.** `promptobus models calibrate` reads local telemetry and proposes `speed` and `quotaCost` ratings for the user overlay, with the supporting medians and the catalog band beside each. Speed evidence is pooled by `(harness, model)` across the effort ladder, so one speed proposal applies to every rung; it comes from usable output throughput, never completion duration. A model with no usable throughput gets no speed proposal. Calibration never proposes `quality` and writes nothing by default. Only `--write` with confirmation applies the proposed ratings — see [reference/03-cli.md](../reference/03-cli.md) § Commands.

### Staleness

A rating older than 90 days produces a `stale-rating` warning and is never excluded. Catalog updates are event-driven — a changed model line-up, changed prices, a substantial observation — so the number is a mechanism default rather than a schedule: it is longer than a release cycle and shorter than the time in which a harness's model list turns over. It lives in one place, `STALE_RATING_DAYS` in `lib/model-routing/catalog.js`.

## The overlay to copy

Save it as `~/.promptobus/model-routing.json` (yours everywhere) or `<promptobusHome>/model-routing.json` (this repository set only — the writable layer, so `models strategy --set` edits that file in place around whatever you put in it). Every field below is optional; keep the ones you want.

```json
{
  "schemaVersion": 2,
  "note": "personal routing preferences",
  "deny": {
    "models": ["gpt-5.4-mini"],
    "flags": ["no-zdr"],
    "byRole": { "reviewer": { "harnesses": ["cursor"] } }
  },
  "weights": { "balanced": { "quality": 50, "speed": 20, "quotaCost": 15, "remaining": 15 } },
  "qualityFloor": { "worker": 5, "reviewer": 9, "approver": 7 },
  "balance": { "band": 5, "spendUnit": 5 },
  "nearLimit": { "usedPercent": 80, "underspend": -15, "excludeAtUsedPercent": 90 },
  "caps": { "liveParticipants": { "codex": 2 } },
  "defaults": { "strategy": "balance" },
  "account": {
    "cursor": { "plan": "example-ultra", "capacity": { "monthly": 4 } },
    "codex": { "capacity": { "weekly": 1 } },
    "opencode": { "allowance": { "monthlyTokens": 50000000 }, "denySuffixes": ["-preview"] }
  },
  "ratings": { "cursor-composer-2.5": { "speed": 9 } },
  "payg": { "allow": true }
}
```

Line by line:

- `deny.models` takes one model out of automatic selection everywhere it appears. A denied candidate is still reported, with `denied-by-policy` and the rule and every layer that wrote it, so the pick stays explainable;
- `deny.flags` takes out every model the snapshot marks that way, and `deny.byRole.<name>` applies its block when that catalog role or declared step is being routed;
- `weights.balanced` re-weights one strategy. All four numbers are required and they must sum to 100 — `validate` refuses the file otherwise;
- `qualityFloor` raises or lowers the bar per catalog role — the defaults are worker 5, reviewer 9 and approver 7 on the 1–10 scale. An explicit floor on a declared step takes precedence; otherwise that step uses its kind's merged catalog-role floor. All are soft choice rules: a candidate below one keeps its place and its score, only the pick moves past it, and if nothing reaches it the best remaining candidate is chosen with a warning rather than the run refusing;
- `balance` moves the two numbers of the `balance` strategy, both in percentage points of a window: `band` is how close two accounts have to be on pace before the better-rated model wins, and `spendUnit` is how much of a window a heavy tuple gives up before harnesses are compared;
- `nearLimit` moves when `models` says an account is running short — `usedPercent` (80) is a level, how much of the binding window is gone; `underspend` (−15 points) is a rate, how far ahead of its own pace the account is spending. Either one raises the line. `excludeAtUsedPercent` (90) is the level at which a tuple stops being a candidate at all: its binding window at or past it is the `window-nearly-spent` exclusion, so a `--strategy quality` run no longer lands on an account with 4 % left because the quality weight outran `remaining`. Naming the tuple with `--harness` or `--model` still spends it, with a `window-nearly-spent-named` warning;
- `caps.liveParticipants.<harness>` is how many participants of one task may be live on a harness at once, and under `balance` a harness that has reached its ceiling leaves the pace comparison — the next worker goes to another subscription. Each harness can have a different cap. It bounds one run and not the account: the count is that task's own participant list, so two tasks going side by side each count their own. Counted in participants — the similarly named `penalties.liveParticipantCap` is a ceiling on the live-participant *penalty*, in score points, and the two do different jobs. It is a ceiling and not a steeper penalty: `penalties.liveParticipantPerHarness` only orders candidates inside a harness, so an account whose window is ahead of the others would otherwise attract the third and the fourth worker too. `0` means never this harness; a harness you do not name is unbounded, which is how every run behaved before the key existed. When the ceiling moves the pick, the decision and the `spawn` line carry a `live-participant-cap` warning naming it. The key exists because of a measurement rather than a worry: on 2026-09-06 on the consumer, three workers in a row went to one Codex account, the five-hour window was spent in forty minutes, and all three stalled mid-turn;
- `defaults.strategy` is what `spawn` and `review` route with when `--strategy` is absent. It is the one key a command writes: `promptobus models strategy --set <name>` puts it in the writable layer, `--clear` takes it away, and a flag on the command line always wins over it;
- `account.<harness>.plan` supplies a plan name when the adapter cannot report one. `models` shows that effective name or the adapter's tier, with its source. A name alone changes no score. The adapter tiers `default_claude_ai`, `pro`, `included:2000` and an absent OpenCode tier are reference names; none establishes a numeric capacity;
- `account.<harness>.capacity.<kind>` is a positive relative weight no greater than 1,000,000,000 for a `session`, `weekly` or `monthly` window. The upper bound keeps derived score and pace numbers finite. For example, `weekly: 4` means four times the allowance of `weekly: 1` at the same used percentage. Remaining allowance and the `balance` pace and spend penalty use that multiplier. A missing kind uses 1 and preserves the prior estimate. No tier-based numeric default is shipped because the plan names do not prove comparable limits. `models` shows the effective value and source for all three kinds. This weight is not an absolute quota;
- `account.opencode.allowance.monthlyTokens` is an absolute monthly allowance in tokens. There is no default and no shipped number: until you set one, OpenCode windows are printed as `local-estimate` with `percentage unset`. The 5-hour window is 20 percent of that monthly number and the weekly window is 50 percent. Once set, that percentage scales `remaining` under the weighted strategies, excludes the tuple when the window is spent, takes no part in pace, and does not raise `near-limit`, because a `no-pace` window is not a pace representative. The windows are `no-pace`: under `balance` the tuple can be excluded by a spent window but does not win on pace. `50000000` in the example above is a shape, not a recommendation. `account.opencode.denySuffixes` adds model-id suffixes that receive `off-allowance` beside the built-in `-free` and `-contributor`. The same keys on another harness are refused;
- `ratings` corrects one rating of one tuple, by tuple id, and leaves that tuple's other ratings alone. Every value is an integer from 1 through 10, and an overlay that carries a `ratings` block must declare `schemaVersion: 2`: a block written on the old 1–5 scale is refused by the load and by `models validate` with the route *rewrite `ratings` on the 1–10 scale and set `schemaVersion: 2`*, because a 3 was a middle of five and is a low third of ten and nothing may translate it silently. The two quality-floor keys are on the same scale and are refused the same way: `reviewerQualityFloor: 5` was the top band of five and is half way up ten, so a v1 file holding one would quietly lower your reviewer floor from 9 to 5. An overlay carrying none of the three — a deny list, a strategy default, an account answer, weights — is still read on `schemaVersion: 1`, unchanged. `models calibrate --write` is the one command that writes this block, and only after you agree to the exact lines it printed;
- `payg.allow` admits pay-as-you-go tuples without `--allow-payg` on every call. The shipped catalog has no pay-as-you-go row today — every account the drivers log into is a subscription, and no price was filled in from a source that could be named — so this only matters once one appears or an overlay's own policy needs it.

## Checking a file

The cap's resolver projection keeps its `balance` fallback and scoring rules.
Before a real lift, [live-cap admission](../reference/03-cli.md#live-cap-admission)
reserves a seat under the task lock for every strategy, including an explicit
model choice. It counts pending launches and unknown observations. A full cap
refuses before harness launch and names the supplying overlay path. `models`
and dry runs remain informative without reserving a seat.

`promptobus models validate` reads the shipped catalog and every overlay the host names, and reports:

| Kind | What it covers |
|---|---|
| error `catalog-invalid` | the catalog's shape, duplicate tuple ids, a harness no driver of this CLI drives, an effort outside that driver's `EFFORT_LEVELS`, and a rating with nothing behind it — no source, no interpolation, no stated hypothesis — including an `interpolatedFrom` that names no tuple or names one that is itself interpolated |
| error `overlay-invalid` | an overlay's shape, a strategy whose four weights do not sum to 100, a reference to a tuple, model, harness, effort, flag or role that does not exist, a name both allowed and denied in one layer, allow lists that intersect to nothing (`allow-intersection-empty`) and an allow list every name of which is denied (`deny-covers-allow`) |
| warning | `stale-rating`, `priority-duplicate`, `priority-not-canonical`, `promotion-expired`, `allow-shadowed-by-deny`, `quality-floor-alias` — every one of them advisory; `promotion-expired` is validate-only, and none of them stops a run |

Every finding carries `code`, the `layer` id it belongs to, `at` — the field it is about — `message`, and `rule` where the check has a name of its own. `layer` names whoever wrote the key in question: the overlay that wrote that weight set, or the one that wrote the deny half of a pair, and `defaults` where no overlay ever touched it. A finding about allow and deny together names the deny side, because deny is applied last, and its message names the allow side too. `allow-shadowed-by-deny` is a name allowed in one layer and denied in another — lawful since ADR-005, and a warning rather than the error it was, because deny simply wins.

Warnings carry required `code` and `message`; the decision schema also permits optional `harness` and `usedPercent` on a `near-limit` warning, so a caller can name the affected harness and its binding window's usage without parsing prose. Merged-catalog warnings copied into a decision keep their `code` and `message`; the resolver adds the near-limit fields from the availability snapshot. `priority-duplicate` and `priority-not-canonical` are `validate`'s own: they check a convention rather than a routing outcome, and they never reach a decision. `promotion-expired` is also validate-only: it names a quota-cost promotion whose last observed date passed, and never reaches a decision.

`priority-duplicate`, `priority-not-canonical` and `ladder-indistinguishable` carry a `layer` as well, because they are raised from tuple values and after the merge those values may come from anywhere in your stack. It is the highest-precedence layer among the values that raised the warning, and `catalog` when your overlays touched none of them — so the question you actually have, *did my own file do this?*, is answered by comparing that field with your layer's id. It is always there: an overlay that collapses two rungs of a ladder gets `ladder-indistinguishable` with your layer's id on it, and the same code from the shipped catalog says `catalog`. `models validate` prints it on the line, as `<code> · <layer>: <message>`, so you do not have to call the library to ask.

Validate a policy layer as part of the host's configured stack. For structured findings and cache-only routing readiness, import `routingDiagnosis` from `promptobus/integration` and call `await routingDiagnosis(host)`. For the CLI validation report and its command result, import `runPromptobus` from `promptobus/cli` and call `await runPromptobus(['models', 'validate'], { host })`, or run `promptobus models validate` directly. These routes read the catalog and host-declared overlay files; the package does not export a pure validator for an arbitrary in-memory layer.

Production reads no JSON Schema — the internal validator spells out the grammar, and a parity check against the schemas keeps the two descriptions in sync.

## Adapters, telemetry and calibrate: what each file does and what was measured

### Claude Code adapter: what the probe reads

Source: `lib/model-routing/adapter-claude.ts`.

Claude Code availability adapter: what the account can do with the `claude`
binary on this machine, right now. The verdict shape and the rules it answers
under are the contract ([model-routing.ts](../../src/model-routing.ts)); this
file is only the harness half of it.

The probe takes two reads and no model turn. Binary and version come from the host
(`resolveToolBin`) — ADR-005 says an adapter reports `binary_missing` from its
verdict rather than searching `PATH` itself — and auth comes from `claude auth
status --json`, the one non-interactive check the binary offers today.
Measured 2026-09-05 on `claude` 2.1.251: three runs, 0.86 / 1.17 / 1.36 s wall,
exit 0, a JSON object whose `loggedIn` boolean is the one field the adapter reads.

**The auth check is spawned asynchronously.**
The preflight runs the adapters together and holds ONE budget beside them, as a
timer racing their promises. A `spawnSync` here would block the event loop for
its whole run, so that timer could not fire while this adapter worked and each
blocking adapter would get the full budget again after its neighbours — the
ceiling of the run would become their sum, which is the opposite of what
`timeoutMs` promises. So: `spawn`, a deadline taken as the first line of the
probe, and a kill of our own when it passes. The suite watches this with a
check that a timer scheduled beside the probe still fires while it runs.

**Nothing here runs `claude` with a bare word.** An unrecognised word after the
binary name is not an unknown subcommand — it is taken as a PROMPT, and a probe
that guessed at one would start a paid turn on the person's plan. So the argv is
a subcommand `claude --help` lists with flags `claude auth status --help` lists,
and a probe that wants a new fact reads those helps first.

**The inventory is not a binary listing.** The binary publishes no model list at
all: no `models` subcommand and no `--list-models` (measured 2026-09-05 by the
catalog track on the same build). Its help text publishes `--model` aliases;
the driver supplies the full model IDs it accepts, those aliases and its default
model. The static inventory is independent of the binary's version label;
actual CLI/API unavailable-model errors remain authoritative.
These facts arrive as an argument because the driver owns them beside its
lift default; the adapter cannot import the private driver through the registry
([promptobus-adapter.test.mjs](../../test/promptobus-adapter.test.mjs)).

The host's version field has the same telemetry boundary:

<!-- quote:../reference/02-host.md -->
```markdown
The version label is telemetry; it does not filter Claude's static inventory or admit requested effort.
```
<!-- /quote -->

**Where the tier and the windows come from, measured 2026-09-06 on 2.1.251.**
[ADR-005](../adr/adr-005-ten-point-scale-absolute-bands-calibrate.md): the
source Claude Code's own `/usage` command reads is reachable with the
credentials the CLI already holds, and costs no turn. Measured 2026-09-06.

  • **the tier is offline.** The credential record — a keychain generic
    password on macOS, `~/.claude/.credentials.json` elsewhere — carries
    `rateLimitTier` beside the token, so `{ name, source: 'credentials' }` needs
    no request at all. `/api/oauth/profile` is asked for it ONLY when the record
    names none, and then the source is `probe`;
  • **the windows are one GET.** `/api/oauth/usage` answers `limits[]`, whose
    rows are `session`, `weekly_all` and `weekly_scoped` — the last one a
    per-model weekly row that names its model by DISPLAY name. The lengths are
    the kinds' own (five hours, seven days) and `percent` is the used share.

So `available` is reachable now, and the word keeps its meaning: auth, model AND
limit confirmed. A logged-in account whose limit could not be read is still
`unknown` / `quota_unknown`, which the resolver penalises by ten points instead
of dropping the harness.

**The token is read, used once as a header, and never written or refreshed.**
`refreshToken` is not even parsed out of the record — `credentialRecord` below
picks three fields and no more — and a token past its `expiresAt` answers
`quota_unknown` with the tier still
reported — never a refresh, because refreshing rotates the person's credentials
under Claude Code's feet. Nothing token-shaped reaches a verdict, a message or
the cache.

**The keychain read and the HTTP call arrive as parameters**, the way the Codex
adapter takes its launch context: `claudeAvailability` defaults them to the live
implementations, and the suite hands in its own — so no test touches the network
or the person's keychain, and the seam is the same one the binaries already use.

What of the auth answer reaches the verdict is ONE boolean. The same JSON also
carries an email address, an organisation id and its name, and none of them may
travel: `message` is the only free-text field that reaches disk, and the cache
promises to hold no email and no open account id.

### Cursor adapter: what the probe reads

Source: `lib/model-routing/adapter-cursor.ts`.

Cursor availability adapter: what the locally logged-in Cursor account can do
right now. The driver ([driver-cursor.ts](../../lib/driver-cursor.ts)) declares it as
`availability`, the preflight ([preflight.ts](../../lib/model-routing/preflight.ts)) runs it, and the
verdict it answers is one harness entry of the availability snapshot.

Two binary calls and nothing else: `status` for auth, `models` for the
inventory. Neither starts a session, neither writes, and neither touches the
availability cache — the cache is read and written around this module.
Everything about a RUNNING Cursor participant — the tmux pane, `persist`, the
transcript — lives one floor below in [cursor-persist.ts](../../lib/cursor-persist.ts)
and is none of this file's business: an adapter answers about the ACCOUNT,
before any session exists.

**The quota source is not the binary — it is the dashboard's own call.** The
binary names no limit. A spike on 2026-09-06, recorded in
[ADR-005](../adr/adr-005-ten-point-scale-absolute-bands-calibrate.md), showed
`POST <backendUrl>/aiserver.v1.DashboardService/GetCurrentPeriodUsage`
answers the account's billing cycle with the CLI's own token, and costs no turn.
So a successful probe is `available` now — auth, model AND limit confirmed — and
every path where the limit could not be read is still `unknown` /
`quota_unknown`, which the resolver penalises rather than blocks.

**One cycle, two pools, and that is the shape the harness has.** The answer
carries ONE window — `billingCycleStart` to `billingCycleEnd` — and two
percentages inside it: `autoPercentUsed` for Cursor's own models, which the
answer lists in `autoBucketModels`, and `apiPercentUsed` for named third-party
models. ADR-005 writes that as two windows of the same length with a pool
scope each: the `auto` pool names the ids it covers, and the `api` pool names
none because it is the complement and a list of everything else is not a fact
any harness stated.

**`autoBucketModels` is not the only place Cursor says which pool a model is
billed to, and it is not the current one.** Measured on the owner's account on
2026-09-06: one turn on `cursor-grok-4.6-medium` moved `autoPercentUsed` and
not `apiPercentUsed`, while the bucket list named `grok-4.5` and no `grok-4.6`
before or after. `POST <backendUrl>/aiserver.v1.DashboardService/GetAggregatedUsageEvents`
states the same thing per model — `tier: 2` is the Auto bucket, `tier: 1` the
api pool — for every model with an event this cycle, so the `auto` scope is the
UNION of the two, and a model with neither a row nor a bucket entry stays in
`api`. That third call is optional in the way the policy call is: without it
the bucket list is the whole answer, which is what this adapter did before —
though a live hang on it drains the shared budget and costs the policy call's
note as well.

**The token is read and never written.** `cursor-access-token` in the keychain
FIRST — that is the credential the spike measured this call answering — and
`CURSOR_API_KEY` in the environment only as a fallback, because nothing
measured says DashboardService accepts an API key at all. Which of the two was
used travels with the token, and it decides what a refusal means.
`cursor-refresh-token` is never asked for. `~/.cursor/cli-config.json` is read for ONE field, the backend URL — the
same file carries the account's address and ids, and nothing here parses them.
The token reaches one `Authorization` header and no verdict, message or cache
file.

**The keychain read and the POSTs arrive as parameters**, the way the Codex
adapter takes its launch context: `cursorAvailability` defaults them to the live
implementations, and the suite hands in its own, so no test touches the network
or the person's keychain.

Both commands print ANSI colour even when stdout is not a terminal (measured
2026-09-05 on `cursor-agent` 2026.09.02-c22c1a3), so everything is stripped
before it is looked at.

**Nothing read here reaches `message`.** `status` prints the account address
on success; the adapter counts and classifies, and writes its own diagnosis.
The verdict `message` is the only free-text field that reaches the cache file.

### Codex adapter: what the probe reads

Source: `lib/model-routing/adapter-codex.ts`.

Codex availability adapter: what the account can do with `codex` right now,
answered from a fresh `codex app-server --stdio` that is closed again without a
thread and without a turn.

**Why a second gate at all.** The start path in [codex-session.ts](../../lib/codex-session.ts)
already refuses a lift on a spent limit, but it refuses INSIDE the lift, after
the holder process, the socket and the thread are being set up. The resolver
needs the same fact BEFORE it picks a harness, and it must be able to ask about
three harnesses at once for less than the price of one lift. So the two gates
stay two, and what they share is the reading of the protocol
(`rateLimitReached`, `listedModels`), not a copy of it.

**Where the limit comes from, measured on codex-cli 0.146.0.** The
`account/rateLimits/updated` notification the start path waits for does NOT
arrive after `initialize` alone — waits of 10 s and 30 s on a live account saw
only `remoteControl/status/changed`. It is a request that answers:
`account/rateLimits/read` is in the binary's own method list and replies at once
with the same snapshot. So the request is the source, and the bounded wait for
the notification stays as the path for a binary that does not have the method —
the shape the brief for this task described, kept where it still applies.

When the fallback notification does arrive, the holder's debug journal records `debug event account/rateLimits/updated payload=<full JSON>`, while the session record keeps the latest payload as `rateLimits`. A live 0.164.0 worker notification carried nested `rateLimits.primary.windowDurationMins: 10080` ([captured payload](../../test/fixtures/codex-app-server/0.164.0/README.md)); the missing-method fallback itself remains unmeasured because this binary supports `account/rateLimits/read`.

**Two neighbouring methods this file must never call.** `getAuthStatus` answers
`{ authMethod, authToken, requiresOpenaiAuth }` — it would be a crisper auth
signal and it hands back a TOKEN, and this module's `message` is the one free
text that reaches disk. `account/read` answers the account E-MAIL beside the
plan. The verdict is built from limits and model names, and neither of those
two is asked.

**That is why the tier is read where it is.**
`account/read` would name `planType`, but the same
field is already inside the answer to `account/rateLimits/read`, which this
probe makes anyway (measured on codex-cli 0.146.0, and the spike document has
the shape). So the tier is taken from the call already being made, and the call
that would hand over an address is still not made at all: one fewer request,
one fewer thing that could put an identity in front of a module whose whole job
is to keep one off the disk. A snapshot that names no `planType` reports no
tier, which is what "the harness names no plan" means.

**Stderr is not a channel here.** app-server writes
`ERROR codex_models_manager::cache: failed to load models cache: missing field
'base_instructions'` on a perfectly good run, so a probe that read stderr as a
verdict would call a working account broken. The child gets no stderr pipe at
all: what is not connected cannot be misread.

### OpenCode adapter: what the probe reads

`opencodeAvailability` (`lib/model-routing/adapter-opencode.js`) reads the binary, the model list, and local usage. It does not start a session, and it does not read a server quota. Auth stays with the lift: a version line still means the binary answered.

**The windows are a local estimate against an allowance you declare.** `opencode stats` has no 5-hour flag. The probe asks `--days 0` for today and `--days 7` for the week, both with `--models --json`. The text table truncates ids (measured on opencode 2.0.20, 2026-10-29), so JSON is the parse. Token totals are input, output, reasoning, and both cache fields, which matches the tokens column of the text table. A named row with a missing or non-numeric part fails the parse. Each model gets a `session` window of 18000 seconds and a `weekly` window of 604800 seconds. Used percent is the period's tokens over 20 percent of `account.opencode.allowance.monthlyTokens` for the short window, and over 50 percent for the week. There is no default allowance. Until you set one, the rows print `percentage unset`. These windows are `no-pace` (`resetAt` stays null; a rolling window is not given an invented reset). Under `balance` the tuple can be excluded by a spent window but does not win on pace. The used percentage scales `remaining` under the weighted strategies, excludes the tuple when the window is spent, takes no part in pace, and does not raise `near-limit`, because a `no-pace` window is not a pace representative. A stats call that is not read, or an `opencode models` call that times out, errors, exits non-zero, or parses to an empty list, is `unknown` / `probe_failed`, and the preflight keeps the previous percentage.

**Free and contributor ids are never chosen automatically.** A model id ending in `-free` or `-contributor` carries `off-allowance`. The resolver denies that flag even when the overlay does not name it. `account.opencode.denySuffixes` adds further suffixes. The shipped catalog row is `opencode-go/minimax-m3` at the harness default effort, and its ratings are a hypothesis.

### Participant telemetry: the collecting half

Source: `lib/model-routing/telemetry.ts`.

<!-- quote:../../README.md -->
`promptobus done` writes one local telemetry record per recorded harness generation of a participant with a model, plus teamleads and the root orchestrator with a recorded session identity or model.
<!-- /quote -->

The file stores one JSON Lines record per harness generation under those conditions.
A re-bound participant contributes its closed generations and its current
generation; an explicit unrouted `--model` lift also contributes a record.

**What it is for.** The catalog's ratings come from published benchmarks, and
two frontier models a point apart on one leaderboard share a band; nothing in
the tool learns from what actually happens on this machine. This file is the
collecting half — a record that ties together what the bus already knows about
one participant when its run is over: the tuple it was routed to, the strategy
that chose it, how long it lived, any harness-reported output throughput, how
many review rounds it took, and how much of the account's own limit windows
moved while it worked. The READING half — a finer scale, absolute bands,
`models calibrate` — is not here: nothing in this file scores, compares or
proposes anything.

**This file is the second disk boundary of routing, and it obeys the first
one's rules** ([cache.ts](../../lib/model-routing/cache.ts)). It writes into the same account-scoped
directory, mode `0600`, and it PROJECTS field by field onto a closed shape
(`schemas/model-routing/telemetry.schema.json`) rather than spreading anything
it was handed. That matters more here than in the cache: the source is not an
adapter's verdict but a participant record and a task journal, and those hold
a repository path, a worktree, a session ref, a branch name and every message
body of the run. None of them is a field below, and a record carrying one
stops validating.

An end-of-run window delta needs a fresh window reading. A failed or timed-out
probe can leave old windows visible for routing, but telemetry does not treat
those retained percentages as a new end measurement.

The Codex rollout is not a throughput-sidecar producer. At close, telemetry reads usage only from the exact recorded session log: Codex cumulative `event_msg.token_count.info.total_token_usage`, or Claude's distinct `assistant.message.usage` records. A Codex teamlead's root address uses its child orchestrator's registry entry after reciprocal journal and exact session ownership checks. Same-harness relifts preserve distinct session identities in private telemetry history, including both linked teamlead records; a reviewer rebind freezes that history on its own generation. Missing identities, logs or boundaries leave counts null with a sanitized reason. See [Participant telemetry](../reference/03-cli.md#participant-telemetry) for the token fields and `stats` report.

The normalized Codex usage records are fixtures of [0.146.0](../../test/fixtures/codex-app-server/0.146.0/TokenUsage-0.146.0-2026-09-12.json) and [0.156.1](../../test/fixtures/codex-app-server/0.156.1/TokenUsage-0.156.1-2026-09-25.json). On codex-cli 0.156.1, `token_usage_record` also carries output tokens and `task_complete` carries `duration_ms` and `time_to_first_token_ms`. A fresh one-response turn on 2026-09-25 had 10 output tokens, 4717 ms duration and 4329 ms to first token. A second fresh turn had 39 output tokens, 12142 ms duration and 3850 ms to first token; the 8292 ms difference included a measured 2881 ms wait for a `sleep 3` command and a later model response. Neither the full duration nor the difference is model-active generation time, so usage logs remain excluded as throughput evidence. Claude's usage records have the same gap; Cursor supplies output tokens without a generation duration. A rate computed from turn wall time is not a model-active throughput observation. No stable bus-facing observation supplies model-active time or a direct rate.

At close, `telemetryRecords` projects the journal-only timing before cleanup: `idleSec` covers mailbox wait intervals and `deliveryLatencySec` covers canonical message timestamp to mailbox-taken delivery. The typed `promptobus/telemetry` entry exposes `telemetryStats(host).summary`, which groups persisted rows by opaque task key and role, reports wall-clock time and bus traffic as `busMessages`, and names the role with the largest wall-clock total as `bottleneckRole`. Run-wide quota deltas stay in `quotaEvidence` with harness/window coverage; `quotaCostPercent` remains null for every role, with `ambiguous`/`unavailable` state when overlap or incomplete evidence prevents attribution, and `ambiguous` is derived only from validated measured quota coverage; a same-harness record without a matching window counts as unavailable, malformed windows contribute no quota evidence, and an absent or invalid scope is never treated as account-wide. Per-role numeric fields require complete record coverage, and an incomplete wall-clock field leaves `bottleneckRole` null.

Each new record names the step beside its catalog role. A saved routed role survives a later change to the step's kind. `models calibrate` shows run and accepted-piece counts by step and catalog role within each tuple key, separating equal step names from different installations; older records without `step` use their role. Proposals continue to rate the tuple rather than adding step-specific catalog rows.

These fields are descriptive run evidence, not model-active time or money. Missing timing or quota evidence is `null`/`unavailable`, and the summary does not invent a model-turn count or attached-session spend; rows survive task-journal pruning.

Task and participant keys are opaque digests, not session identities. The task key exists so
records of one run can be told from records of another, and the slug a
person typed does not travel. It is a truncated SHA-256 with no salt — stable
across installs of one account, which is what makes the grouping work, and
therefore NOT a claim that the id cannot be guessed back: a task id is short
and low-entropy, and anyone holding both the file and the workspace could
match one against the other. The claim is the narrow one — the id is not IN
the file — and the file is the account's, mode 0600, exactly as the cache is.

**Written at `done`, and not at `dismiss`.** A dismissal can precede another
assignment to the same address, so it does not append telemetry. At `done`, each
closed harness generation with a model contributes a row, followed by the current
generation. The current row's `dismissedBeforeDone` records whether that
participant was dismissed when the task closed.

**No lock, unlike the cache.** The cache write is a read-merge-write and loses
a neighbour's entries without one; this is an append of whole lines, which is
what JSON Lines is for. Two `done` calls at once interleave records and lose
nothing.

### Calibrate: reading the telemetry back

Source: `lib/model-routing/calibrate.ts`.

Reading the telemetry back: local runs against the shipped catalog, as a
PROPOSAL for the user overlay and never as a write of its own.

The calibration calculation is pure: records in, a proposal out. `lib/models.js`
reads the file and prints the proposal; only `--write` with confirmation merges
the proposed `ratings` into the user overlay. `stats` and the text `models`
count line also read the file, but neither proposes nor applies ratings.

Three rules shape it, all of them ADR-005's.

**The key is `(harness, model, effort)`, never `tuple`.** A lift with an
explicit `--model` carries no routing decision, so its record has
`tuple: null` — 18 of the 21 records the owner's own file held. Grouping by
tuple would silently drop the majority of a person's evidence and then report
a confident median over the rest. The catalog row is found FROM the key
afterwards, which is also where a Claude alias is resolved: `opus` and
`claude-opus-5-5` are one key, because the driver's dictionary says they are.

**The catalog is the anchor, not the local extremes.** ADR-005 decision 6
rejected mapping the local minimum and maximum onto 1 and 10 (option 6A): with
two eligible models they become opposite extremes however close their
measurements, which is the relative-field defect the catalog itself just shed.
Instead the most-observed model is the speed PIVOT and keeps its catalog band;
every other model moves from the catalog band by a step, and the same proposal
is applied to every effort rung. Quota cost keeps its per-rung pivot.

**"Catalog" here means the SHIPPED catalog, never the merged stack**, and the
difference is the whole reason `tuples` and `overlayTuples` are two arguments.
Comparing against the merged bands would make a person's own override the
base of the next comparison: run `--write`, run `calibrate` again on the same
records, and the rating walks another step — up to two bands a run, drifting
until it reaches whatever the measured ratio implies, with nothing new
measured in between. It would also make the printed "catalog N" and the
"only what moved" filter both read the override rather than the catalog,
which is not what the ADR, the reference or the glossary say the command
does. So the proposal is always a step away from the shipped band, running it
twice on one file proposes the same thing twice, and an existing override is
PRINTED beside the catalog band rather than standing in for it.

**A measurement that is not there omits its rating and says why.** Never a
zero, never a guess: a proposed band is a line a person is about to paste into
their own overlay, and one derived from a missing denominator would be
indistinguishable from one derived from five runs.

### The resolver: one decision, and the three rules that shape it

Source: `lib/model-routing/resolver.ts`, `resolve`.

The resolver: one decision from the merged catalog, the availability snapshot
and a strategy. A pure function — no clock of its own, no disk, no harness —
because determinism is the contract ADR-005 fixed: the same inputs give the
same tuple whatever order they arrive in, and every number that moved the
pick is published.

The shape it produces is `schemas/model-routing/decision.schema.json`, and the
shape it consumes is what the two modules next door already answer:
`loadCatalog` ([catalog.ts](../../lib/model-routing/catalog.ts)) for the tuples, the merged policy and
its layers, `preflight` ([preflight.ts](../../lib/model-routing/preflight.ts)) for the snapshot. It
wires nothing: `promptobus models` is the command line.

Three rules shape the file.

**Every policy number comes from the merged policy.** A weight, a penalty, a bonus,
the three catalog-role quality floors and the two numbers of the pace layer are read from
`policy.policy`, never from a literal. An explicit step floor is handed over by the host and takes precedence over its kind's merged floor. The two constants
below are formula constants of ADR-005, not policy: the 1–10 normalisation and
the neutral 50 % an unknown remaining limit counts as. The overlay schema has
no key for either, so an overlay cannot move them and neither can this file.

**The filter steps are in the ADR's order, and the first one that matches is
the exclusion reported.** The `flags` selector runs after the inventory step
(`flagExclusion` in `lib/model-routing/resolver.js`), because that is where
the snapshot row it reads arrives. Order is what makes an explanation stable: a tuple
the account cannot run AND that is rated for the other role must always give the same
answer for the same constraints. A named model and selected effort waive only the role
filter; later inventory, availability and billing checks still report their refusals.

**A harness the snapshot does not carry is filtered, not excluded.** The
snapshot covers the harnesses the workspace declared (`host.declaredTools()`,
the preflight's `harnesses`), and ADR-005 says the catalog is filtered by that
declaration. A tuple for a harness this workspace never declared was not
considered and does not belong in `candidates`; the exclusion enum has no code
for it either.

### `limit-hit-at-start`: when a lift fails on a limit spent since the preflight

Source: `lib/liftoff.ts`, `liftoffParticipant`.

`persist(session, state, sessionId)` — write the participant into the journal. Called
on ANY check outcome, including a dead spawn: a repeat lift at the same address is a
normal restart, and without a write it would hit "directory taken, and the participant
is not in the journal". The check outcome goes as the second argument:
`applyParticipant` replaces the record whole, and without the outcome a "no session"
refusal would clear the reviewer's `pending` mark. Third — the FULL session identifier
(review note): the address-ownership gate checks equality against it, while the short
id is parsed from free-text output and is only good as a prefix. `launchFailNote` and
`deadNote` are refusal routes, different per role; `awaitOptions` is a test seam.
`sayLimit(output)` — the late-start hook. A lift can fail because the account's
limit was spent between the availability preflight and this launch, and the only
evidence of that is the harness's own words in `output`. The hook is called on
the two branches that HAVE those words — a non-zero exit and a session that never
came up — and on no other: a lift that worked said nothing about a limit.

It RETURNS the line to append to the refusal, or `''` when it marked nothing. The
preflight reads this cache mark on the next routing decision. A mark with a readable
reset expires at its reset time; `promptobus models --clear-exhausted <harness>` clears a
reset-less mark. The refusal names the mark so the person knows which state the
next decision will read; the words are the driver's, because the file and the
command are its own.

It has to be called from HERE rather than by a caller catching a refusal, because
`fail` ends the process: past that line there is no caller left to classify
anything. The classification itself is not here — this file knows the lift, and
what counts as a limit refusal is the driver's own pattern.

**A refusal the hook classified leaves as a typed error, not through `fail`.**
`limit-hit-at-start` is a published routing code ([03-cli](../reference/03-cli.md)),
and a code nothing raises is a vocabulary a consumer cannot branch on.
So the two branches that HAVE the harness's words throw a `PromptobusError` with
that code — and they throw it on exactly the condition the hook reports: a
non-empty line, which the hook returns only after the cache mark was WRITTEN.

That is what the code means, both halves at once: the limit was hit AND the
harness is now marked exhausted. A limit refusal whose mark could not be written
— an unreadable routing path, a directory that refuses — returns `''` from the
hook and leaves through `fail` with no code, which is the honest reading: there
is no mark for a consumer to act on, and the person gets the same diagnosis
either way. The CLI catch prints a `PromptobusError` as one line and exits 1,
exactly as `fail` does; what the code adds is on the way past a consumer.

### `mergeWeights` — the four merge rules, and why provenance is a list

Source: `lib/model-routing/catalog.ts`, `mergeWeights`.

Four different rules live here, and they differ on purpose:

  * a weight SET is replaced whole. Half-replacing one would silently stop it
    summing to 100, and the resolver would divide a component back by a weight
    nobody chose;
  * a DENY list ACCUMULATES across layers, per selector kind. A ban written in
    any layer stands, and no layer above it lifts one: lifting a ban means
    changing the layer that wrote it
    ([ADR-005](../adr/adr-005-ten-point-scale-absolute-bands-calibrate.md)).
    Replacement per selector kind was rejected: a product policy could only make
    its bans hold by sitting above a person's file and erasing that person's
    own `deny.tuples` with it;
  * an ALLOW list INTERSECTS across layers, per selector kind. A tuple must be
    named by every allow list of that kind that any layer states, so one
    sentence covers both lists — a layer's rule survives every layer above it
    (ADR-005, option B1). The cost is real and is checked rather than
    discovered: two layers can intersect to nothing, and `validate` reports
    `allow-intersection-empty` when they do. An intersection that came out
    empty is `[]` and NOT an absent key, because the two mean opposite things
    to the resolver — absent is "no allow list of this kind", empty is "an
    allow list that admits nothing";
  * everything else merges field by field: a penalty, a bonus, one rating of
    one tuple. Naming a field is how an overlay changes it, and not naming it
    is how it leaves the layer below alone.

Provenance is a LIST OF RULES rather than one layer id per key, and it has to
be: under union and intersection a merged list is written by several layers at
once, and "denied by overlay \"workspace\"" is only half an answer when the
user layer denied it too. `sources.rules` records every allow and deny list
any layer wrote, in layer order, with the role it was scoped to — and every
diagnostic in the resolver and in `validate` is a filter over that list.

### Preflight: running the adapters together under one budget

Source: `lib/model-routing/preflight.ts`.

Availability preflight: ask every declared harness what the account can do
right now, all at once, under one budget, and hand back the availability
snapshot the resolver reads.

Four decisions shape this file.

**The binaries are resolved here, before the race, not inside each probe.**
`resolveToolBin` is synchronous by contract and a host may start a process in it,
so a probe that called it would hold the event loop and stop the very timer that
bounds the run. One resolve per declared binary, up front, under the same
deadline, and each adapter is handed its answer ([model-routing.ts](../../src/model-routing.ts)
`ProbeRequest.toolBin`).

**One budget for the whole run, not one per harness.** Adapters run in
parallel, so each is given the whole budget as its own ceiling and the run ends
when the budget does. A harness that has not answered by then is `unknown` /
`probe_timeout` and does not hold the command: a person waiting on `spawn` pays
once for the slowest harness, not once per harness.

**The cache is consulted before the adapters, not after.** A live entry means no
probe at all unless `--refresh` is set. A routed lift rechecks a held exhaustion
with a known reset time, so a plan upgrade can restore availability before that
time. A failed recheck keeps the exhaustion. A reset-less exhaustion is sticky
([cache.ts](../../lib/model-routing/cache.ts)).

**`--dry-run` without `--refresh` never probes.** It keeps a live timed
exhaustion from the cache even when a routed lift would recheck that exhaustion.
A dry run answers without starting harness binaries or waiting on probes.
A harness with no live entry then reports `unknown` /
`stale_cache` — reported, never silently taken as available.

Flags are the CLI's words; this module takes `refresh` and `dryRun` as options
and knows nothing about argv.

#### Killing a probe's child: why three lines and not one

The Claude Code, Cursor and Codex adapters end a timed-out launch the same way.
**The kill alone does not end the wait.** `close` fires when the last
stdio pipe closes, not when the child dies, so a grandchild holding the inherited
pipe keeps the probe pending long after the signal. Measured live on 2026-09-05
against a `#!/bin/sh` wrapper whose `sleep 5` held the pipe: a 300 ms deadline gave
the right verdict 5.2 s late — exactly the overshoot the deadline exists to prevent.

So each adapter does three things, and they are three different jobs. It ANSWERS at
the deadline, which is the timing the check is about. It `destroy`s the pipes and
`unref`s the child handle, so a process the harness left behind cannot hold the
event loop open after the run is over. And the signal is `SIGKILL`, not `SIGTERM`:
the budget is already spent by the time the timer fires, and a child that ignores a
polite signal would spend the rest of the run's ceiling on top of it. Either of the
first two would incidentally unstick the other's symptom, which is why deleting one
as redundant reads as safe and is not.

A signal the mechanism did not send is a different fact again: a crash or a person's
`kill`, never the budget. Reporting it as `probe_timeout` would hide a harness that
dies on every probe behind a code that reads as "the machine was busy", so the
adapters carry their own `timedOut` flag, set by their own timer and by nothing else.

<!-- quote:../reference/03-cli.md -->
The Codex and Cursor timeout fixtures require a descendant's readiness receipt
after a successful write to inherited stdout and before advancing the adapter's
deadline.
<!-- /quote -->

Each fixture bounds readiness on a real clock. Its negative control confirms that
the descendant started but withholds the receipt from the same readiness gate.
After advancing the 700 ms adapter budget on a controlled clock, the test gives the
caller the remaining time under its 2000 ms ceiling on a real clock. It samples
pipe handles before releasing the descendant. Teardown waits up to 10 seconds for
the descendant to confirm that it closed stdout, even if readiness failed. This
checks the adapter's timeout and cleanup paths, not provider startup speed.

### The availability cache: the first disk boundary of routing

Source: `lib/model-routing/cache.ts`.

The availability cache keeps the last snapshot between commands so that a routed
`spawn` does not have to re-probe every harness each time.

**This file is the disk boundary of routing, and it is the one new file that can
leak.** Two rules hold it, and both are gates rather than intentions:

  • mode `0600` and a temp-file-plus-rename write — a parallel reader never sees
    a truncated file, and a process that dies mid-write leaves the previous one;
  • a verdict is PROJECTED onto the closed snapshot shape before it reaches
    disk. `snapshotEntry` copies the declared fields and nothing else, so a
    token, an email or an open account id an adapter put beside them does not
    travel. The shape is not this file's invention — it is
    `schemas/model-routing/snapshot.schema.json`, whose every object is closed
    precisely so that a document carrying such a field stops validating.

The file is named by the host (`routingPaths().cacheFile`) and is account-scoped:
auth, model inventory and the remaining limit belong to the account the harness
binary is logged into, and the same account is reached from every checkout on
the machine. `promptobusHome()` — the per-workspace task store — is not used
here at all.

It carries no account key. v1 assumes ONE locally authenticated account per
harness (ADR-005), so there is nothing to tell apart; the snapshot schema keeps
a `fingerprint` slot for the day that changes, and the rule that comes with it
is that the key must be opaque and one-way.

**Expiry makes availability unknown but preserves the readings.** If the cache
entry expires and no probe runs, preflight returns `unknown` / `stale_cache`.
It retains the last model inventory and window readings, where present, with
their original `checkedAt` timestamps (and thus their original age), and labels
their source `cache`, not `probe`. The resolver can still use a retained measured
percentage; it is a last-known reading, not fresh telemetry or confirmation of
current availability.

`windowsExpiry` is diagnostic only. It returns the stored entry's expiry
timestamp when the window TTL applied, or `null` when there were no windows or
another TTL applied. If the resolver has no usable remaining reading, that
timestamp lets `unknown-remaining` say the windows expired and suggest
`--refresh`, rather than say the harness exposes no limit source. It does not
freshen, remove or replace any retained reading.

### Validate: what a catalog or an overlay is refused for

Source: `lib/model-routing/validate.ts`.

`loadCatalog`, `validate` and `validateLayers` are internal implementation
details, not package entry points. Routing loads the merged policy with
`loadCatalog`; `validate` reads the host stack and reports findings;
`validateLayers` checks documents already in memory inside the implementation.
Consumers use the supported entry points described above.

**Production reads no JSON Schema.** The grammar below is the same grammar as
`schemas/model-routing/*.schema.json`, written by hand for the same reason
[src/v1/validate.ts](../../src/v1/validate.ts) gives: the package must run
with no runtime dependency, and ajv is a devDependency. Two descriptions of
one contract drift, so a parity check on shared documents lives in
[test/model-routing-catalog.test.mjs](../../test/model-routing-catalog.test.mjs)
— edit one, edit the other, or the red comes from there.

Verdict shape: `{ ok, errors, warnings }`. An error carries the code the
reference table names (`catalog-invalid`, `overlay-invalid` —
[03-cli](../reference/03-cli.md)), the layer id it belongs to, and
the field it is about. A warning never makes `ok` false: a stale rating is a
warning by ADR-005, and the canonical-priority checks are warnings because
the priority scheme is documented convention rather than schema.

### Loading the catalog and the layer stack

Source: `lib/model-routing/catalog.ts`.

Model catalog and the overlay merge.

The catalog is the maintainers' rating of tuples and ships with the package
(`models/catalog.json`, `files` in package.json). Above it sit overlays: the
host names them and their order, lowest precedence first
(`routingPaths().overlays` — [02-host](../reference/02-host.md)), and
above those the constraints the caller took from the command line. The stack
is exactly the one ADR-005 fixed:

    canonical catalog → host overlays, lowest to highest → CLI constraints

Nothing here resolves or scores anything. This module answers one question —
"what is the policy and the tuple list, after everyone has had their say" —
and the resolver turns that answer into a pick. `validate.js` next door reads the
same layers and reports what is wrong with them.

A missing overlay file is normal and not an error: the host names paths, it
does not promise they exist.

### Rendering a decision for a person

Source: `lib/model-routing/render.ts`.

The text half of a decision: what `promptobus models` prints when it is not
asked for `--json`.

It renders a decision document and nothing else — no catalog, no snapshot, no
policy — so the two outputs of the command cannot drift: whatever the JSON
says, this is that same document with column widths. The order is the
document's own, scored candidates first by descending total and excluded ones
after, because `candidates` in `schemas/model-routing/decision.schema.json` declares that order as
part of the contract and the renderer prints the array as it stands.

Byte-for-byte pinned by `test/fixtures/model-routing/models.txt`. The columns
below are what that fixture fixes; the rules around them exist so a longer
name widens the grid for every row instead of pushing one row out of it.

### The `models` command: what each subcommand reads and writes

Source: `lib/models.ts`.

`promptobus models`, and the routing gate `spawn` and `review` stand on.

Everything below the command exists already as a library: the catalog and its
overlays ([model-routing/catalog.ts](../../lib/model-routing/catalog.ts)), the checks
behind `models validate` ([validate.ts](../../lib/model-routing/validate.ts)), the
budgeted preflight and the availability cache
([preflight.ts](../../lib/model-routing/preflight.ts),
[cache.ts](../../lib/model-routing/cache.ts)), and the pure resolver and renderer
([resolver.ts](../../lib/model-routing/resolver.ts), [render.ts](../../lib/model-routing/render.ts)).
This file is the only place they meet, and it is deliberately the ONE place:
`spawn` and `review` route through the same gate as `models` prints, so the
decision a person is shown is the decision a lift is made on.

**The order inside the gate is not free.** Explicit constraints are validated
against the merged catalog and `host.declaredTools()` BEFORE `resolve` is
called, because `resolve` cannot tell them apart: a harness the workspace
never declared is absent from the snapshot, and the resolver filters its
tuples out rather than excluding them ([03-cli](../reference/03-cli.md)
§ Resolver). Both cases would reach the person as `chosen: null` with an empty
candidate list, and "you named a harness this workspace does not have" would
be indistinguishable from "nothing survived filtering".

### The routing contract types

Source: `src/model-routing.ts`.

Availability adapter contract: how ONE harness answers "can this account run
right now". The preflight ([preflight.ts](../../lib/model-routing/preflight.ts)) runs every adapter
in parallel under one budget and turns their verdicts into the availability
snapshot the resolver reads; the cache keeps that snapshot between commands.

The contract is declared here rather than inside the driver contract because it
is a different question with a different lifetime: `Driver` is about a session —
start it, look at it, wake it, stop it — while an adapter answers about the
ACCOUNT, before any session exists. A driver carries its adapter (`availability`
in [driver.ts](../../src/driver.ts)) and both go out of the same entry point, so an author
implementing a harness still reads one import.

What is not here, on purpose: the shape on disk. The snapshot is pinned by
`schemas/model-routing/snapshot.schema.json`, and that schema — not this file —
is what a written cache is validated against. Every object it declares is
CLOSED, which is the mechanism that keeps a token off disk: the writer projects
a verdict onto the declared fields, and anything an adapter added beside them
never reaches the file.

### `promptobus models` — what the resolver would pick right now

Source: `lib/models.ts`, the `models` command.

The command probes every declared harness except a sticky exhaustion by default and writes the answers to
the cache. `--no-probe` reads cached facts without probing or writing; `--refresh`
is an explicit spelling of the default probe and cannot be combined with it.

### `availabilityOf` — the decision with the availability facts it was made on attached

Source: `lib/models.ts`, `availabilityOf`.

The block is assembled HERE and not in the resolver, and that is the whole
reason it exists as a separate step. `resolve` is pure — no disk, no clock of
its own — and the snapshot is the command's, so the command is the one place
that holds both. What it must not do is let the two outputs read different
sources: `render` prints the decision document and nothing else, so the block
has to travel inside the document or `--json` would stop carrying what the
text shows.

It is a PROJECTION, field by field, for the reason the cache projects: the
snapshot entry is already the closed shape, and copying it wholesale would put
whatever a future field holds into a second document with its own schema.

The order is the snapshot's, which is the order the harnesses were declared in
— deterministic, and the same order the text output prints.

Exported because the golden fixtures are reproduced twice and the two runs must
not disagree: the command check runs this command, and the resolver check calls
the pure function and composes the same block from the same snapshot. A second
copy of this projection in a test would be the second description of one
contract that the schemas and this package's grammars already work to avoid.

### `markExhausted` — marking a harness exhausted when a lift fails on a spent limit

Source: `lib/model-routing/cache.ts`, `markExhausted`.

Late-start hook: a driver whose session failed to start on a limit reports it
here, and the harness is exhausted from that moment.

The evidence chooses the code, and `reason` is how a caller states evidence this
function cannot see. Left out, it is derived as it always was: a reset the harness
named makes it `subscription_exhausted`, and the entry expires by itself at that
time; no reset makes it `manual_exhaustion`, the sticky kind, which only
`--clear-exhausted` lifts.

**The derivation is not the whole vocabulary, which is why the argument exists.**
A harness can say the limit RESETS and name the time in a person's words and a
person's timezone ("resets at 3pm"): that is a subscription limit with a reset
nothing may parse, and it is `subscription_exhausted` with `resetAt: null` — a
combination the derivation cannot express. Without the argument the one caller
with that evidence wrote its entry through `writeEntries` instead, and one fact
had two doors into the cache.

A `resetAt` that IS readable still expires the entry by itself, whichever reason
carries it; with none, both reasons are the sticky kind, and the reason then says
who the limit belongs to rather than when it comes back.

`source` is `probe`: the harness itself said so — it was asked to start and
answered — even though nothing here started a preflight.

The mark is per HARNESS, not per tuple: the availability snapshot has no tuple
dimension, and a limit is an account fact rather than a model one. A tuple the
run must avoid for another reason is the resolver's business.

### `scopeOf` — what a window binds, projected onto the closed scope shapes, or undefined

Source: `lib/model-routing/cache.ts`, `scopeOf`.

What a window binds, projected onto the closed scope shapes, or `undefined`
when the value is present and is none of them.

`undefined` rather than `null`, and the difference is the whole point: `null`
is a CLAIM — this window binds the whole account — and an unreadable scope is
not evidence for it. So a garbled scope takes its window with it (see
`windowOf`) instead of being quietly widened into an account-wide limit, which
would make the resolver apply somebody's per-model weekly cap to every tuple
of that harness.

A model scope may arrive without `models`: the adapter holds the driver's
dictionary and could not resolve the harness's display name to ids. That
window stays — it is printed for a person and binds nothing — and the resolver
matches by exact id, so it never guesses a family (ADR-005). An `auto` pool
without its list is the other way round: the harness publishes that list, so
its absence is an adapter fault and the window goes. An `api` pool carries no
list at all, being the complement, and one attached to it is dropped with the
window rather than kept as a second, quieter claim.

Exported for the same reason `modelList` is: the telemetry record carries a
window's scope into a second file, and a second projection of one schema shape
is a second set of rules about it.

### `citationChecks` — what a rated row must carry before validate accepts it

Source: `lib/model-routing/validate.ts`, `citationChecks`.

ADR-005 § Catalog ratings from published results: "`validate` refuses a rated
row with no source, unless the row is marked interpolated." Applied per
rating, because that is the grain the ADR rates at — a row can have a
published price behind `quotaCost` and nothing behind `speed`, and saying so
is the difference between a citation and a decoration.

Three ways a rating is accounted for, and no fourth:

  * `evidence.sources` names it — the figure, the field it was banded
    against, the page and the date are there to be re-checked;
  * `evidence.interpolatedFrom` — the row is a rung of a ladder and the base
    row carries every citation, which is also why they share an `assessedAt`;
  * `evidence.hypothesis` names it — nothing is published for that exact
    model, the ADR refuses to invent a number, and the row says so out loud.

A rating in none of the three is an unsourced number wearing the same clothes
as a sourced one, which is the whole failure this check exists to stop. A row
with no `evidence` FIELD is the same failure and is treated as an empty one —
otherwise deleting the field would be the way past the check. The v1 string
form cannot express any of this, so a row that still uses it is left alone:
this is an error about a citation that was attempted and came out short, not
a migration gate.

`interpolatedFrom` is checked twice over: the base row must exist, and it must
not itself be interpolated. Both hold the same line — the exemption is one hop
to a row that carries figures, and a chain of exemptions can close into a ring
in which nothing cites a page at all.

### `autoPoolModels` — the inventory ids the auto pool covers

Source: `lib/model-routing/adapter-cursor.ts`, `autoPoolModels`.

The inventory ids the `auto` pool covers.

`autoBucketModels` names FAMILIES — `composer-2.5`, `cursor-grok-4.6` — while
the inventory names ids with the effort level and the speed tier baked into
them (`cursor-grok-4.6-xhigh-fast`). ADR-005 requires a scope that covers
models to name them by id, because the resolver matches exactly and infers
no family; so the family inference happens here, in the module that holds both
lists, and what travels is ids.

Two ways an id joins the pool through the bucket list, and the rule says
which: the id is a bucket name, or it starts with a bucket
name followed by a hyphen. The hyphen is the whole of the second rule — without
it `vega` would claim `vegabond-3` — and a bucket name that matches no id
contributes nothing rather than being carried as a guess.

**And a third way, because the bucket list lags Cursor's own billing.**
`tiered` is the set `autoTierModels` read off the aggregation, and an id in it
joins the pool whatever the bucket list says. It is a UNION and never a
subtraction: a model the bucket list names stays in the pool even with no event
this cycle, because that list is the harness's own statement about the pool and
an absent row is an absent measurement rather than a denial.

An empty answer means no `auto` window at all: the schema requires the list on
that pool, the harness publishes it, and its absence is this adapter's fault
rather than a limit to report.

### `WINDOW_KIND_BY_ID` — the subscription windows of a snapshot, normalised

Source: `lib/model-routing/adapter-codex.ts`, `WINDOW_KIND_BY_ID`, `rateLimitWindows` and `windowKind`.

`id` is the name the payload gives the window — `primary` and `secondary` — and
nothing here renames them into hours and days. The adapter reads the length from
`windowDurationMins` × 60, or from `lengthSec` when the minutes are absent.
A window whose `usedPercent` is not a number is left out.

The length determines `kind`: seven days or longer is `weekly`; a shorter
positive length is `session`. The `primary` and `secondary` names are retained as
ids, not used to override a supplied duration. `WINDOW_KIND_BY_ID` supplies the
kind only when duration is absent. Such a window is left out of the snapshot:
ADR-005 requires `lengthSec` for pace, and the adapter does not invent it.
Neither kind binds a model, so `scope` is `null`, the account.

A snapshot that names no window at all but carries the numbers at its own top
level is one window, and it is `primary`. That shape is not invented here:
`rateLimitReached` counts the snapshot itself among the windows it checks, and
`rateLimitNote` reads `snap.primary?.usedPercent ?? snap.usedPercent` — the
flat form has always been the primary window written without its name. Losing
it would discard a usable limit measurement. A lengthless flat form is omitted
from `windows`, while `reachedResetAt` still carries the exhaustion's reset.

### `spentWindow` — the account-wide row that is spent, or none

Source: `lib/model-routing/adapter-claude.ts`, `spentWindow`.

The account-wide row that is spent, or `null` when none is.

**Account-wide only**, and that is a reading of ADR-005 rather than of the sentence "a window at 100 %". `exhausted` is a statement about the
HARNESS — it takes every tuple on it out of routing — and a `weekly_scoped` row
at 100 % says one model family is spent while the rest of the account runs. A
spent scope travels as the window's own `usedPercent`, which is where the
resolver reads it per tuple; a spent session or weekly-all window is the
account, and that is this verdict.

**`is_active: false` on a percentage is not an exhaustion**, and this is the one
place the flag is read. The paragraph above says the flag adds nothing to a
WINDOW, and it does not — every window is carried and the pace is computed per
tuple. It says something here: a row the harness marks inactive is one that is
not binding the account right now, and reading a spent inactive row as
`exhausted` would take every Claude tuple out of routing on a limit that is not
being enforced. So a percentage exhausts only a row the harness has not marked
inactive.

`locked_reason` is a separate fact and is NOT qualified by the flag: it is the
endpoint saying the account may not spend that row at all, which is a state
rather than a moment, and an inactive locked row is still locked.

### `usageWindows` — the usage answer as ADR-005 windows

Source: `lib/model-routing/adapter-claude.ts`, `usageWindows`.

`limits[]` is the general shape and the only one read: the top-level `five_hour`
and `seven_day` objects duplicate two of its rows, and the neighbouring keys with
odd names are experiments. A row whose `percent` is not a number is not a window
and is left out — the snapshot projection would drop it anyway, and dropping it
here is what keeps the count in the message honest.

`usedPercent` is capped at 100 rather than dropped above it. The schema's range
ends there, and "spent" is what a value past the end means; losing the window
would lose the fact along with the number.

A `weekly_scoped` row takes its id from the model's display name, because two
scoped rows would otherwise collide on `weekly` and the second would be dropped
as a duplicate.

**`is_active` is read by nothing here, and that is not an oversight.** It marks
the row that binds RIGHT NOW, which is a question the snapshot does not ask an
adapter: every window is carried. ADR-005 takes `remaining` as the largest
`usedPercent` over the applicable windows and names the binding window per
candidate tuple. A flag saying which row binds the account as a whole would be a
second, coarser answer to a question two consumers already answer per tuple.

### `resolveBins` — resolve the binary of every harness about to be probed, BEFORE any adapter

Source: `lib/model-routing/preflight.ts`, `resolveBins`.

Resolve the binary of every harness about to be probed, BEFORE any adapter
starts, and hand each one its answer.

**This is why the call is here and not in the adapters.** `resolveToolBin` is
synchronous by contract and a host is free to start a process inside it — this
package's own Cursor driver says its host asks `--version` with a 15 s ceiling.
Called from inside a probe, such a resolve holds the event loop: the budget timer
below cannot fire, the neighbouring adapters cannot make progress, and each
adapter's own kill timer is stopped too, so the ceiling of the run becomes the sum
of the resolves instead of one budget. No adapter can fix that from its own side.
Resolved here, the cost is paid once per binary, in one place, outside the race.

It is paid under the SAME deadline, and that is the second half of the fix: a
resolve that spends the budget stops the loop from resolving any more, and the
harnesses it never reached are reported rather than waited for. The one resolve
already in flight cannot be interrupted — nothing interrupts a synchronous call —
so the run may outlive its budget by that one resolve and by no more.

The answer is memoised by tool NAME: two harnesses that name one binary cost one
resolve. A host that throws is not a verdict here — `null` travels to the adapter,
which says what a missing resolve means in its own words.

When that answer carries no `version` and the adapter declares `readsVersion`,
`resolveBins` calls the optional `readToolVersion(name, bin)` once for the
binary. Claude's adapter declares it; Cursor's and Codex's do not. The
standalone host does not switch on the name: one `<bin> --version`, a 5 s
ceiling, and the raw line or nothing. A timeout, a non-zero exit, or empty
stdout leaves `version` absent and is not remembered. A usable line is
remembered, so a later resolve in the same process does not ask again. A host
that already filled `version` is not called.

### `routingMetadata` — the decision as it is kept on the participant

Source: `lib/models.ts`, `routingMetadata`.

Compact on purpose: the record travels into `task.json` and is read by a
person through `promptobus status`, not replayed. What is kept is what the
ADR names — the step, its catalog role, the strategy, the tuple, the score, the age of the snapshot the
pick was made on, the warnings, and whether the constraints narrowed
anything. Warnings keep their codes and not their prose: the vocabulary is
closed ([03-cli](../reference/03-cli.md)), and the sentences behind the
codes belong to the run that produced them.

`nearLimit` is the one warning that keeps more than its code, and only when a
`near-limit` was raised: the harness and its binding window's used percentage,
copied from the warning's own fields. `routingLine` prints each as
`near-limit codex 96 %`, because the bare code three times over — measured on a
run of 2026-09-26 — names none of the three accounts it was about. A record
written before the field prints the bare code as it always did.

`nearlySpent` is its counterpart for an exclusion: one entry per harness — or
per pool, where the excluded window's scope names one — whose tuples left
selection as `window-nearly-spent`, at the highest `usedPercent` the exclusions
carry, printed as `window-nearly-spent codex 96 %` or
`window-nearly-spent cursor api 72 %`. The pool is named because a Cursor tuple
from the other pool may be the one chosen. It exists
because such a harness has no scored row, so it raises no `near-limit`, and an
unconstrained lift would otherwise read `no warnings` over an account with 4 %
left.

`windows` is the exception to "compact", and it earns its place: it is the
applicable windows of the CHOSEN tuple as the snapshot had them at this
moment, and it is the starting value a later reader needs to say what this run
spent — the delta of those windows between the lift and the finish. Without it
the delta has no first term, and the moment passes: the cache entry is a
minute old by the time anything asks. The set is the resolver's own
`applicableWindows`, not a second definition of the word, so a run is measured
against the windows its pick was scored on. Empty when the harness has none.

### `claudeAvailability` — the adapter a driver declares as availability

Source: `lib/model-routing/adapter-claude.ts`, `claudeAvailability`.

The adapter a driver declares as `availability`.

`inventoryOf` returns the driver's static dictionary when the account is logged
in: full ids, aliases and the default model, independent of the binary's version
label. The adapter passes the resolved version as an argument, but the shipped
dictionary does not filter on it. Actual CLI/API unavailable-model errors remain
authoritative. The driver supplies the function so the lift and probe read one
dictionary.

`scopeIds` is the second half of that dictionary: the display names the harness
prints on a model-scoped limit row, and the ids each resolves to. It travels the
same way and for the same reason — a copy inside this file would outlive a
repin of the driver's own tables and go on naming an id nobody points at.

`deps` is the seam for everything that leaves this process without being the
harness binary: the keychain read and the two GETs. It defaults to the live
implementations, so the driver declares the adapter exactly as it did; the suite
passes its own, which is what lets every branch above be checked without a
network or a person's keychain.

### `scopeModels` — resolving a scope display name to model ids

Source: `lib/model-routing/adapter-claude.ts`, `scopeModels`.

The model ids a scope's display name resolves to, or `null` when it resolves to
none.

A `weekly_scoped` row names its model the way a person reads it — "Fable" — and
ADR-005 asks the adapter to resolve that into ids, because the resolver matches
by exact id and infers no family. The table is the driver's and arrives as
an argument, beside the inventory and for the same reason: it is one more
reading of the dictionary the driver owns, and a copy of it here would go on
naming an id nobody points at after a repin — silently, because a scope
resolving to a stale id binds no row and prints no complaint.

A name the table does not carry resolves to `null`: the window then stays in
the snapshot, is printed for a person, and binds nothing, which is ADR-005's
own rule and why the table may be short without being wrong.

The answer is a fresh array on every call: it travels into a verdict, and a
shared one would let a caller edit the driver's table.

### `snapshotEntry` — one harness entry, projected onto the closed snapshot shape

Source: `lib/model-routing/cache.ts`, `snapshotEntry`.

Field by field on purpose, never a spread: a spread is exactly how a `token`, a
`rawOutput` or an `account` field an adapter attached would reach the file. The
only free text that survives is `message`, and the contract says what it may
hold — a human diagnosis, never harness output verbatim.

The projection is by VALUE as well as by field, and it drops rather than
repairs: an element of `models` or `windows` that is not one is left out, and
the rest of the verdict stands. Nothing here invents a number — the file
promises to validate against the snapshot schema, and a repaired value would
validate while saying something the harness never said.

A `checkedAt` that cannot be read becomes `NEVER_CHECKED`, never "now". Now is
the one value that would make an unreadable stamp look freshly measured and
hold it live for a whole TTL; the epoch makes the same entry read as expired,
which sends the next run back to the adapter.

### `paceLines` — the pace table, and which lines it must always print

Source: `lib/model-routing/render.ts`, `paceLines`.

The pace table: one row per eligible harness/pool representative, under the
candidates (ADR-005).

Per HARNESS/POOL group and not per candidate, because that is the comparison
`balance` actually makes — each group is represented by the tuple that would
be picked in it, and the largest `effective` leads. A pool-less window is the
account-wide group.

Which tuple that is comes from the DOCUMENT, `pace.representative`, and is not
re-derived here. The rule is the resolver's — best eligible candidate meeting
the role's quality floor — and a second copy of it in the renderer would show
a different row on any run where the floor moved the first, with no marker on
the tuple that was actually picked. A group with no eligible candidate has
no representative and prints its note instead of six empty columns.

Printed only when the strategy is `balance`, because that is the only strategy
whose candidates carry a pace block at all.

### `paceOf` — the pace block of one candidate: how much of its binding window is spent

Source: `lib/model-routing/resolver.ts`, `paceOf`.

The pace block of one candidate: how much of its binding window is spent
against how much of that window has elapsed.

**One unit, and it is stated once.** The owner's two inputs are shares of
0…1; everything compared — `underspend`, `spendPenalty`, `effective`,
`balance.band`, `balance.spendUnit` — is in PERCENTAGE POINTS of the window,
the unit `usedPercent` is already in. The `× 100` below is the whole
conversion, and both shares are published beside the result so a reader can
recompute it. Mixing the two is not a rounding difference but a degenerate
strategy: read as shares, every harness would fall inside one band and
`balance` would quietly be `balanced`.

The binding window is the applicable one with the highest `usedPercent`, and
the id settles a tie so that two runs on one snapshot agree. `mostSpent` is the
one ordering: `bindingWindowOf` applies it to every applicable window, and the
`window-nearly-spent` exclusion applies it to the applicable windows whose
reset has not passed. So the window that excluded a tuple is the pace table's
binding window, except when that window's reset has passed — then it is the
most spent of the others, and a session reset does not hide a weekly window at
92 %. A window whose
`resetAt` is absent or is not in the future is not paced: the fact has
expired, and the sixty-second TTL is what repairs it — a pace computed from a
window that has already reset would be a number about a period that is over.

### `readingAges` — availability, inventory and windows

Source: `lib/model-routing/resolver.ts`, `readingAges`.

The snapshot stamp names assembly time. Each harness has separate availability
and inventory readings, and each window has its own reading. Their `checkedAt`,
`ageSec` and `source` travel in the decision and participant metadata. Preflight
retains old windows when an entry expires or a probe fails, preserving the
window timestamp even when the availability verdict is fresh. Marking a harness
exhausted also preserves the entry time of a window from an older cache that
does not yet carry a per-window timestamp. The resolver
scores the retained percentage and reports its age; it does not substitute a
neutral remaining value merely because the status probe failed.

The near-limit exclusion follows that reading:

<!-- quote:../adr/adr-005-ten-point-scale-absolute-bands-calibrate.md -->
A retained window can exclude an `unknown` harness by this rule.
<!-- /quote -->

### `events` — which pool a model is billed to, and why the bucket list is not the only source

Source: `lib/model-routing/adapter-cursor.ts`, `events`.

The pool a model is billed to is a fact the harness states, and the bucket
list is not the only place it states it — measured 2026-09-06, that list lags
Cursor's own billing by a model family. The aggregation states it per model
for every model with an event this cycle, so it is asked BEFORE the windows
are built: the ids it names join the `auto` scope. It is optional in the way
the policy call is — a refusal, a non-200, an unparsable body or an empty
budget costs the second route and leaves the bucket list as the whole answer,
which is the behaviour this adapter had before.

A TIMEOUT here costs more than the route, and the shared budget is why: the
call is aborted at `left()`, so an endpoint that hangs drains what remains of
the preflight and the policy call below is never made — the tier route and the
near-limit note go together. The windows are unaffected: they are built from
the usage answer already in hand. Nothing caps this call below `left()`,
because a cap invented here would be a budget nobody measured.
The body is the same empty object every method here
is asked with: measured 2026-09-06, `{}` answers 200 and the `aggregations`
it returns cover the current billing cycle, so no date range is sent.

### `autoTierModels` — the ids Cursor BILLED to the auto pool this cycle, off `GetAggregatedUsageEvents`

Source: `lib/model-routing/adapter-cursor.ts`, `autoTierModels`.

The bucket list is a list Cursor maintains and it lags Cursor's own billing:
measured on the owner's account on 2026-09-06, one turn on
`cursor-grok-4.6-medium` moved `autoPercentUsed` (86.1025 → 86.105) and left
`apiPercentUsed` untouched, while `autoBucketModels` named no `grok-4.6` before
or after. The aggregation is where the same answer is stated per model:
`tier: 2` is the Auto bucket and `tier: 1` is the api pool, and a row is a fact
the harness published about a turn that was really billed.

A row names a WHOLE id (`cursor-grok-4.6-medium`), which is the id the
inventory prints, so this route matches exactly and infers no family — the rule
ADR-005 fixed for the resolver. A model with no row is not in the pool: no
events this cycle and no bucket entry leaves it in `api`, which is the
conservative reading, the api pool being the fuller one.
