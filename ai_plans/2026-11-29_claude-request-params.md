# Claude request parameters: tool streaming, thinking modes, max_tokens - 2026-11-29

**Status:** done, branch `fix/claude-request-params`.
**Related plans:** `ai_plans/2026-11-29_provider-audit-anthropic-google.md` (findings and "Open decisions" 8 to 12).
**Scope:** Claude on the Anthropic API (`anthropic.ts`), Vertex AI (`anthropic-vertex.ts`) and Bedrock Converse
(`bedrock.ts`, `bedrock/request.ts`). Not in scope: thinking signatures and history replay, context editing, the
stream parsers (other branches), OpenRouter, MiniMax.

Docs fetched on 2026-11-29. Anthropic pages as Markdown (`<url>.md`), AWS pages as HTML.

## Design

One strategy decides the Claude `thinking` value and the effort: `getClaudeThinking` in
`src/api/transform/reasoning.ts`, used by all three handlers. What differs per model lives in the catalog
(`packages/types/src/providers/claude.ts`, spread by the Anthropic, Vertex and Bedrock tables):

| Catalog field             | Meaning                                                                                                                   |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `supportsReasoningBinary` | thinking on is `{ type: "adaptive", display: "summarized" }`                                                              |
| `supportsReasoningBudget` | thinking on is `{ type: "enabled", budget_tokens }` (only models without adaptive thinking)                               |
| `thinkingOff` (new)       | the `thinking` value that turns thinking off and the highest effort it accepts, or `unavailable`; absent: omit `thinking` |
| `defaultMaxTokens` (new)  | `max_tokens` when the user sets none, clamped to `maxTokens`                                                              |

Bedrock's model-id list `isAdaptiveThinkingModel` (`opus-4-7`, `opus-5`, `sonnet-5`, ...) goes: the catalog field
`supportsReasoningBinary` already says the same for every catalog model. Its `sonnet-4-7` and `sonnet-4-8` entries
named models that do not exist (neither the thinking table nor the Bedrock catalog lists them). An id outside the
catalog gets the Bedrock stand-in record (Haiku 4.5), as for every other field. The Bedrock-only "explicit thinking in
the request metadata" path (`metadata.thinking`, no production caller) goes with it.

## 8. Fine-grained tool streaming

Doc (https://platform.claude.com/docs/en/agents-and-tools/tool-use/fine-grained-tool-streaming): "Set
`eager_input_streaming` to `true` on each user-defined tool that needs fine-grained streaming, and enable streaming on
your request." ... "The per-tool field replaces that header". The page lists the platforms "Claude API: stable",
"Claude Models on Google Cloud (Google managed): stable" (Vertex AI), "Amazon Bedrock (bedrock-runtime): stable", and
every model in our Anthropic and Vertex tables (including `claude-opus-4-5-20251101` and `claude-haiku-4-5-20251001`).

Bedrock (https://docs.aws.amazon.com/bedrock/latest/userguide/model-parameters-anthropic-claude-messages-tool-use.html):
"set eager_input_streaming to true on each user-defined tool" in the InvokeModel body, and "The per-tool field replaces
that header. The header still works". Our handler calls Converse, whose tool definition
(https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ToolSpecification.html) has only `inputSchema`,
`name`, `description` and `strict`; the SDK serializes only modeled members, so the field cannot reach the model.

Change: Anthropic and Vertex send `eager_input_streaming: true` on every tool (`claudeTools`), the Anthropic handler
drops the `anthropic-beta` header. Vertex gains fine-grained streaming it did not have; the stream parser is the same
one that already reads unvalidated tool input from the Anthropic API under the header. Bedrock keeps
`anthropic_beta: ["fine-grained-tool-streaming-2025-05-14"]`, the only form Converse can carry.

Test: `anthropic.spec.ts`, `anthropic-vertex.spec.ts`: every tool carries the field; `anthropic-sdk-wire.spec.ts`:
the real SDK request has no `anthropic-beta` header and the tools carry the field.

## 9. Opus 4.5 effort beta on Bedrock

No change (owner decision).

## 10. Opus 4.6 and Sonnet 4.6 on adaptive thinking

Doc (https://platform.claude.com/docs/en/build-with-claude/extended-thinking.md, Availability): "Deprecated: Claude
Opus 4.6, Claude Sonnet 4.6"; "Available: Claude Mythos Preview, Claude Haiku 4.5, Claude Opus 4.5, Claude Sonnet 4.5".
Thinking page (https://platform.claude.com/docs/en/build-with-claude/thinking, Configuring thinking), row "Claude
Opus 4.6 | Thinking off | Adaptive thinking | Extended thinking (deprecated) | 400 error | Thinking off". Bedrock
(https://docs.aws.amazon.com/bedrock/latest/userguide/claude-messages-adaptive-thinking.html): "thinking.type:
"enabled" and budget_tokens are deprecated on Claude Opus 4.6 and Claude Sonnet 4.6".

Change: `opus-4-6` and `sonnet-4-6` get `supportsReasoningBinary`; every adaptive Claude model drops
`supportsReasoningBudget` (on 4.7 and later the budget is a 400, it was kept only to reach the 16384 `max_tokens`
branch). The settings then show the thinking toggle and effort select instead of the two budget sliders, and the
export already drops `modelMaxTokens` and `modelMaxThinkingTokens` for a model without a budget. No settings key
disappears (the budget models Opus 4.5, Haiku 4.5, Opus 4 still use both), so nothing joins
`REMOVED_PROVIDER_SETTINGS_KEYS`. Bedrock sends temperature only without thinking: "On older models in API versions
before `2026-10-21`, the restriction applies only while thinking is on: `temperature` and `top_k` are incompatible
with thinking" (thinking page, Sampling parameters).

Test: `reasoning.spec.ts` (the strategy per catalog record), `request.spec.ts` (Bedrock Opus 4.6 payload).

## 11. The reasoning toggle off

Thinking page, Configuring thinking (same table on Bedrock):

| Model                                       | Off state the docs define                                                             | We send with the toggle off                                                       |
| ------------------------------------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Opus 4.6, Sonnet 4.6, Opus 4.7, Opus 4.8    | "No `thinking` field: Thinking off"                                                   | no `thinking`                                                                     |
| Sonnet 5                                    | "`disabled`: Thinking off"                                                            | `{ type: "disabled" }`                                                            |
| Opus 5, Haiku 5.5                           | "`disabled`: Thinking off at `high` effort or below"                                  | `{ type: "disabled" }`, effort at most `high`                                     |
| Sonnet 5.5                                  | "`between_tools`: Up-front thinking off at `high` effort or below"; `disabled`: 400   | `{ type: "between_tools" }`, effort at most `high`                                |
| Opus 5.5, Fable 5/5.1/5.2, Mythos 5/5.1/5.2 | "reject `thinking: {type: "disabled"}`. Thinking can't be turned off on these models" | `{ type: "adaptive", display: "summarized" }` always; the settings show no toggle |

Deciding lines: "In the table, "at `high` effort or below" means the request works at `low`, `medium`, and `high`
effort and returns a 400 error at `xhigh` or `max`." For the effort above `high` we follow Claude Code
(https://code.claude.com/docs/en/env-vars, `MAX_THINKING_TOKENS`): "With thinking turned off on the Anthropic API,
Claude Code sends effort `high` instead of a higher level to models it knows don't accept that combination". And
"`between_tools` accepts no other fields. Setting display alongside it returns a 400 error" (Bedrock adaptive
thinking page), so `display` goes only with `adaptive`.

Change: catalog `thinkingOff` on `sonnet-5`, `opus-5`, `haiku-5-5`, `sonnet-5-5`; the strategy caps the effort.
`thinkingOff: { type: "unavailable" }` on Opus 5.5, Fable and Mythos (owner decision): the settings hide the on/off
toggle there and keep only the effort select, and the request always sends adaptive thinking with summarized text,
whatever toggle value is stored, so a profile carried over from another model cannot hide the thinking text.

An unset toggle (a profile that never touched it) is not "off": the request omits `thinking`, which the docs allow and
which runs the model's default. The same table, column "No `thinking` field": "Adaptive thinking" on Sonnet 5.5, Haiku
5.5, Opus 5 and Sonnet 5 (and on Opus 5.5, Fable and Mythos), "Thinking off" on Opus 4.8, 4.7, 4.6 and Sonnet 4.6; and
"On Claude 5 and later models and Claude Mythos Preview, thinking is already on and needs no configuration." Only an
explicit off sends the `thinkingOff` value. The settings show an unset toggle checked exactly where the catalog has a
`thinkingOff` of `disabled` or `between_tools`: those are the four models whose omitted `thinking` runs adaptive.

Test: `reasoning.spec.ts`, one case per row and unset against off on Sonnet 5; `ThinkingBudget.spec.tsx`, the unset
toggle shown checked on Sonnet 5 and unchecked on Opus 4.8; handler specs check that the value reaches the request.

## 12. max_tokens

Messages API (https://platform.claude.com/docs/en/api/messages/create.md, Body parameters): `max_tokens: number`
without "optional", so it is required on Anthropic and Vertex. Bedrock Converse
(https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_InferenceConfiguration.html): "maxTokens ... The
default value is the maximum allowed value for the model that you are using ... Required: No".

Claude Code (https://code.claude.com/docs/en/env-vars, `CLAUDE_CODE_MAX_OUTPUT_TOKENS`): "Defaults and caps vary by
model; see max output tokens ... For a model ID Claude Code can't resolve to a model it knows, the default is 32000 and
the cap is 128000". The per-model defaults are not published; 32000 is the only stated number. The rate limit page
(https://platform.claude.com/docs/en/api/rate-limits.md): "The `max_tokens` parameter does not factor into OTPM rate
limit calculations".

Change: every Claude record gets `defaultMaxTokens: 32_000`; `getModelMaxOutputTokens` returns it clamped to
`maxTokens` and to 10 percent of the context window (owner decision: the reservation must not eat a small window;
1M windows keep 32000, 200K windows get 20000) for a model without a budget, and as the default of the budget slider for a budget model (the slider shows
the same value). This replaces 8192 (toggle off) and 16384 (toggle on). The Anthropic `completePrompt` uses the same
value and thinking strategy instead of a fixed 8192 and no thinking. Bedrock sends the same number: omitting it would
run at the model's maximum (128K), and the context reservation needs the number that is sent.

Context accounting: `TaskApiLoop`, `TaskContextManager`, `ApiRequestBuilder` and the task header call
`getModelMaxOutputTokens` with the same model info, so the reserved output equals the request's `max_tokens`
(32000 on a 1M window and 20000 on a 200K window, instead of 8192 or 16384). OpenRouter's Claude entries carry no `defaultMaxTokens` and keep
their values.

Test: `model-options.spec.ts` (clamp, 10 percent of a 200K and a 128K window, budget default, a model without the field unchanged), handler specs (the value
in the request).

## Checks

- `pnpm check-types`: 11 of 11 tasks pass. `pnpm knip`: no findings, only configuration hints.
- vitest `--changed origin/main --maxWorkers=2` after the rebase on #1404, #1406 and #1407: packages/types 682 tests,
  packages/core 123, webview-ui 2076, all pass; src 7563 pass, and the 14 failures in
  `extensionMap.realWasm.spec.ts` come from this worktree having no build (ENOENT on `src/dist/tree-sitter-*.wasm`).
  `ProviderSettingsManager.spec.ts` was adjusted: Sonnet 4.6 no longer has a budget, so the export drops its stored
  budget values.
- Fixture `claude-model-tables.json`: `defaultMaxTokens` added on 51 entries, `supportsReasoningBudget` removed on
  44 adaptive entries, `supportsReasoningBinary` added on 6 (Opus and Sonnet 4.6 in each of the three tables),
  `thinkingOff` added on 32 (12 off values, 20 `unavailable`). The schema snapshots only gain the two new model info fields.
- Mutations (each one restored afterwards): dropping the effort cap made 2 tests fail; dropping
  `eager_input_streaming` made 5 fail; removing `supportsReasoningBinary` from Opus 4.6 made 2 fail; dropping the
  catalog `max_tokens` default made 9 fail; sending temperature with thinking on (Bedrock) made 4 fail; dropping the
  slider default in the settings made 1 fail; showing the toggle again on the "unavailable" models made 3 fail;
  letting the stored toggle decide on those models made 3 fail; sending the off value for an unset toggle made 1 fail;
  showing an unset toggle unchecked on Sonnet 5 made 1 fail.
