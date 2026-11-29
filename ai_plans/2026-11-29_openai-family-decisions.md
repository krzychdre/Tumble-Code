# OpenAI family: owner decisions from the provider audit - 2026-11-29

**Status:** done on branch `fix/openai-family-decisions` (items 1, 2, 4 and 5).
**Source:** `ai_plans/2026-11-29_provider-audit-openai-family.md`, section "Decisions left to the owner", items 1, 2,
4 and 5 (item 3, the Fast and Flex tiers, was rejected; items 6 and 7 belong to other branches).

Docs fetched on 2026-11-29. Every request field below is quoted from the vendor page named next to it.

## 1. GPT-6 on the OpenAI API takes `text.verbosity`

Docs:

- developers.openai.com/api/docs/guides/deployment-checklist.md, "Set up `text.verbosity`": "`text.verbosity` is the
  main lever for balancing brevity against completeness", with the example `model: "gpt-6.2-astra", text: {
verbosity: "low" }`.
- developers.openai.com/api/reference/resources/responses/methods/create.md: "`verbosity: optional "low" or "medium"
or "high" or null (default: "medium")`".

Change: `supportsVerbosity: true` on the seven GPT-6 entries of `openAiNativeModels` (`gpt-6.2-astra`, `gpt-6.2-sol`,
`gpt-6-astra`, `gpt-6-sol`, `gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6-luna`). The settings show the Verbosity select and
`responsesApiVerbosity` sends it on both request paths; no handler change.

Test: `openai-native.spec.ts`, "a GPT-6 model with verbosity and no older-model cache retention" (both request
paths, `gpt-6.2-sol` sends `text: { verbosity: "low" }`).

## 2. Extended prompt cache retention

Docs (developers.openai.com/api/docs/guides/prompt-caching.md):

- Earlier models: "Use `prompt_cache_retention` ... `24h`: Extended retention typically keeps entries available for
  around 30 minutes and can retain them for up to 24 hours."
- "\* Extended retention is supported by `gpt-5.5`, `gpt-5.5-pro`, `gpt-5.4`, `gpt-5.2`, `gpt-5.1-codex-max`,
  `gpt-5.1`, `gpt-5.1-codex`, `gpt-5.1-codex-mini`, `gpt-5.1-chat-latest`, `gpt-5`, `gpt-5-codex`, and `gpt-4.1`."
- Summary table, "Cache write charge": "No additional cache-write charge" for GPT-5.5 and for the other earlier
  models.
- GPT-5.6 and later: "In the Responses API, set `prompt_cache_options.ttl` to choose the minimum cache lifetime":
  `"30m"` (default) at "1.25× the uncached input-token rate", `"12h"` at "2.5× the uncached input-token rate".

API reference (`responses/methods/create.md`): "`prompt_cache_retention` ... Deprecated. Use
`prompt_cache_options.ttl` instead." and "`prompt_cache_options` ... Supported for `gpt-5.6` and later models." So the
older parameter stays the only retention control for the models before GPT-5.6.

Change (older models, no extra charge):

- `promptCacheRetention: "24h"` added to `gpt-5.5`, `gpt-5.5-pro`, `gpt-5.4`, `gpt-5` and `gpt-4.1`
  (`gpt-5.2` and `gpt-5.1` had it). Removed from `gpt-5.3-codex`, which the list does not name.
- `responsesApiPromptCache(info)` in `responses-api/request.ts` turns the catalog field into the body field; both
  Native request paths use it instead of the removed `getPromptCacheRetention`. The old extra `supportsPromptCache`
  check is gone, so the catalog field alone decides (GPT-5.5 Pro is listed for retention but gives no cached-input
  discount, `supportsPromptCache: false`).
- Codex is unchanged: the Codex backend takes no `prompt_cache_retention` (comment in `openai-codex.ts`).
- GPT-5.6 and GPT-6 keep the default 30-minute lifetime (owner's choice): `"12h"` would bill every turn's new
  tokens at 2.5x input instead of 1.25x, so no `prompt_cache_options` is sent.
- Only the OpenAI provider sends a retention field. OpenAI Compatible (custom base URL, vLLM and the like) never
  reads `promptCacheRetention`.

Tests: `openai-native.spec.ts` request-settings table (both paths): `gpt-5.1`, `gpt-5`, `gpt-5.4` and `gpt-4.1` send
`prompt_cache_retention: "24h"`; `gpt-4.1-mini` and `gpt-6.2-sol` do not. Two Native request-body snapshots of
`responses-api-characterization.spec.ts` gained the field.

Catalog cache-write prices checked against the model pages: every GPT-5.6 and GPT-6 entry has `cacheWritesPrice` =
1.25x input, the documented 30-minute rate that applies while no `ttl` is sent (for example gpt-6.2-astra: "Cache
writes | $10", input $8). No price was wrong.

## 4. Codex default verbosity `low`

Docs: openai/codex `codex-rs/models-manager/models.json` lists `"support_verbosity": true` and
`"default_verbosity": "low"` for every listed model (gpt-6.2-sol, gpt-6.2-astra, gpt-6-astra, gpt-6.1-sol,
gpt-6.1-terra, gpt-6-sol, gpt-6-luna, gpt-5.6-sol, gpt-5.6-terra, gpt-5.6-luna, gpt-5.5).

Change: a catalog field `defaultVerbosity` (`ModelInfo`, mirrors Codex's `default_verbosity`), set to `"low"` in the
shared Codex model info. `effectiveVerbosity(info, chosen)` in `packages/types/src/model.ts` gives the user's level,
else the model default, else the API default `medium`; `responsesApiVerbosity` (request) and `Verbosity.tsx`
(settings select) both use it, so the select shows what is sent.

Test: `openai-codex.spec.ts`, "sends %s the text verbosity": `gpt-5.6-sol` without a choice sends `low`, `gpt-6.2-sol`
with `high` sends `high`. The three Codex request-body snapshots changed from `medium` to `low`.

## vLLM prefix-cache retention

Docs: docs.vllm.ai/en/latest/features/automatic_prefix_caching.html: "Set `enable_prefix_caching=True` in vLLM engine
to enable APC"; docs.vllm.ai/en/latest/design/prefix_caching.html: "Eviction (LRU) ... When the head block (least
recently used block) of the free queue is cached, we have to evict the block". The only per-request field is
`cache_salt`, which isolates reuse ("only requests with the same salt can reuse cached KV blocks"), not a lifetime.
No request parameter controls retention, so nothing changes for vLLM.

## 5. OpenRouter adaptive Claude: no effort select with the thinking toggle off

Owner's choice after the docs check below: with the toggle off the request carries no `reasoning`, so the effort
select is hidden instead of offering a level that is not sent.

Docs (for the record; they offer an effort form without `reasoning`, which the owner chose not to use):

- openrouter.ai/docs/api/reference/parameters.md: "`verbosity` ... enum (low, medium, high, xhigh, max) ... For
  Anthropic models, this parameter maps to `output_config.effort`."
- openrouter.ai/docs/cookbook/evaluate-and-optimize/model-migrations/claude-5-5.md: Opus 5.5 and Sonnet 5.5 are
  "registered as mandatory-reasoning, so `reasoning: {"enabled": false}` ... return a 400"; Haiku 5.5 "No reasoning
  setting means adaptive thinking at `medium`". With the toggle off these models still think, at their default effort.

Change: a capability field `effortRequiresReasoning` (`ModelInfo`), set by `parseOpenRouterModel` on the adaptive
Claude ids (the existing branch that copies the Claude effort levels) and on `openRouterDefaultModelInfo`.
`ThinkingBudget.tsx` shows the Claude effort select only when the model lacks the field or the toggle is on; no
provider or model id is checked in the webview. Anthropic, Vertex and Bedrock Claude keep the select with thinking
off, because they send the effort without thinking.

Tests: `ThinkingBudget.spec.tsx`, "OpenRouter Claude with thinking %s shows the select" (off: hidden, on: shown, with
`openRouterDefaultModelInfo`); `fetchers/__tests__/openrouter.spec.ts` asserts the field on every adaptive id.

## 6. GPT-6.2 system prompt as the first `developer` message

Branch `fix/gpt-6-2-system-prompt-in-input`.

Docs (developers.openai.com/api/docs/guides/prompt-caching.md, fetched 2026-11-29):

- "Models starting with GPT-6.2, including Astra and Sol, append these instructions after `input`, beyond eligible
  cache breakpoints."
- "OpenAI bills those instruction tokens at the uncached input-token rate on every request, even if you repeat
  identical instructions. To make reusable instructions eligible for caching, put them in a `developer` message at the
  beginning of `input`."
- Under the summary table: "In the Responses API, models starting with GPT-6.2 append top-level `instructions` after
  `input` and bill those tokens at the uncached input rate, even on a cache hit. Put reusable instructions in the
  first `developer` message in `input`."

The rule is for the Responses API and names GPT-6.2 (Astra, Sol); earlier models are not named. In
`openAiNativeModels` that is `gpt-6.2-astra` and `gpt-6.2-sol`.

Codex: the Codex CLI sends no `instructions` at all. openai/codex #51156 (2026-10-05), "Send base instructions as
Responses input messages": "Move base instructions from the top-level `instructions` field into a prefixed
`developer` message in `input` for standard Responses requests ... Remove the field from HTTP and WebSocket request
types". On main (0c28cdec2, 2026-11-29) `ResponsesApiRequest` in `codex-rs/codex-api/src/common.rs` has no
`instructions` field, and `build_responses_request` in `codex-rs/core/src/client.rs` prepends a `developer` message
with an `input_text` block for every model, only when the base instructions are not empty.

Change:

- Catalog field `systemPromptAsDeveloperMessage` (`ModelInfo`), set on `gpt-6.2-astra` and `gpt-6.2-sol` of
  `openAiNativeModels` and on the shared Codex model info (every Codex model).
- `buildResponsesApiRequestBody` (`responses-api/request.ts`) is the one place that reads it: with the field the
  system prompt becomes `{ role: "developer", content: [{ type: "input_text", text }] }` at the start of `input` and
  `instructions` is left out (an empty system prompt, the Codex one-shot completion, adds no message, as in the Codex
  CLI); without it the body keeps `instructions`. The builder takes `info` and `systemPrompt` instead of
  `instructions`.
- The Native one-shot completion sends no system prompt and is unchanged. xAI builds its own body against xAI's API,
  which these docs do not cover, and is unchanged.

Tests:

- `openai-native.spec.ts`, "places the system prompt of %s": `gpt-6.2-sol` gets the developer message first and no
  `instructions`; `gpt-6.1-sol` keeps `instructions` and only the user message.
- `openai-codex.spec.ts`, "sends a streaming request and joins the text deltas": the completion without a system
  prompt has only the user message and no `instructions`.
- The three Codex request-body snapshots of `responses-api-characterization.spec.ts` moved the prompt from
  `instructions` to the first input message.
- Mutations: the builder ignoring the field turns the Native case red; dropping the empty-prompt check turns the Codex
  completion test red.
