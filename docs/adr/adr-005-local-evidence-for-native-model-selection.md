# ADR-005: Local evidence for native model selection

**Status:** Accepted
**Date:** 2026-12-12
**Deciders:** the repository owner

Promptobus chooses among permitted models using the user's own work. A new model can become a candidate without shipping a rating for its name. BB uses [its own provider and model selection](../reference/05-drivers.md#bb-provider-selection).

## What makes a candidate eligible

An eligible choice respects the user's explicit instructions, the declared tools, role permissions, supported model and effort, availability, account limits, concurrency limits and billing policy. Learning cannot grant permission. Discovery alone does not establish that a subscription covers a model. A rule for an account or a group of models can establish coverage. Automatic selection leaves an unknown charge out unless the user has authorised it.

An explicit choice is binding. If it cannot be honoured, explain the conflict. Do not substitute another model or effort. Starting a new assignment and resuming a bound participant are different operations. Selecting a model for a new assignment cannot change the identity of a running session.

## What counts as evidence

For quality, use an attributable review or acceptance decision about the work. The user or responsible orchestrator can record or correct an outcome without an obligatory question after each turn. Work may be accepted on the first attempt, accepted after rework or rejected on its merits. A result message, clean process exit, silence, infrastructure failure or cancellation alone leaves quality unknown.

Compare work by role and, when supplied, assignment complexity. Do not infer the difficulty from the selected effort. Prefer observations from this project when they support a comparison. The user's broader local history helps where project data is sparse. Keep model identities and effort levels distinct. Do not transfer a score based on name similarity.

Attribute requested changes to the work and revision that received them, and credit an accepted correction to the participant that made it. Assess a reviewer only from evidence about the quality of that review. The proportion of accepted or rejected submissions is not a measure of reviewer quality.

Count the attempts needed to reach acceptance. Speed and economy refer to the time and subscription usage needed for the result. A fast first response can still lead to expensive rework. Missing observations remain unknown. A concurrent change in an account's aggregate usage is not evidence that a specific participant spent the whole amount.

## How the user stays in control

Reliability takes priority. The user may request higher reliability, faster completion or reduced allowance usage. Speed and economy operate among adequately reliable options. For economy, consider allowance left and time until reset. Without sufficient evidence, use an eligible saved starting choice or a unique eligible client default. If the choice remains ambiguous, ask for a starting preference once. See [Starting and learning](../guides/model-routing.md#starting-and-learning).

The first successful inventory of visible models sets a baseline for each harness. Only a model ID first seen in a later inventory enters the pending list. Reordering, additional effort levels and recovery from an outage do not make a known model new.

| Visible IDs | Pending IDs |
| --- | --- |
| `["A"]` | `[]` |
| `["A", "B"]` | `["B"]` |

Offer an eligible new model first alongside the proven option. Use it for this assignment only with explicit consent. Silence or an unattended run keeps the proven choice. Remember an explicit decline and exclude that model from automatic selection.

Promptobus records its own work locally. The user connects other local sources once per machine. Supported sources include Codex CLI, regular BB threads, Cursor, OpenCode and Claude Code. The CLI picks up new events incrementally as it runs. It needs no background service and never uploads the learned statistics. Use only structured metadata and explicit feedback. Do not analyse conversation content or code. Keep project identity opaque and separate spending by subscription. Count the same run seen in several sources once.

Use the last 90 days and favour recent evidence. Let the user clear learned data. When a client exposes only an aggregate, keep its scope explicit. Do not manufacture a per-task record. A missing client or field should be visible in the explanation of what is known.

## Why

Published benchmarks do not say how often the user's own assignments will be accepted, how much rework they take or how a local account is billed. A fixed per-model rating requires maintenance before the user can benefit from a new model. Conversely, successful process completion is too weak to judge the work, and counting manual choices as successes would reinforce existing habits.

## Configuration

The policy expresses constraints and a per-assignment preference. Reject obsolete profile, weight, rating and numeric quality-floor settings with a precise remedy. Do not silently reinterpret a hand-assigned score as an observed probability or edit the user's files.

Overlay schemaVersion 2 describes the policy. Version 1 remains readable for supported constraints. Remove obsolete fields before use. The CLI leaves the files intact.
