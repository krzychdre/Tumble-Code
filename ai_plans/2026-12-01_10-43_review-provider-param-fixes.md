# Review section 5 (providers): parameter, reasoning and thinking fixes - 2026-12-01

**Status:** branch `fix/review-provider-params`, from `origin/main` at df4ab25be.
**Source:** `ai_plans/2026-11-30_16-30_review-recent-changes.md`, section "5. Providery: parametry, reasoning, thinking
blocks". **Related plans:** `ai_plans/archive/2026-11/2026-11-29_claude-thinking-signatures.md`,
`2026-11-29_claude-request-params.md`, `2026-11-29_strict-tools-option.md`.

Vendor pages were fetched on 2026-12-01: the Anthropic pages from `platform.claude.com/docs/en/...md`, the OpenAI pages
through Context7 (`/websites/developers_openai_api`, `/websites/developers_openai_api_reference`).

| Item                                                | Result                                            |
| --------------------------------------------------- | ------------------------------------------------- |
| 5.1 thinking blocks resent with thinking off        | Fixed                                             |
| 5.2 `modelMaxTokens` raw on the budget path         | Fixed                                             |
| 5.3 budget equal to `max_tokens`                    | Fixed                                             |
| 5.4 thinking blocks never trimmed                   | No change: the vendor docs contradict the premise |
| 5.5 strict off still rewrites Responses API schemas | Fixed                                             |
| 5.6 API key in fetcher error logs                   | No change: the leak does not reproduce            |
| 5.6 other bullets                                   | Left to the owner, as briefed                     |

## 5.1 Thinking blocks resent while the request does not think

**Problem.** `thinkingHistoryFor(info)` (`src/core/task/thinkingHistory.ts:133` at df4ab25be) chose the strategy from
`ModelInfo.thinkingBlocks` only. On a `signed` model `replaySigned` sent every stored `thinking` and
`redacted_thinking` block even when `getClaudeThinking` (`src/api/transform/reasoning.ts:148`) sent
`{ type: "disabled" }` or omitted `thinking` on a model whose default is off.

**Docs** (https://platform.claude.com/docs/en/build-with-claude/thinking):

- Thinking encryption: "It is only strictly necessary to send back thinking blocks when using tools with thinking.
  Otherwise you can omit thinking blocks from previous turns, but not a block between two that you keep."
- Thinking with tool use: "The entire turn runs in a single thinking mode: you can't toggle thinking in the middle of a
  turn ... If you toggle thinking mid-turn ... the API doesn't error. Instead, it silently disables thinking for that
  request. ... the API might strip thinking blocks that would create an invalid turn structure".
- Thinking and prompt caching: "Switching between `adaptive`, `enabled`, and `disabled`, or changing `budget_tokens`,
  invalidates cache breakpoints. ... Treat any thinking or top-level effort change as invalidating the whole cache."
- Configuring thinking, table column "No `thinking` field": "Adaptive thinking" on Claude 5 and later models, "Thinking
  off" on Opus 4.8, 4.7, 4.6, Sonnet 4.6 and the 4.5 models. Turning thinking off: Sonnet 5.5's `between_tools` "still
  returns its progress updates between tool calls", which are thinking blocks.

So leaving every block out of a request that does not think is allowed, and costs no cache hit that the toggle itself
does not already cost.

**Fix.** `thinkingHistoryFor({ id, info }, settings)` picks the catalog strategy only when the request thinks, else
`plainReasoning`. Whether it thinks is `requestThinks` (`thinkingHistory.ts`), which makes the same calls the Claude
handlers make for the request (`getModelParams` with format `anthropic`, then `getClaudeThinking`), and
`claudeThinks` (`reasoning.ts:171`): any `thinking` value but `disabled` thinks; an omitted one thinks exactly where the
catalog has `thinkingOff`. So the request parameter and the history can never disagree, also when 5.3 leaves a budget
model without thinking. `ApiRequestBuilder.buildRequestMessages` (`ApiRequestBuilder.ts:328`) passes the task's
`apiConfiguration`, which `Task.updateApiConfiguration` replaces together with the handler, so a mid-task mode or
profile switch is decided per request. The stored history is untouched: a later request that thinks again sends the
earlier blocks (fingerprints exclude thinking blocks, so they still match), and turns made while thinking was off
simply carry none, which leaves no gap.

**Tests** (`src/core/task/__tests__/thinkingHistory.spec.ts`, real `TaskMessageLog` and `ApiRequestBuilder`): off,
then on again on Opus 4.8; per catalog model: Sonnet 5 unset (sends), Sonnet 5 off (none), Opus 4.8 unset (none), Opus
4.5 budget on (sends), Opus 4.5 budget on with `modelMaxTokens: 1024` (none). The task default in the spec is now the
toggle on, because Opus 4.8 does not think with it unset.

**Mutations** (each restored): strategy chosen without `requestThinks`: 4 tests red; `claudeThinks` treating an
omitted value as on: 3 red.

## 5.2 The user's max output above the model's ceiling on the budget path

**Problem.** `getModelMaxOutputTokens` (`packages/core/src/api/model-options.ts:132` at df4ab25be) returned
`settings.modelMaxTokens` raw for a budget model, while the slider branch (`:171`) capped it at `model.maxTokens`. A
131072 carried over from a Grok profile reached Opus 4.5 (`maxTokens: 64_000`) as `max_tokens: 131072`.

**Docs** (thinking page, Output limits): "Each model accepts `max_tokens` up to the ceiling listed here", Claude Opus
4.5: 64K.

**Fix.** One helper `userMaxTokens` (`model-options.ts:124`): a positive `modelMaxTokens` within `model.maxTokens`,
used by both branches. The one-tenth-of-the-window rule stays on catalog defaults only (#1412); an explicit user value
is capped at the model's ceiling and nothing else, as the slider branch already did.

**Test** (`packages/core/src/api/__tests__/model-options.spec.ts`): budget on, `modelMaxTokens: 131_072` on a 64000
model gives 64000. **Mutation**: the raw value restored on the budget path: 1 red.

## 5.3 A budget equal to max_tokens

**Problem.** `getModelParams` (`src/api/transform/model-params.ts:115/123` at df4ab25be) capped the budget at 80 percent
of `maxTokens` and then raised it to 1024, so `maxTokens = 1024` sent `budget_tokens: 1024, max_tokens: 1024`.

**Docs** (https://platform.claude.com/docs/en/build-with-claude/extended-thinking, Budget rules): "Minimum of 1,024
tokens. The API rejects smaller values." and "Less than `max_tokens`. Thinking tokens count toward the `max_tokens`
limit for the turn, so the budget must leave room for the final response."

**Fix** (`model-params.ts:115`): `budget = max(min, min(chosen, floor(0.8 * maxTokens)))`, kept only when
`budget < maxTokens`. Where no budget fits (a `maxTokens` of 1024 or less), the request runs without thinking:
`reasoningBudget` stays undefined, `getAnthropicReasoning` and `getOpenRouterReasoning` send no reasoning field, and
the temperature is not forced to 1.0. Raising `max_tokens` instead was rejected: the same number is the context
reservation everywhere (`getModelMaxOutputTokens`), and the user chose it. The settings slider starts at 8192, so this
is reached only by a value from another model, an import or the CLI.

**Test** (`src/api/transform/__tests__/model-params.spec.ts`): `modelMaxTokens: 1024` in the anthropic and openrouter
formats gives no budget, no reasoning field and the user's temperature. **Mutations**: `<` turned into `<=`: 2 red;
`getAnthropicReasoning` ignoring a missing budget: 1 red.

## 5.4 Thinking blocks grow without bound: no change

The review says `reasoningTrim.ts:150` trims only `{ type: "reasoning" }` blocks and that `preserved` blocks are stored
and never sent. Both observations are right; the conclusion that this is waste is not, per the vendor:

1. Claude blocks cannot be shortened the way plain reasoning is. Thinking page, Preserving thinking blocks: "Modified
   thinking blocks are rejected with a 400 error." Only leaving whole blocks out is possible.
2. The vendor asks not to prune. Thinking page, Preserving thinking blocks: "You don't need to prune old thinking
   yourself. Pass all thinking blocks back in multi-turn conversations, and the API automatically filters them, keeps
   the blocks needed to preserve the model's reasoning, and bills input tokens only for the blocks actually shown to
   Claude." And for keep-all models (Thinking and the context window): "Use thinking block clearing if you need to
   reclaim space", a server-side context-editing strategy, not client edits.
3. Stored `preserved` blocks are the conversation's reasoning record. https://platform.claude.com/docs/en/build-with-claude/preserved-thinking,
   Switch models and back: "On a switch, reasoning is lost permanently only if your code removes it. So don't remove
   thinking, and don't keep a separate history for each model." Their readers are the other preserved models (thinking
   page, Thinking block preservation by model), which the planned later step of
   `2026-11-29_claude-thinking-signatures.md` will send them to.
4. Requests do not grow without bound on `signed` models. Once context pressure starts, microcompaction clears old tool
   results in the request copy (`ApiRequestBuilder.ts:416`), which changes the fingerprint of every later message. In
   `replaySigned` (`thinkingHistory.ts:117-118`), `intact &&= (message as RequestMessage).thinkingPrefix ===
fingerprints[index]` turns false at the first assistant message stored after the first cleared result, and from
   there on every message goes out `withoutThinking`. The thinking is in the API's reported input tokens, so the
   condense and microcompaction thresholds already see it.

A side observation for the owner, not changed here: point 4 also drops the newest blocks (the current tool loop's)
after the first microcompaction, although the docs allow leaving out "the oldest, the newest, or all of them", and the
microcompaction reclaim estimate does not count the thinking it sheds.

## 5.5 Strict off still rewrote Responses API schemas

**Problem.** `toResponsesApiTools` (`src/api/providers/responses-api/request.ts:53` at df4ab25be) ran
`toStrictSchema(parameters, { mcp: !strict })` for a non-strict tool, adding `additionalProperties: false` to every
object, while Chat Completions (`convertToolsForOpenAI`, `base-provider.ts:48`) and xAI's Responses mapping
(`xai.ts:107`) send a non-strict tool's own schema. OpenAI Native and Codex therefore sent different tool bytes than
the other OpenAI-family providers for the same profile.

**Docs** (https://developers.openai.com/api/docs/guides/function-calling, Strict mode): "Under the hood, strict mode
works by leveraging our structured outputs feature and therefore introduces a couple requirements: `additionalProperties`
must be set to `false` for each object in the `parameters`. All fields in `properties` must be marked as `required`."
And: "To opt out of strict mode in Responses and keep non-strict, best-effort function calling, explicitly set
`strict: false`." The requirements belong to strict mode only.

**History.** The non-strict rewrite came from upstream #10472 (ROO-374, "Invalid schema for function
'mcp--github--get_me': In context=(), 'additionalProperties' is required to be supplied and to be false", reported
against zai/glm-4.6). MCP schemas no longer need it: `getMcpServerTools` normalizes every MCP schema with
`normalizeToolSchema` (`src/utils/json-schema.ts`), which sets `additionalProperties: false` before any provider sees
it; the MCP snapshot of `strict-schema-characterization.spec.ts` is unchanged by this fix.

**Fix.** `parameters: strict ? toStrictSchema(parameters) : parameters` (`request.ts:53`), the rule the other two paths
already follow; the now unused `mcp` option of `toStrictSchema` is removed with its test. Strict tools keep their
difference (Chat Completions strips `null` from unions, the Responses API keeps it), which the review did not flag.

**Tests**: `openai-native.spec.ts` "sends tools strict off by default" now expects the tool's own schema; four
`responses-api-characterization` snapshots lose exactly 12 `additionalProperties: false` lines (native tools, strict
off). **Mutation**: the strict schema for every tool again: 5 red.

## 5.6 API key in fetcher error logs: no change

The review says `JSON.stringify(error, Object.getOwnPropertyNames(error), 2)` in `fetchers/ollama.ts:149`,
`lmstudio.ts:120,:231`, `openrouter.ts:132,:176` writes `AxiosError.config.headers.Authorization` to the log. It does
not: an array replacer is a key allowlist applied at every nesting level (ECMAScript `JSON.stringify` turns it into
the PropertyList that SerializeJSONObject uses for every object it serializes), and `headers` is not an own property name of an
`AxiosError` (`stack, message, name, isAxiosError, code, config, request, response, status, cause`).

Reproduced with the repo's axios 1.21.0: a local server answering 401 to
`GET /v1/models?key=SECRETQ` sent with `Authorization: Bearer SECRET123` gives `"config": {}`, and the logged string
contains neither secret; a connection-refused error gives the same. The OpenRouter fetches send no auth header at all.
`src/api/providers/vscode-lm.ts:604` uses the same pattern on a VS Code LM error (no HTTP credentials).

Outside `src/api`, not touched: `ClineProvider.ts:1253` (OAuth code exchange), `ModeProfileBinding.ts:542`,
`skillsMessageHandler.ts:30`, `messageHandlers/context.ts:34` use the same pattern, protected by the same rule.

## 5.6 bullets left to the owner

- Bedrock Opus 4.5 `output_config.effort` without the effort beta header: owner decision "No change" in
  `2026-11-29_claude-request-params.md` section 9.
- MiniMax `max_tokens: maxTokens ?? 16_384` against a 131072 catalog value.
- `redacted_thinking` bytes between Bedrock (base64) and Anthropic (`data`): unverified equality.
- Plain reasoning carried across providers with `preserveReasoning`.

## Checks

- `cd src && npx vitest run core/task core/context-management api/transform api/providers --maxWorkers=2`: 200 files,
  2967 tests pass.
- `cd packages/core && npx vitest run`: 31 files, 560 tests pass.
- `pnpm check-types`: 11 of 11 tasks. ESLint on the touched files: clean. `pnpm knip`: exit 0, configuration hints
  only.
