# OpenAI: stop sending `prompt_cache_retention` and the native `include`

**Status:** done on branch `fix/openai-drop-prompt-cache-retention` (worktree `/tmp/roo-wt-openai-1205`), from
`chore/provider-model-refresh-2026-12-05` at c50d89a8d.
**Related plans:** `ai_plans/2026-12-05_14-00_provider-model-refresh.md` (owner decisions: "OpenAI
`prompt_cache_retention` removal" as its own branch), `ai_plans/archive/2026-11/2026-11-29_openai-family-decisions.md`
(item 2 added the catalog flag this branch removes).
**Touched:** `packages/types/src/model.ts`, `packages/types/src/providers/openai.ts`,
`src/api/providers/responses-api/request.ts`, `openai-native.ts`, `openai-codex.ts`; specs `openai-native.spec.ts`,
`openai-codex.spec.ts`; snapshots of `responses-api-characterization.spec.ts`, `provider-schema-derivation.spec.ts`,
`provider-settings-arms.spec.ts`.

## Problem

### `prompt_cache_retention`

OpenAI Native sent `prompt_cache_retention: "24h"` for `gpt-5.5`, `gpt-5.5-pro`, `gpt-5.4`, `gpt-5.2`, `gpt-5.1`,
`gpt-5` and `gpt-4.1` (catalog field `promptCacheRetention`, turned into the body by `responsesApiPromptCache`).
The owner chose to stop sending the deprecated parameter.

Docs, fetched 2026-12-05:

- API reference, `responses/methods/create`: "`prompt_cache_retention` ("in_memory" or "24h" or null) ...
  Deprecated. Use `prompt_cache_options.ttl` instead." and "For `gpt-5.5`, `gpt-5.5-pro`, and future models, only
  `24h` is supported. For older models that support both `in_memory` and `24h`, the default depends on your
  organization's data retention policy: Organizations without ZDR enabled default to `24h`. Organizations with ZDR
  enabled default to `in_memory` when `prompt_cache_retention` is not specified."
- Prompt caching guide (`developers.openai.com/api/docs/guides/prompt-caching`), summary table, "Supported retention
  values": GPT-5.5 and GPT-5.5 Pro "`"24h"` only"; other earlier models "`"in_memory"` or `"24h"`". Same guide:
  "`prompt_cache_options` ... Supported for `gpt-5.6` and later models", so the older models have no replacement
  parameter.

Default without the parameter, per model:

| Model                                               | Without ZDR | With ZDR    |
| --------------------------------------------------- | ----------- | ----------- |
| `gpt-5.5`, `gpt-5.5-pro`                            | `24h`       | `24h`       |
| `gpt-5.4`, `gpt-5.2`, `gpt-5.1`, `gpt-5`, `gpt-4.1` | `24h`       | `in_memory` |

So nothing changes for an organization without Zero Data Retention. A ZDR organization on the five older models now
gets `in_memory` (the guide: "Entries typically remain active for around 5 to 10 minutes of inactivity, up to one
hour") instead of 24 hours. The guide still says "For earlier models, prefer setting `prompt_cache_retention` to
`"24h"` for extended retention when the model and your data-retention requirements allow it"; see Open items.

### `include: ["reasoning.encrypted_content"]`

Both OpenAI Native and Codex asked for the encrypted reasoning whenever an effort was sent. Our requests are
stateless (`store: false`).

- Reasoning guide (`developers.openai.com/api/docs/guides/reasoning`), "Preserve reasoning without stored
  responses": "When you create a response in stateless mode, reasoning items in the response's `output` array
  include an `encrypted_content` property by default. Stateless mode applies when `store` is `false` or when your
  organization uses Zero Data Retention (ZDR). The API still accepts the legacy `reasoning.encrypted_content` value in
  `include` for compatibility, but doesn't require it." Its example (`gpt-6.2-astra`, `store: false`) "returns
  encrypted reasoning content without specifying `include`". The statement names no model restriction.
- API reference, reasoning item `encrypted_content`: "This is populated by default for reasoning items returned by
  `POST /v1/responses` and WebSocket `response.create` requests."
- Codex: the Codex CLI (openai/codex main 64486281e, `codex-rs/core/src/client.rs`, `build_responses_request`)
  always sends `let mut include = vec!["reasoning.encrypted_content".to_string()];`. The Codex backend is not
  covered by the API docs, so Codex keeps it.

## Fix

- `promptCacheRetention` is gone from `modelInfoSchema` (`packages/types/src/model.ts`) and from the seven catalog
  entries (`packages/types/src/providers/openai.ts`, with its comment); `responsesApiPromptCache` and its two uses in
  `openai-native.ts` are gone. Nothing else read the field. A stored `openAiCustomModelInfo` that still carries it
  loses it on parse (`z.object` strips unknown keys).
- `responsesApiReasoning` (`responses-api/request.ts`) returns only `reasoning`. The builder takes a required
  `includeEncryptedReasoning`: Codex passes `true` (the body keeps `include` whenever an effort is sent, as before),
  Native passes `false`. The Native one-shot completion builds its own body from `responsesApiReasoning`, so it
  drops `include` too.
- Codex comment: the backend "may reject max_output_tokens"; the retention part went with the parameter.

No changeset: an organization without ZDR sees no difference, and the encrypted reasoning still arrives.

## Tests

- `openai-native.spec.ts`, "request settings" table (both request paths, `toEqual` on the whole settings): no case
  carries `include` or `prompt_cache_retention` any more, so their absence is asserted for `gpt-5.1`, `gpt-5`,
  `gpt-5.4`, `gpt-4.1`, `gpt-6.2-sol`.
- `openai-codex.spec.ts`, "sends a streaming request and joins the text deltas": the body has
  `include: ["reasoning.encrypted_content"]`.
- Snapshots: two Native request bodies of `responses-api-characterization.spec.ts` lost both fields (the Codex
  bodies are unchanged); the types schema snapshots lost `promptCacheRetention`.
- Mutations (each restored): Native passing `includeEncryptedReasoning: true` turned 3 red; Codex passing `false`
  turned 1 red; `responsesApiReasoning` adding `include` again turned 6 red (both Native paths); Native settings
  adding `prompt_cache_retention: "24h"` turned 7 red.

## Open items

- Owner: a ZDR organization on `gpt-5.4`, `gpt-5.2`, `gpt-5.1`, `gpt-5` or `gpt-4.1` loses the 24-hour retention it
  had (its default is `in_memory`). The parameter is deprecated but has no replacement on these models; keeping it
  for them would mean restoring the flag. `gpt-5`, `gpt-5-mini`, `gpt-5-nano` shut down on 2026-12-11 anyway.
