# OpenRouter reasoning contract from `/api/v1/models`

**Status:** done, branch `feat/openrouter-reasoning-from-api` (worktree `/tmp/roo-wt-openrouter-1205`), stacked on
`chore/provider-model-refresh-2026-12-05` (c50d89a8d).
**Related plans:** `ai_plans/2026-12-05_14-00_provider-model-refresh.md` (owner decision: "OpenRouter reasoning from
`/api/v1/models`" as its own branch), `ai_plans/archive/2026-11/2026-11-29_provider-model-refresh.md` (introduced the
`openAiNativeModels` lookup removed here).
**Touched:** `src/api/providers/fetchers/openrouter.ts`, `src/api/providers/fetchers/modelEndpointCache.ts`, their specs,
the recorded fixture `src/api/providers/fetchers/__tests__/fixtures/openrouter-models.json`, changeset
`.changeset/openrouter-reasoning-from-api.md`.

## Problem

`parseOpenRouterModel` guessed each model's reasoning contract:

- `openai/` ids looked up `openAiNativeModels` after stripping `-pro`, and copied levels, `requiredReasoningEffort`,
  the default and `supportsTemperature: false` only when that native record was required. `openai/gpt-5.5-pro`
  resolved to `gpt-5.5` (optional), so it got the generic boolean capability: the settings offered None, Low, Medium,
  High, while OpenRouter lists `["xhigh", "high", "medium"]`, mandatory.
- `~openai/...-latest` aliases never matched the `openai/` prefix: `~openai/gpt-sol-latest` is mandatory with
  `max`..`low` on OpenRouter but got None, Low, Medium, High.
- Every other vendor got `supportsReasoningEffort: true` (Low, Medium, High plus None) whatever it accepts, e.g.
  `z-ai/glm-5.4` accepts only `max`, `high`, `low`, and Gemini 3.5 Flash Lite is mandatory with `minimal`.
- Adaptive Claude ids copied levels and default from `anthropicModels`; OpenRouter's default differs for Opus 5.5
  (`high` there, `medium` in our direct-API catalog).

OpenRouter now publishes the contract. Reasoning tokens guide, section "Discovering per-model reasoning options"
(https://openrouter.ai/docs/guides/best-practices/reasoning-tokens, fetched 2026-12-05):

> Each model in `GET /api/v1/models` may include a `reasoning` object describing which effort levels it accepts and
> whether reasoning is mandatory
>
> - `supported_efforts`: Filter effort selectors to these values, returned in descending effort order (highest
>   first). When `null`, all gateway effort values are accepted. When omitted, the model does not expose effort
>   selection.
> - `default_effort`: Pre-select this effort when enabling reasoning. Maps to `reasoning.effort` in chat requests.
> - `default_enabled`: Default on/off state when the user has not set `reasoning.enabled`.
> - `supports_max_tokens`: When present and `true`, show a token budget control and send `reasoning.max_tokens`
> - `mandatory`: When `true`, hide disable controls and do not send `effort: "none"`, the model rejects it.
>
> Non-reasoning models and dynamic router models (`openrouter/auto`, `openrouter/free`) omit the `reasoning` field.

API reference `ModelReasoning` (https://openrouter.ai/docs/api/api-reference/models/get-models): only `mandatory` is
required; the `ReasoningEffort` enum is `max, xhigh, high, medium, low, minimal, none` (plus `null`), the same set as
our `reasoningEffortsExtended`. The per-endpoint route `/api/v1/models/{id}/endpoints` has no `reasoning` field
(checked live for `openai/gpt-5.5-pro`).

Live list on 2026-12-05 (472 models): 359 carry the object, never `null`. 253 list `supported_efforts` (never `null`);
106 carry only `mandatory` (and sometimes `default_enabled`). Every mandatory list lacks `none`; every optional list
contains it. `minimal` appears in Gemini and some OpenAI lists. `default_effort` is never `none`. `default_enabled` is
missing on 165 models, `false` on 28. `supports_max_tokens` appears on 9 (Claude Opus 4.6, some Qwen and Nemotron).
All 472 records parse with the new schema.

## Fix

The models list keeps the `reasoning` object (`openRouterReasoningSchema`: `mandatory`, `supported_efforts`,
`default_effort`) and `parseOpenRouterModel` maps it:

| OpenRouter `reasoning`                           | ModelInfo                                                                                         |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `supported_efforts`, `mandatory: true`           | `supportsReasoningEffort` = the levels, ascending (our order)                                     |
| `supported_efforts`, `mandatory: false`          | `supportsReasoningEffort` = `["disable", ...levels without "none"]`                               |
| `mandatory`                                      | `requiredReasoningEffort`                                                                         |
| `default_effort`, mandatory                      | `reasoningEffort` (sent while the user has picked no level)                                       |
| `default_effort`, optional                       | not mapped, so an untouched setting sends no `reasoning` and OpenRouter's default applies         |
| `default_effort`, adaptive Claude                | `reasoningEffort`, shown as "(model default)"; `getOpenRouterReasoning` sends only a picked level |
| object without `supported_efforts`, or no object | unchanged: `supportsReasoningEffort` = `supported_parameters` includes `reasoning`                |
| `default_enabled`, `supports_max_tokens`         | not mapped (open items 1 and 3)                                                                   |

Why "none" becomes "disable" on optional models: the settings show both "disable" and "none" as "None", so listing both
would give two identical entries. "disable" sends nothing, which keeps today's untouched behavior (no `reasoning`
param) and avoids sending a level the user did not pick. A stored "none" left over from another model is not listed,
so `shouldUseReasoningEffort` drops it instead of sending a level a mandatory model rejects.

Request side (unchanged code, checked): `getModelParams` falls back to `model.reasoningEffort` only when the user set
nothing, and `shouldUseReasoningEffort` sends a level only when the model lists it. So a mandatory model sends
`{ effort: <default_effort> }` untouched, an optional one sends nothing untouched and `{ effort }` once a level is
picked, "disable" sends nothing.

`modelEndpointCache` copies `requiredReasoningEffort` and `reasoningEffort` from the parent model to each endpoint
record, next to `supportsReasoningEffort`, because the endpoints route has no `reasoning` object. Before, the OpenAI
lookup ran on endpoint records too; without the copy a pinned provider would lose the mandatory flag and default.

Removed (dead after the change): the `openAiNativeModels` lookup with its `-pro` stripping and
`supportsTemperature: false`, the `anthropicModels` lookup (levels, default and `maxTokens`; OpenRouter's
`top_provider.max_completion_tokens` is 128000 for every adaptive Claude id, equal to the catalog), and both imports.
Dropping `supportsTemperature: false` for the formerly required OpenAI ids aligns them with the optional OpenAI ids,
which always got `temperature: 0`; OpenRouter's provider-selection guide: providers "that don't support all the LLM
parameters specified in your request can still receive the request, but will ignore unknown parameters".

Kept lookups and why:

- `ADAPTIVE_THINKING_CLAUDE_IDS` (now a plain id set, no catalog lookup): the adaptive-thinking contract (thinking
  toggle via `supportsReasoningBinary`, `effortRequiresReasoning`, `supportsTemperature: false`) is not in the API
  object. It decides the request shape in `getOpenRouterReasoning` (`{ effort }` or `{ enabled: true }` only with the
  toggle on) and the settings layout.
- `OPEN_ROUTER_REASONING_BUDGET_MODELS`: budget versus effort. The API's `supports_max_tokens` is present only on Opus
  4.6 among the Claude ids, while the same guide lists "Anthropic reasoning models (by using the
  `reasoning.max_tokens` parameter)" as budget models, so the field cannot replace the set yet (open item 3).
- The Claude Haiku 4.5 override (budget, no effort select): its object has no `supported_efforts`, so the generic
  path would still offer effort levels.
- No `thinkingBlocks` mapping: OpenRouter replays reasoning through `reasoning_details`, the field is not read on
  this path.

## Tests

- `openrouter.spec.ts`, "reasoning object" (fixture-driven, `getOpenRouterModels`): mandatory `openai/gpt-5.5-pro`
  (the `-pro` case), mandatory alias `~openai/gpt-sol-latest`, optional `openai/gpt-5.5` with levels, `z-ai/glm-4.7`
  with an object but no levels; `anthropic/claude-sonnet-4` (no object) stays covered by the first test. The same
  models through `getModelParams({ format: "openrouter" })`: mandatory untouched sends the default, optional untouched
  sends nothing, a picked level is sent, a stored `none` is dropped.
- `parseOpenRouterModel`: the adaptive Claude ids with a live mandatory object (levels ascending, default, toggle, no
  temperature) and an optional adaptive Claude model keeps the default. The GPT-6 lookup tests and the catalog
  `maxTokens` assertion were removed with the code they tested.
- `modelEndpointCache.spec.ts`: the parent's `requiredReasoningEffort` and `reasoningEffort` reach every endpoint.
- Fixture: the recorded `/api/v1/models` response gained four live records (`openai/gpt-5.5-pro`,
  `~openai/gpt-sol-latest`, `openai/gpt-5.5`, `z-ai/glm-4.7`), re-encoded with brotli as recorded.

Mutations (each red, then restored): keep `none` in the levels (2 red), no "disable" for optional (1), no default for
mandatory (3), no default for adaptive Claude (1), default for every model (2), API order instead of ascending (17),
`reasoning` not passed from `getOpenRouterModels` (5), no `requiredReasoningEffort` (3), no copy of
`requiredReasoningEffort` or of `reasoningEffort` in `modelEndpointCache` (1 each), adaptive set ignored (15).

## Open items (owner decisions)

1. Optional models with `default_enabled: true` (most of them): the "None" entry is "disable", which sends nothing, so
   the model still reasons at its default. Sending `effort: "none"` for that entry, or labelling it "Model default"
   and offering OpenRouter's "none" as a separate "Off", needs a settings label decision. Unchanged from before.
2. The 106 models whose object has no `supported_efforts` keep the generic Low/Medium/High select. For the 26 mandatory
   ones (e.g. `deepseek/deepseek-r1-0528`, `minimax/minimax-m2.7`) the docs say no effort selection is exposed; hiding
   the select (and None) changes what users can pick today.
3. `supports_max_tokens` versus `OPEN_ROUTER_REASONING_BUDGET_MODELS`: the API flags Opus 4.6 only, not Opus 4.5,
   Haiku 4.5, Sonnet 4.6 or the adaptive ids that are in the set. Not changed until OpenRouter's two sources agree.
4. `anthropic/claude-mythos-5`, `-5.1`, `-5.2` are not in `ADAPTIVE_THINKING_CLAUDE_IDS`, so they get the generic
   effort select instead of the thinking toggle; whether they belong there is an owner call.
5. With a pinned provider the backend uses the endpoint record alone (`resolveOpenRouterModel`), the webview merges it
   over the model record. Out of scope here; the copied fields keep both consistent for reasoning.
