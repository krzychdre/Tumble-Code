# Provider model/cost refresh - 2026-12-21

**Status:** catalog refresh done on branch `chore/provider-model-refresh-2026-12-21` (worktree
`/tmp/roo-wt-refresh-1221`, from `origin/main` at 08d3c08f80). The owner's decisions on the findings are listed
below; each behaviour fix has its own branch and plan.
**Related plans:** `2026-12-05_14-00_provider-model-refresh.md` (conventions, previous open items),
`archive/2026-11/2026-11-29_provider-model-refresh.md`.

Conventions as in the earlier rounds: a model the vendor no longer serves is deleted; an announced shutdown gets
`deprecated: true` with date and replacement in the description; standard prices, promotions only in descriptions;
new models only with published limits and prices. One research agent per group (Claude, OpenAI/Codex/Copilot,
Bedrock, Gemini/Vertex, xAI/Mistral/DeepSeek, Moonshot/MiniMax/Qwen Code/Z.ai, routers and hardcoded ids, code-index
embeddings) diffed the vendor's whole model list, pricing and deprecation pages against our tables; all pages were
fetched on 2026-12-21.

Usage context: the self-hosted cloud telemetry (`LLM Completion`, one user, since 2026-09-11) shows only two providers
in use: `openai` (OpenAI Compatible, 94,548 completions) and `anthropic` (1,116).

## Catalog changes

### Claude (Anthropic, Vertex; shared records also reach Bedrock)

- All limits, prices, efforts and deprecation flags match. Descriptions of `sonnet-5`, `fable-5`, `fable-5-1` no longer
  call them the top of their tier: Anthropic marks them "Legacy" next to Sonnet 5.5 and Fable 5.2.

### OpenAI native, Codex

- Deleted `gpt-5`, `gpt-5-mini`, `gpt-5-nano`, `o3` (shut down 2026-12-11) and the now unused
  `OPENAI_PATCH_LIMIT_IMAGES`.
- Added `gpt-6.3-astra`: 1,050,000 context, 128,000 output, images, effort low..max default medium, $8 / cached $0.40 /
  cache write $10 / $40, long context above 272K at 2x input and cache and 1.5x output, Fast tier at $16 / $0.80 / $20 /
  $80, no Flex, no `pro` mode, system prompt as developer message.
- Codex: `gpt-6.3-astra` with the Codex 272K window and default effort `low`. `gpt-5.6-sol`/`-terra` stay deprecated
  (automatic switch from 2026-12-23).

### Bedrock

- `amazon.nova-2-lite-v1:0` priced at the Global rates ($0.30 / $2.50 / cache read $0.075); the header comment states
  the rule for every model with a Global profile.
- `zai.glm-5.4` takes images (model card: "Image - Yes").
- Added `openai.gpt-6.3-astra` (1,050,000 context, 130,000 output, same prices as the OpenAI API).
- Inference profiles: Opus 5.5 in-Region `ap-northeast-2`; Sonnet 5.5 in-Region `eu-west-2` and `jp.`; Haiku 5.5
  in-Region `eu-west-2` and `in.`.

### Gemini, Vertex Gemini

- Added `gemini-helium` (GA 2026-12-18) to both tables: 1,048,576 context, 65,536 output, images, no temperature,
  thinking minimal..xhigh default high, $1.50 / $7.50 / cache read $0.075.

### xAI, Mistral, DeepSeek

- xAI: doc links moved to `docs.grok.com`; the comment about undated `grok-4.20` corrected (it is an alias).
- Mistral: `zai-glm-5-4` cache read 0.14 to 0.18 (listed price, not the 10% rule); `mistral-medium-latest` names
  `mistral-large-latest` as replacement; added `mistral-5-flash` and `mistral-5-nano` (public preview since
  2026-12-17, 1M context, 256K output, images; reasoning levels low/high/max taken from Mistral's Hugging Face cards,
  the hosted API docs do not list them yet).
- DeepSeek: `deepseek-flash` now served by V4.1-Flash-1214, prices unchanged.

### MiniMax, Qwen Code, Moonshot, Z.ai

- MiniMax: added `MiniMax-M4-Highspeed` ($1.60 / $6.20 / cache $0.10, pay-as-you-go only) and `DeepSeek-Flash`
  (V4.1 Flash served by MiniMax, peak prices $0.30 / $1.20 / $0.006).
- Qwen Code: added `deepseek-v4.1-flash-1214` (1M context, 65,536 output, images, hybrid thinking).
- Moonshot and Z.ai: unchanged, all values match.

### Routers and hardcoded ids

- OpenRouter: `openRouterDefaultModelInfo` effort default `high` and `requiredReasoningEffort` (live record:
  `mandatory: true, default_effort: "high"`); removed handling for ids no longer served: `google/gemini-2.5-pro-preview`
  (empty `/endpoints`, expires 2026-12-28), `openrouter/horizon-alpha`/`-beta`, `openai/o1-pro`,
  `perplexity/sonar-reasoning`.
- LiteLLM: `isGeminiModel` matches `gemini-helium` (a Gemini 4 model without a version number), so it gets thought
  signatures.
- `src/package.nls*.json` Copilot family example `gpt-5-mini` to `gpt-6.2-sol`; CLI README and comments `gpt-5` and
  `gpt-5.6-sol` to `gpt-6.2-sol`.
- e2e: `openai/gpt-4.1` (shutdown 2027-01-14) to `openai/gpt-6-luna`, OpenAI's named replacement. It is a reasoning
  model, so e2e runs may be slower.

### Code-index embeddings

- Ollama: added `embeddinggemma-2` and its sizes (768 dimensions, the EmbeddingGemma code-retrieval prefixes). Every
  other embedding model is still served.

## Tests

- Touched specs per group run by the agents (all green); `claude-model-tables` fixture gained `openai.gpt-6.3-astra`.
- Mutation: LiteLLM Helium match disabled makes the new `gemini/gemini-helium` case red; `embeddinggemma-2:270m`
  entry removed makes its case red.
- Coordinator gates: `pnpm check-types`, `knip`, vitest `--changed origin/main` in packages/types, packages/core,
  apps/cli, webview-ui, src.

## Owner decisions (2026-12-21)

- Every active provider stays, Qwen Code (Token Plan), Moonshot, MiniMax and Z.ai included.
- OpenAI Codex moves to OpenAI's documented sign-in flow for open-source clients (own branch and plan).
- Own branches for: GLM 5.4 forced thinking (OpenAI Compatible) with the Bedrock GLM 5.4 effort name; LiteLLM
  temperature and `max_completion_tokens`; the Z.ai Coding Plan model list; Bedrock reasoning effort for Grok 4.7 and
  Nemotron 3 Super.

## Findings behind the decisions

Provider level:

- Qwen Code (Token Plan): Alibaba's usage policy allows "interactive use only within coding tools and agent tools such
  as Claude Code, Grok Build, Qwen Code, Qoder and OpenClaw", with key bans as the sanction; Tumble is not named. Never
  tested live.
- OpenAI Codex (ChatGPT Plus/Pro): we borrow the Codex CLI OAuth client id and call `chatgpt.com/backend-api/codex`.
  OpenAI now documents a preview flow for open-source clients (dynamic client registration, `api.openai.com/v1/responses`,
  "do not point it at ChatGPT's `backend-api` endpoints").
- Z.ai Coding Plan accepts only GLM-5.4, GLM-5.3 and GLM-5.3-Flash; our coding line lists about 22 models.

Behaviour (not implemented on this branch):

- Bedrock GLM 5.4 sends `highest` as the top effort; the model card now lists only `low`, `high`, `max`.
- OpenAI Compatible: `isGLMForcedThinkingModel` matches only `glm-5.3`; GLM 5.4 is also forced thinking, so turning
  reasoning off sends `thinking: {type: "disabled"}`.
- LiteLLM sends a temperature on every request except the dead `openai/o3-mini` id, without reading
  `supportsTemperature`; GPT-6 ids get `max_tokens` instead of `max_completion_tokens`.
- Bedrock Grok 4.7 and Nemotron 3 Super accept reasoning effort; we send none.
- Gemini 4 cache writes cost 1.25x input from 2027-01-12; `gemini-4-carbon` non-streaming output is capped at 32,768.

Catalog decisions:

- Moonshot: Kimi K2 retires end of December 2026; deleting it needs a new unknown-model stand-in (K3 brings effort).
- Next round: Codex `gpt-5.6-sol`/`-terra` after 2026-12-23; Codestral and its routing after 2026-12-31; Kimi K2;
  Gemini 3.6-3.8 Flash launch-pricing text after 2026-12-31; OpenRouter `anthropic/claude-opus-4.1` after 2027-01-08.
- Not added on purpose: Bedrock models beyond the current set (Grok 4.6/4.3, GLM 5.3/5, older GPT-6.x, Qwen3 VL, Gemma
  4, Nemotron Nano), Kimi K3 on Bedrock (no output limit), `gemini-2.5-flash-lite` (existing users only), restricted
  cyber/healthcare models, Qwen Code `kimi-k3.1-pro` (no limits) and `auto` (no `tool_choice`).
- Defaults unchanged everywhere. Gemini embedding default stays `gemini-embedding-001` (shutdown 2028-05-14); a switch
  rebuilds every index.
