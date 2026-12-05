# Provider model/cost refresh - 2026-12-05

**Status:** done, branch `chore/provider-model-refresh-2026-12-05` (worktree `/tmp/roo-wt-refresh-1205`), from
`origin/main` at dd064afe5.
**Related plans:** `ai_plans/archive/2026-11/2026-11-29_provider-model-refresh.md` (conventions, open items),
`2026-11-18_provider-model-refresh.md`, `2026-11-13_provider-model-refresh.md`.

Conventions as in the earlier rounds: a model the vendor no longer serves is deleted; an announced shutdown gets
`deprecated: true` with date and replacement in the description; a retired id the vendor still serves by redirect gets
the redirect target's info and `deprecated`; standard prices, launch promotions only in descriptions; new models only
with published limits and prices. Each vendor's whole model list and deprecation page was diffed against our tables by
one research agent per group (Anthropic, OpenAI, Bedrock, Gemini, xAI/Mistral/DeepSeek, Moonshot/MiniMax/Qwen/Z.ai,
code-index embeddings), all pages fetched on 2026-12-05.

## Owner decisions (2026-12-05)

- Mistral default: `codestral-latest` (deprecated 2026-11-30, retires 2026-12-31) is replaced by `mistral-small-latest`.
- Defaults moved: MiniMax `MiniMax-M3` to `MiniMax-M4`; Z.ai `glm-5.3` to `glm-5.4` (international and mainland);
  Codex default reasoning effort follows Codex's own catalog (`low` where Codex says low).
- Deleted: Bedrock Titan Text Lite and Express, both Bedrock `latency-optimized` pseudo-ids, embedding
  `amazon.titan-embed-image-v1`. Deprecated: Vertex `claude-haiku-4-5@20251001` (Google card: shutdown 2027-02-28).
- Separate stacked branches, each with its own plan: Bedrock region-prefix table; OpenAI `prompt_cache_retention`
  removal; OpenAI `reasoning.mode: "pro"`; xAI reasoning replay; OpenRouter reasoning from `/api/v1/models`; Bedrock
  reasoning for non-Claude models; Gemini thought signatures on parallel tool calls; code-index embedding models
  (Ollama name matching, new models); `gemini-embedding-2`.

## This branch: catalog changes

### Anthropic, Vertex Claude, OpenRouter

- `vertex.ts` `claude-haiku-4-5@20251001`: `deprecated`, "Vertex AI shuts it down on 2027-02-28; use
  claude-haiku-5-5" (docs.cloud.google.com/gemini-enterprise-agent-platform/models/partner-models/claude/haiku-4-5:
  "Discontinuation date: February 28, 2027"). The unknown-Claude stand-in moves off the deprecated record.
- `anthropic-vertex.ts:77`: the `?? "us-east5"` fallback goes; `vertexRegion` is a required field
  (`provider-validation.ts:106`), and the newer Claude models are not served in `us-east5` anyway.
- OpenRouter no longer lists `google/gemini-2.5-pro` and `google/gemini-2.5-flash` (live `/api/v1/models`, 472 ids):
  removed from the caching and reasoning-budget sets. `OPEN_ROUTER_REQUIRED_REASONING_BUDGET_MODELS` held only
  `google/gemini-2.5-pro`, so it goes with its uses. `google/gemini-2.5-pro-preview` is still served and keeps its
  handling.
- `fetchers/openrouter.ts` output-limit overrides for Sonnet 4.6, Opus 4.5 and 4.6: OpenRouter now reports the same
  values, the overrides go.
- Not added: `anthropic/claude-mythos-5*` on OpenRouter (`/endpoints` returns `[]`, nothing serves them).

### Gemini and Vertex Gemini

- `gemini-4-argon` (Gemini API): `deprecated`; from 2026-12-15 requests route to `gemini-4-carbon` at the same rates
  (ai.google.dev/gemini-api/docs/deprecations). Vertex keeps it GA ("October 13, 2027 or later"), so the Vertex record
  overrides `deprecated` and the description.
- `gemini-4-carbon`, `gemini-4-argon`: launch-promotion text removed (ended 2026-11-30, prices unchanged).
- `gemini-3.1-flash-lite` (Gemini API): `deprecated`, shutdown 2027-05-07, use `gemini-3.5-flash-lite`. Vertex lists
  its normal "or later" GA date, so its record overrides.
- Vertex `gemini-3.7-flash`: thinking levels `low, medium, high` (default medium; "Explicitly setting thinking_level to
  MINIMAL will return an API validation error"), no temperature (released after 3.6 Flash).
- `gemini-flash-lite-latest`: cache read price 0.01 (2.5 Flash-Lite price page).
- `vertex.ts` stand-in comment: 3.1 Pro's default thinking level is `high`.

### OpenAI native, Codex, Copilot, OpenRouter fetcher

- Replacement named in the descriptions of `gpt-5`, `o3`, `gpt-5.1`, `gpt-5.3-codex`: `gpt-6.2-sol`
  (developers.openai.com/api/docs/deprecations). `gpt-5.6-sol` description loses the ended promotion.
- Added `gpt-5.2-pro`: 400K context, 128K output, $21/$168, no cached-input price, effort medium/high/xhigh, image input.
- Fast (the `priority` service tier) prices for GPT-6.2 Astra/Sol, GPT-6 Astra/Sol/Luna, GPT-6.1 Sol/Terra, GPT-5.6
  Sol/Terra/Luna; Flex prices where OpenAI publishes them (not GPT-6.2). `appliesToServiceTiers` follows. A response
  that reports `service_tier: "fast"` is counted as `priority`. The settings label "Priority" becomes "Fast" (OpenAI
  renamed it on 2026-07-30 and accepts both values; we keep sending `priority`).
- Codex: `gpt-5.6-sol` and `gpt-5.6-terra` deprecated (removed from the Codex picker 2026-12-02, automatic switch from
  2026-12-23; replacements `gpt-6.2-sol` and `gpt-6.1-terra`). Default reasoning effort per model from Codex's
  `models.json` `default_reasoning_level`. The never-read `credits` field of the usage payload goes.
- Copilot: doc comments name a current model; the static blacklist held only retired Claude 3.7 ids.
- OpenRouter: models whose `endpoints` lack chat completions (the `:batch` variants) are not listed.
- Left for the next round: `gpt-5`, `gpt-5-mini`, `gpt-5-nano`, `o3` shut down on 2026-12-11 (already deprecated).

### Bedrock

- Deleted: `anthropic.claude-opus-4-20250514-v1:0` (legacy, "Migrate to Claude Opus 4.1 before May 31, 2026"),
  `amazon.titan-text-lite-v1:0`, `amazon.titan-text-express-v1:0`, `amazon.nova-pro-latency-optimized-v1:0`,
  `meta.llama3-1-70b-instruct-latency-optimized-v1:0` (latency optimization is a request option, not a model id).
- Added `amazon.ergo-1.0` (1M context, 131,072 output, $1.00/$3.00, cache read $0.03, write $1.25, global inference,
  explicit caching on `system`) and `zai.glm-5.4` (1M, 128K, $1.40/$4.40, cache $0.26/$1.75, global, Priority/Flex).
- The id-pattern guesses for unknown models (`guessModelInfoFromId`, Claude 3.x patterns) go; unknown ids use the
  stand-in.

### Mistral, DeepSeek

- `codestral-latest`: `deprecated` (since 2026-11-30, retires 2026-12-31, no named replacement). Default
  `mistral-small-latest`. The `codestral-` endpoint routing stays until the model retires (open item).
- Added `zai-glm-5-4` (1M context, 128K output, $1.4 / cache $0.14 / $4.4, text only per the card record).
- DeepSeek `deepseek-flash`, `deepseek-v4-pro`: effort levels `disable, low, high, max` (vendor `supported_levels`
  low/high/max), no more medium-to-high and xhigh-to-max relabelling.

### MiniMax, Z.ai, Qwen Code

- Added `MiniMax-M4` (released 2026-12-03; 1M context, 131,072 output, $0.80/$3.10, cache read $0.05, write = input;
  always thinks, effort low..max default max; fixed temperature; images). Default `MiniMax-M4`.
- Added `glm-5.4` to Z.ai international ($1.4 / cache $0.26 / $4.4, 1M context, 131,072 output, images, forced thinking
  low/high/max default max) and mainland (8 / 2 / 28 CNY at 7.0). Default `glm-5.4` on both lines.
- Qwen Code (Token Plan): added `glm-5.4` (1,048,576 context, 131,072 output, text and image, both editions since
  2026-12-04); `qwen3.6-flash` takes `reasoning_effort` low/medium/xhigh plus off, default xhigh.

## Behaviour notes

- DeepSeek: a stored effort the model no longer lists is dropped by `getModelParams`, so the request carries no
  `reasoning_effort` and DeepSeek uses its default, high. A stored `medium` keeps meaning high; a stored `xhigh`
  (which used to be relabelled max) now means high. There is no per-provider value migration, and the global
  `REPLACED_PROVIDER_SETTINGS_VALUES` cannot map `xhigh` without breaking OpenAI.
- Mistral: with the default off Codestral, the settings form shows the Codestral URL only for a `codestral-` id.
  `zai-glm-5-4` lists no effort levels (Mistral publishes none), it carries `preserveReasoning` like the other
  reasoning-only third-party entries.
- Vertex: a profile without `vertexRegion` now fails at handler construction with the SDK's "No region was given"
  (the settings UI already requires the field; the CLI does not check it).
- Vertex stand-in: the catalog field `unknownModelInfoId` became `unknownModelInfo` (`provider-models.ts`), so a
  stand-in can be info that is not a table row; Bedrock and Moonshot pass their table records.
- Bedrock: unknown ids and custom ARNs get the stand-in with `BEDROCK_MAX_TOKENS`, the default context, no images and
  no prompt cache, then the user's overrides. Ids that matched the removed Claude 3.x patterns used to get 200K,
  images and caching. A prompt-router response with an unreadable model id now keeps the router pricing explicitly
  (it used to rely on a TypeError inside the guess).
- OpenRouter: `endpoints` is optional in the model schema, because gateways behind a custom `openRouterBaseUrl` may
  omit it; the chat-completions filter applies only when the field is present.
- Copilot: the doc-comment family example `gpt-6.2-sol` is not confirmed by GitHub, which publishes display names
  only. `src/package.nls*.json` still uses `gpt-5-mini` as the family example.

## Tests

- `pnpm turbo check-types` 11/11, `pnpm knip` clean.
- vitest `--changed origin/main`: packages/types 686, packages/core 125, webview-ui 2169, apps/cli 958 pass; src 7664
  pass, 14 fail, all in `extensionMap.realWasm.spec.ts`, which needs a built `src/dist` that a fresh worktree lacks.
- Mutations by the implementing agents (each restored): DeepSeek relabelling back (3 red), qwen3.6-flash back to a
  binary toggle (1), Mistral default back to Codestral (3), `fast` mapping removed (1), endpoint filter disabled (1),
  Vertex stand-in with effort (red), resolver ignoring `unknownModelInfo` (7), `us-east5` restored (red), Bedrock
  unknown-id limits dropped (red each), invalid-ARN throw removed (red), OpenRouter preview condition broken (red),
  `endpoints` required again (1).

## Open items

- `codestral-` routing, the `codestralBaseUrl` setting and its strings go after 2026-12-31.
- Delete OpenAI `gpt-5`, `gpt-5-mini`, `gpt-5-nano`, `o3` after 2026-12-11; Codex `gpt-5.6-sol`/`-terra` after
  2026-12-23.
- Bedrock: Kimi K3/K3.1 (no output limit), Nova 2 Pro/Premier (no model cards), `amazon.nova-2-lite-v1:0` priced at
  the geo rate while it is in the global list.
- Z.ai mainland `glm-4.5-x` is on no mainland page; `glm-4.5`, `-airx`, `glm-4.6` lost their prices there.
- xAI `grok-3-mini`: only an authenticated `/v1/models` call can tell whether it is served.
- Vertex cache-write prices from 2027-01-12; regional 10% premium outside `global` not modelled.
- No handling of Anthropic `stop_reason: "refusal"`.
