# Owner decisions 6, 7 and 13 of the 2026-11-29 provider audits - 2026-11-29

**Status:** done, branch `fix/local-compat-gemini-decisions`.
**Related plans:** `ai_plans/2026-11-29_provider-audit-openai-family.md` ("Decisions left to the owner" 6 and 7),
`ai_plans/2026-11-29_provider-audit-anthropic-google.md` (the Gemini default level rows and the open decision
"Gemini default levels that differ from the vendor's").
**Touched:** `src/api/providers/native-ollama.ts`, `src/api/providers/fetchers/ollama.ts`,
`src/api/providers/fetchers/litellm.ts`, `src/api/providers/lite-llm.ts`, `src/api/providers/moonshot.ts`,
`src/api/providers/base-openai-compatible-provider.ts` (return type of `getSamplingParams` only),
`src/api/providers/zai.ts`, `packages/types/src/providers/zai.ts`, `src/api/providers/xai.ts`,
`src/api/transform/model-params.ts` (`defaultTemperature` may be undefined), `src/api/transform/reasoning.ts` and `src/api/providers/gemini.ts` (Gemini budget path removed), `packages/types/src/providers/gemini.ts`,
`packages/types/src/model.ts` (`isReasoningEffortExtended`, the level guard both fetchers use), their specs and
fixtures.

Every vendor line below was fetched on 2026-11-29.

## 6a. Ollama: read `message.thinking`, send `think`

Docs (https://docs.ollama.com/capabilities/thinking.md):

- "Use `/api/show` to discover the values a model supports and the value Ollama uses by default ... The response
  includes a top-level `thinking` object: `{ "thinking": { "values": ["low", "medium", "high"], "default": "medium" } }`"
- "`values` can contain booleans (`true` or `false`) for on/off controls. It can also contain model-defined strings for
  named levels. `default` is used when `think` is not set. `values: [false]` means the model does not support
  thinking. If `thinking` is omitted, the model has no thinking metadata."
- "Set the `think` field on a chat or generate request: `true`: request thinking output. `false`: request no thinking
  output. ... `null`: use the model default. A string: select a supported level from `thinking.values`. Use the exact
  value from `/api/show`. Numbers are not supported."
- "Chat returns `message.thinking` and `message.content`."

API reference (https://docs.ollama.com/api/chat.md): streamed `message.thinking` is "Partial thinking text when `think`
is enabled"; the request `ChatMessage` lists only `role`, `content`, `images`, `tool_calls`, so thinking is not sent
back in the history. https://docs.ollama.com/api-reference/show-model-details.md: `Thinking` has required `values` and
`default`; "Models without thinking metadata omit this field."

Today: `/api/show`'s `thinking` is ignored, `think` is never sent, and the stream reads only `message.content`, so a
thinking model's reasoning (which arrives in `message.thinking` by default) is dropped.

Change:

- `parseOllamaModel` maps `thinking` to the catalog fields the settings UI already reads: string values that are one
  of our effort levels become `supportsReasoningEffort` (with `"disable"` first when `false` is a value) and a string
  `default` among them becomes `reasoningEffort`; a model with only `true` and `false` gets the on/off toggle
  (`supportsReasoningBinary`). Strings outside our level set are not offered (they cannot be stored in the profile).
- `NativeOllamaHandler` sends `think` on both the streamed and the one-shot request: the chosen level (through the
  shared `shouldUseReasoningEffort`), `false` when the user turned reasoning off and the model lists `"disable"`, the
  checkbox value for an on/off model, and nothing otherwise (the model default). The duplicated option building of the
  two request paths becomes one helper.
- The stream yields `message.thinking` as a reasoning chunk. The `<think>` tag matcher stays for models that write
  their thoughts into `content`.

Tests: `fetchers/__tests__/ollama.test.ts` (levels, toggle, `[false]`, no metadata, unknown level names);
`ollama-wire-characterization.spec.ts`, against the real `ollama` client with only `fetch` faked: `think` per model
metadata and setting on both request paths (the info comes from the real `parseOllamaModel`), and `message.thinking`
becomes a reasoning chunk.

## 6b. LiteLLM: reasoning capabilities from `/v1/model/info`

Docs (https://docs.litellm.ai/docs/reasoning_content):

- "Define models that support reasoning in your config.yaml. You can optionally add `supports_reasoning: True` to the
  model_info if LiteLLM does not automatically detect it for your custom model."
- "List the levels a deployment accepts in `reasoning_effort_levels` under its `model_info`, and the proxy sends a
  declared level in place of any level the deployment does not accept. This applies on `/v1/chat/completions`
  (streaming included) ... for every provider."
- "`{"effort": "none"}` turns thinking off entirely"; LiteLLM "will standardize the `reasoning_content` in the
  response", which `streamChatCompletion` already reads.

https://docs.litellm.ai/docs/proxy/model_management: "`GET /model/info` Returns the full model list ... `model_info`
fields ... pass straight through to `GET /model/info` alongside the mapped cost and context data."

Today: the fetcher reads no reasoning field and the handler never sends `reasoning_effort`.

Change: `getLiteLLMModels` sets `supportsReasoningEffort` to the declared `reasoning_effort_levels` (our level names
only) when `supports_reasoning` is true, or to `true` (the standard low, medium, high select with "None") when no
levels are declared. The handler adds `reasoning_effort` through the shared `getModelParams` reasoning rule on both
request paths. Fields seen only in LiteLLM's source and model map (`default_reasoning_effort`, `thinking_always_on`,
`supports_*_reasoning_effort`) are not documented and are not read.

Tests: `fetchers/__tests__/litellm.spec.ts` (levels, no levels, not a reasoning model); `lite-llm.spec.ts` (effort
sent when chosen, omitted for "disable" and for a model without the capability, one-shot path).

## 7a. Moonshot: `max_completion_tokens`

Docs (https://platform.kimi.ai/docs/api/chat.md, request schema): "`max_tokens`: deprecated: true, Deprecated, please
refer to `max_completion_tokens`" and "`max_completion_tokens`: The maximum number of tokens to generate for the chat
completion."

Change: `MoonshotHandler` sends `max_completion_tokens` on the streamed and the one-shot request.

Tests: `moonshot-wire.spec.ts` expects `max_completion_tokens` and no `max_tokens`.

## 7b. Z.ai: no `reasoning_effort` before GLM-5.2

Docs (https://docs.z.ai/guides/capabilities/thinking.md): "`thinking.type`: Controls the deep thinking mode. `enabled`
(default) ... `disabled`: Disable deep thinking" and "`reasoning_effort`: Controls the degree of reasoning within the
thought chain, and is only supported by `GLM-5.2` and above."

Today: GLM-4.7, GLM-5, GLM-5.1, GLM-5-Turbo and GLM-5V-Turbo list `["disable", "medium"]` and send
`reasoning_effort: "medium"`, a field these models do not read.

Change: these five entries carry the thinking toggle (`supportsReasoningBinary`) instead of an effort list, the
convention Qwen Code already uses for models switched by a thinking flag alone. `ZAiHandler` sends `thinking: enabled`
(with `clear_thinking: false` for preserved reasoning) when the toggle is on, `thinking: disabled` when it is off, and
no `reasoning_effort`. A profile that never set the toggle sends no `thinking`, so the documented default (`enabled`)
applies; a profile that used the old select already stores `enableReasoningEffort` (`true` for Medium, `false` for
None) and keeps its choice.

Tests: `zai.spec.ts` cases for the toggle on, off, never set and with a stale effort on GLM-5.1; the GLM-5.2 and
GLM-5.3 effort cases stay. The frozen mainland fixture (`zai-mainland-models.json`) carries the toggle for the same
five entries.

## 7c. xAI: temperature only when the user sets one

Docs (https://docs.x.ai/developers/model-capabilities/text/best-practices.md, Sampling parameters): "Set `temperature`
to 0.7 and `top_p` to 0.95, and don't deviate far from these values" and "Omitting a field uses the model's default
for that field." Responses API reference (https://docs.x.ai/developers/rest-api-reference/inference/responses.md):
the response's `temperature` is "Sampling temperature echoed from the request, or the model's default when the
request omits it."

Today: `temperature: 0` unless the user set one, far from the recommended value.

Change: nothing is sent unless the user set a temperature (the docs allow omitting it, and the model default is the
documented behavior). `getModelParams` takes `defaultTemperature: undefined` for that.

Tests: the xAI request bodies of `responses-api-characterization.spec.ts` lose `temperature: 0` (three snapshots);
the case with a user temperature keeps it.

## 13. Gemini default thinking levels

Docs (https://ai.google.dev/gemini-api/docs/thinking, "Controlling thinking" table, Default Thinking / Levels
Supported):

| Model                  | Google's default | Our default before | Levels (Google)            |
| ---------------------- | ---------------- | ------------------ | -------------------------- |
| gemini-3.5-flash-lite  | On (minimal)     | medium             | minimal, low, medium, high |
| gemini-3.1-flash-lite  | On (minimal)     | medium             | minimal, low, medium, high |
| gemini-3.1-pro-preview | On (high)        | low                | low, medium, high          |
| gemini-3-flash-preview | On (high)        | medium             | minimal, low, medium, high |
| gemini-2.5-flash       | On               | medium             | low, medium, high          |
| gemini-2.5-pro         | On               | medium             | low, medium, high          |

Gemini 4, 3.8 Flash and 3.6 Flash already match. The thinking page documents only `thinking_level`; the changelog
says for the move to 3.5 Flash-Lite: "Breaking API changes include ... `thinking_level` replacing `thinking_budget`".

Aliases: the models page says a `latest` alias "Points to the latest release for a specific model variation ... A
2-week notice will be provided through email before the version behind latest is changed." The only documented
switch (changelog, January 21, 2026): "`gemini-flash-latest` switched to `gemini-3-flash-preview`", which the
deprecations page lists as live ("No shutdown date announced"). For `gemini-flash-lite-latest` Google documents no
current target: its September 2025 target `gemini-2.5-flash-lite-preview-09-2025` was shut down on 2026-03-31.

Change:

- 3.5 Flash-Lite and 3.1 Flash-Lite default to `minimal`, 3.1 Pro preview (and its `customtools` variant) and 3 Flash
  preview to `high`. `gemini-2.5-flash` keeps `medium` as an explicit level: Google names none, and the 3.5 Flash-Lite
  default it would inherit (`minimal`) is not one of its levels. `gemini-2.5-pro` keeps the 3.8 Flash default
  (`medium`).
- `gemini-flash-latest` takes the `gemini-3-flash-preview` entry (thinking levels, default `high`, prices,
  temperature) instead of the 2.5 Flash token budget.
- `gemini-flash-lite-latest` drops the token budget for `thinking_level` with the levels every current Flash-Lite
  model takes (low, medium, high) and default `low` (no documented target, see above). Its prices are unchanged.
- 3.5 Flash-Lite, 3.6 Flash and 3.8 Flash (and the ids that spread them: 3.7 Flash, 3.5 Flash, 2.5 Pro, 2.5 Flash)
  get `supportsTemperature: false`, so no temperature is sent. https://ai.google.dev/gemini-api/docs/whats-new-gemini-3.6
  ("API changes"): "Starting with Gemini 3.6 Flash and Gemini 3.5 Flash-Lite, the following API changes apply to these
  models and all future Gemini model releases. Sampling parameter deprecation: `temperature`, `top_p`, and `top_k` are
  deprecated. The API ignores these parameters and returns an error in future model generations." and "**Remove these
  parameters from all requests.**"; the changelog's 2.5 Flash entry lists "removed sampling parameters" among the
  breaking changes of the move to 3.5 Flash-Lite; whats-new-gemini-3.8: "Remove deprecated sampling parameters
  (`temperature`, `top_p`, `top_k`)". Gemini 3.1 Flash-Lite, 3.1 Pro preview and 3 Flash preview predate the change
  and keep their temperature.
- The Vertex catalog spreads these entries, so Vertex Gemini follows (its own `gemini-3.5-flash` record is unchanged).
- With the two aliases moved, no Gemini or Vertex Gemini entry uses a token budget (`VertexHandler` serves only the
  Gemini family), so the legacy `thinkingBudget` branch of `getGeminiReasoning` and the budget-only use of
  `modelMaxTokens` in `GeminiHandler.generationConfig` are removed. The `gemini-2.5-pro` budget rule in
  `getModelParams` stays: OpenRouter still sends a budget for that id.

Tests: `gemini.spec.ts`: an unset level sends Google's default for each changed model and the two aliases send a
`thinkingLevel` (no budget). The Vertex request snapshots of `gemini-wire-characterization.spec.ts` (3.1 Pro preview)
and the Vertex stand-in for an unknown Gemini id (`vertex.spec.ts`) go from `low` to `high`. The temperature case
covers Gemini 4 Neon, 3.8 Flash, 3.6 Flash and 3.5 Flash-Lite; the completePrompt snapshot (a 2.5 id that spreads
them) loses `temperature: 1`.

## Checks

`pnpm check-types`; vitest with `--changed origin/main --maxWorkers=2` for `src`, `packages/types`, `webview-ui` and
`apps/cli`;
`pnpm knip 2>&1 | grep -v private_docs/`. No live request against the local model server.
