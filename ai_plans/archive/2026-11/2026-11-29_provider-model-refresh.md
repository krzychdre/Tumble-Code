# Provider model/cost refresh - 2026-11-29

**Status:** done, branch `chore/provider-model-refresh-2026-11-29`.
**Related plans:** `ai_plans/2026-11-18_provider-model-refresh.md`, `ai_plans/2026-11-13_provider-model-refresh.md`.
**Touched:** catalogs in `packages/types/src/providers/` (anthropic, bedrock, claude, gemini, lite-llm, mistral,
openai, openai-codex, openrouter, vertex, xai, zai), `provider-config/configs.ts`, `provider-descriptors.ts`,
`provider-model-selection.ts`, `provider-profile.ts`; handlers `anthropic.ts`, `anthropic-vertex.ts`, `bedrock.ts`,
`bedrock/request.ts`, `fetchers/openrouter.ts`, `mistral.ts`, `xai.ts`; webview `Bedrock.tsx`, `Vertex.tsx`,
`useSelectedModel.ts`, 18 locale `settings.json` files; specs, fixtures and snapshots that pinned changed ids.

Conventions as in the earlier rounds: a model the vendor no longer serves is deleted; an announced shutdown gets
`deprecated: true` with date and replacement in the description; a retired id the vendor still serves by redirect
gets the redirect target's info and `deprecated`; standard prices, launch promotions only in descriptions. Each
vendor's whole model list and whole deprecation page was diffed against the table. Owner decision for this round:
Claude Sonnet 4.5 is deleted from every table, regardless of each platform's own retirement date.

## Anthropic and OpenRouter

- Deleted `claude-sonnet-4-5` (Anthropic retires it 2026-11-30) from `claudeModels`, the Anthropic table and every
  OpenRouter set. `claude-opus-4-5-20251101` deprecated on the Anthropic table (shutdown 2027-01-22, use Opus 5.5).
  No new Claude model; default `claude-opus-5-5` unchanged.
- Anthropic retired the 1M beta (`context-1m-2025-08-07`) for Sonnet 4.5 and 4 on 2026-04-30, and models with a 1M
  window get it natively. With Sonnet 4.5 gone, `ANTHROPIC_1M_CONTEXT_MODEL_IDS` was empty, so the
  `anthropicBeta1MContext` setting, its checkbox, the beta header and its strings are removed. Dead `claude.ts`
  pieces (`sonnet-4` record, `SONNET_4_1M_CONTEXT_TIER`, `oneMillionContextIds`) removed with it.
- OpenRouter: `anthropic/claude-opus-4.7`, `-4.8`, `-4.1` joined the prompt-caching and reasoning-budget sets (they
  went out without cache breakpoints); `~anthropic/claude-*-latest` aliases added; Opus 4.7, 4.8 and the aliases use
  the adaptive-thinking contract (map renamed `adaptiveThinkingAnthropicIds`). Ids OpenRouter no longer serves
  removed (`anthropic/claude-sonnet-4`, `-opus-4`, eight old `google/gemini-*`). Required reasoning for OpenAI ids
  now comes from `requiredReasoningEffort` in `openAiNativeModels` instead of a hardcoded list, which covers
  `gpt-6.2-sol`, `gpt-6.2-astra` and `gpt-6.1-sol`.

## OpenAI native and Codex

- `gpt-5.6-sol` standard price $5/$30 (cache $0.50, write $6.25); the $4/$20 promotion ends 2026-11-30 and stays in
  the description. Long-context (>272K) cache prices double for GPT-5.6, 5.5 and 5.4; `gpt-5.5-pro` gains its
  long-context tier. `gpt-6.1-sol` drops `none` and requires reasoning. `gpt-5.2` is not deprecated on the API
  (the flag came from Codex). `gpt-5.3-codex` description carries its 2027-04-01 shutdown; its priority tier is gone.
- Codex: `gpt-6-sol` added; `gpt-6.1-terra` 500K window, the GPT-6 Astra/Luna and 5.6 family 272K (reserve 20%),
  per Codex's bundled `models.json`. Every Codex entry drops `none`, which the handler never sent anyway.
  Default `gpt-6.2-sol` unchanged on both.
- Copilot (VS Code LM): no change, GitHub still publishes no per-model limits.

## Bedrock

- Deleted: Sonnet 4 (EOL 2026-10-14), Sonnet 4.5 (owner), `anthropic.claude-mythos-5` (bedrock-mantle only, the
  handler calls bedrock-runtime). Opus 4.5 deprecated (EOL 2027-05-23).
- Sonnet 4.6 on Bedrock: 64K output (AWS model card), overridden only in `bedrock.ts`. Prompt-cache minimum tokens
  per model from AWS's table (512 / 1,024 / 4,096). Nova Pro, Lite, Micro max output 10K.
- Added the newest tool-capable Converse model per family with published limits and prices: `openai.gpt-6.2-sol`,
  `openai.gpt-6.2-astra`, `xai.grok-4.7` (cross-region only, added to the global-inference list),
  `mistral.mistral-large-3-675b-instruct`, `nvidia.nemotron-super-3-120b`, `qwen.qwen3-235b-a22b-2507-v1:0`.
  Implicit caching only for GPT-6.2 and Grok, so `supportsPromptCache: false` with cache prices kept.
- Service tiers list corrected (Nova Lite and Nova Pro latency-optimized out; MiniMax M2, Kimi K2 Thinking,
  Mistral Large 3, Nemotron, Qwen3 235B in).
- Stand-ins: unknown id or imported ARN uses Haiku 4.5 (no effort levels, keeps temperature, the shape the old
  Sonnet 4.5 stand-in had); the prompt router uses Sonnet 4.6.
- `buildInferenceConfig` omits temperature for any model with `supportsTemperature: false` (GPT-6.2), not only
  adaptive-thinking Claude.
- No Bedrock model takes the 1M beta any more (Sonnet 4 is gone, 4.6+ are 1M natively), so `awsBedrock1MContext`
  is removed with its checkbox, handler branch and strings.

## Gemini and Vertex

- Added `gemini-4-neon` (Gemini and Vertex): 1M context, 64K output, $3/$15, cache $0.15, thinking low..xhigh,
  default high. Default `gemini-4-carbon` unchanged.
- Gemini API: `gemini-3.7-flash` and `gemini-3.5-flash` back as deprecated redirect records (routed to 3.8 and 3.6
  Flash); `gemini-2.5-pro` and `gemini-2.5-flash` carry their 2026-12-01 redirect targets' info (3.8 Flash and
  3.5 Flash-Lite), thinking levels instead of a budget.
- Vertex: `gemini-3.6-flash` added deprecated (shutdown 2027-01-28), `gemini-3.7-flash` flagged. Claude: deleted
  Sonnet 4.5, Sonnet 4, Opus 4, Opus 4.1 (no longer on Google's pages); Opus 4.5 deprecated (2027-01-22);
  unknown-Claude stand-in is Haiku 4.5. Sonnet 4.6 and Opus 4.6 are 1M natively at one price, so
  `vertex1MContext` is removed with its checkbox, beta header and strings.

## xAI, Mistral, DeepSeek

- xAI: deleted `grok-build-0.1` (end of life 2026-11-19) and `grok-code-fast-1` (redirected to it); `grok-3-mini`
  deprecated (no longer in xAI's pricing, no retirement notice). Reasoning levels per xAI's reasoning page for
  Grok 4.7, 4.6, 4.5 and 4.3. Handler fix: the Responses API body sent `reasoning: { reasoning_effort }`; xAI
  documents `reasoning: { effort }`.
- Mistral: `mistral-large-latest` points at Large 4 (1M, $0.7/$2.1), which gains reasoning levels low..high; the
  handler now sends `reasoningEffort` for models that list levels (closes the open item of 2026-11-18).
- DeepSeek: no change.

## Moonshot, MiniMax, Qwen, Z.ai, local

- Z.ai: `glm-5.3-flash`, `-flashx`, `-flashx-legal` gain the GLM-5.3 reasoning fields (thinking cannot be disabled
  on them). GLM-5.4 not added: Coding Plan only, no API price.
- LiteLLM stand-in prices follow Sonnet 5.5 ($2/$10/$2.50/$0.10).
- Moonshot, MiniMax, Qwen Code catalogs match their sources.

## Settings migration

The provider config schemas are strict, so `anthropicBeta1MContext`, `vertex1MContext` and `awsBedrock1MContext`
were appended to `REMOVED_PROVIDER_SETTINGS_KEYS`; `migrateRemovedProviderSettings` drops them from stored
profiles and the global-state copy. The migration spec covers all three.

## Tests

- `packages/types` whole package: 49 files, 786 tests pass; the two schema snapshots re-recorded once after all
  removals (only the three keys left them).
- `src`, `webview-ui`, `apps/cli`: vitest `--changed origin/main` runs pass, apart from the tree-sitter real-WASM
  specs, which need a built `src/dist` that a fresh worktree lacks. LiteLLM chat-completions snapshots re-recorded
  for the new stand-in prices (cost values only).
- Agents' mutation checks: reverting the xAI and Mistral handler fixes turned 7 tests red; reverting the Bedrock
  temperature condition turned 2 red.
- `pnpm check-types` and `pnpm knip` pass.

## Open items

- Qwen Code provider: it signs in through the Qwen OAuth free tier, discontinued 2026-04-15, so it most likely
  cannot authenticate. Remove it, or move it to the Coding Plan API key endpoint.
- MiniMax handler never sends `output_config.effort` or adaptive thinking, so M3 never thinks.
- Bedrock: GLM 5.3 (no price), Kimi K3 and K3.1 (no output limit), Nova 2 Pro and Premier (no model cards) not
  added; `anthropic.claude-opus-4-20250514-v1:0` has no model card any more but still a price.
- Gemini: `gemini-flash-latest` aliases still carry 2.5 Flash prices (no current Google statement);
  `gemini-3.1-flash-lite` earliest shutdown 2027-05-07 not flagged; Vertex cache write prices start 2027-01-12.
- OpenAI: `gpt-5.2-pro` not added; Fast (priority) tiers missing for GPT-6 and 5.6.
- Mistral: every entry has `maxTokens` 8192 (vendor publishes none), which may cut Large 4's reasoning answers.
- OpenRouter `:batch` variants show in the model picker.
