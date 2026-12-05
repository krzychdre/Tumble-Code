# Bedrock reasoning levels for non-Claude models

**Status:** done, branch `feat/bedrock-non-claude-reasoning` (worktree `/tmp/roo-wt-bedrock-1205`), stacked on
`fix/bedrock-region-prefix-table`.
**Related plans:** `ai_plans/2026-12-05_14-00_provider-model-refresh.md` (owner decision: Bedrock reasoning for
non-Claude models on its own branch), `ai_plans/2026-12-05_16-00_bedrock-region-prefix-table.md`.
**Touched:** `packages/types/src/providers/bedrock.ts`, `src/api/providers/bedrock.ts`,
`src/api/providers/bedrock/request.ts`, `src/api/providers/__tests__/bedrock.spec.ts`,
`src/api/providers/bedrock/__tests__/request.spec.ts`.

## Problem

The Bedrock handler sends reasoning fields only in Claude's form (`thinking`, `output_config.effort`), and no
non-Claude entry lists effort levels, so the settings show no control for them and the requests carry nothing.
Sources, fetched 2026-12-05:

- Amazon Nova 2 Lite. Card: "Reasoning: Supported, off by default (enable with `reasoningConfig`; effort configurable:
  low, medium, high)". docs.aws.amazon.com/nova/latest/nova2-userguide/extended-thinking.html:
  `additionalModelRequestFields={"reasoningConfig": {"type": "enabled", "maxReasoningEffort": "low"}}`, "`type:
enabled` or `disabled` (default: `disabled`)", and "when using `"high"`, temp, topP, and maxToken must be unset"
  (an earlier note on the same page: "Temperature, topP and topK cannot be used with `maxReasoningEffort` set to
  `high`").
- Z.ai GLM 5.4. Card: "The supported values are `low`, `high`, and `highest`. If you don't set a value, the model uses
  `highest`. The values `none` and `minimal` are not supported", "Converse API: `reasoning_effort` in
  `additionalModelRequestFields`".
- GPT-OSS 20B and 120B. Cards: "Reasoning: Supported, on by default (effort configurable: low, medium, high)".
  model-parameters-openai.html: the request body is OpenAI's Chat Completions body, and on Converse "Include any other
  fields in the `additionalModelRequestFields` object", so `reasoning_effort` goes there. OpenAI's Chat Completions
  reference: "reasoning_effort ... (default: "medium")".

Checked and left out (no documented Converse control):

- NVIDIA Nemotron 3 Super. The card says "effort configurable: none, low, medium, high" but names no field; the AWS
  blog "Run NVIDIA Nemotron and OpenAI GPT OSS models on Amazon Bedrock in AWS GovCloud (US)" (2026-07-01) says the
  opposite: "remove the reasoning_effort parameter (reasoning effort control is specific to GPT OSS)".
- xAI Grok 4.7: "configure effort through the `reasoning` parameter: low, medium, high (default), or xhigh", shown for
  the Responses API only.
- Amazon Ergo 1.0: `reasoning_effort` "low | medium | high | xhigh | max" in the Chat Completions sample only; the
  Converse sample sets none.
- GPT-6.2 Sol and Astra: the cards document only `additionalModelRequestFields.reasoning.summary` on Converse, no
  effort.
- DeepSeek R1 and V3.2, Qwen3, Kimi K2 Thinking, MiniMax M2/M2.5, Mistral Large 3, Llama: "Reasoning: Supported" at
  most, no control.

## Fix

Catalog (`packages/types/src/providers/bedrock.ts`):

- `supportsReasoningEffort`: Nova 2 Lite `["disable", "low", "medium", "high"]` (no default, so the settings show
  "None" and send nothing); GPT-OSS `["low", "medium", "high"]` with `reasoningEffort: "medium"`; GLM 5.4
  `["low", "high", "max"]` with `reasoningEffort: "max"`, as the Z.ai provider names the levels.
- `BEDROCK_REASONING_REQUESTS`: per model, the `additionalModelRequestFields` member that carries the level
  (`reasoningConfig` or `reasoning_effort`) and `levelNames` where AWS names a level differently (GLM 5.4
  `max` is sent as `highest`).

Strategy (`src/api/providers/bedrock/request.ts`): `buildReasoning(model, catalogModelId, settings)` returns the
fields and the `inferenceConfig` members they rule out (`omitTemperature`, `omitMaxTokens`). A model in
`BEDROCK_REASONING_REQUESTS` goes to `LEVEL_REQUESTS[field]`; every other model to the unchanged Claude path
(`buildThinkingFields`, `isThinkingOn`, now private). Only an explicit level the model lists is sent: unset,
`disable` or a level carried over from another model send nothing, so the model's own default applies (the catalog
defaults only preselect the settings control). Nova's `high` drops temperature and max tokens. `buildInferenceConfig`
takes those two flags instead of `thinkingOn`; `buildConverseStreamPayload` takes the reasoning as input.

Handler (`src/api/providers/bedrock.ts`): `reasoningFor(model)` picks the catalog id, the ARN's model for a custom ARN
(otherwise the strategy would see the ARN, miss the table and send Claude's `output_config` to Nova), and is used by
`createMessage` and `completePromptWithUsage`. Claude requests are unchanged.

## Tests

- `request.spec.ts` `buildReasoning`: Claude fields as before; Nova 2 Lite `low`, GPT-OSS `high`, GLM `low` and `max`
  (`highest`) with sampling kept; Nova `high` without temperature and max tokens; nothing for GPT-OSS and GLM unset,
  Nova `disable`, GPT-OSS `xhigh`. `buildInferenceConfig` cases for each omission. A `payloadFor` helper feeds
  `buildReasoning` into the existing payload tests.
- `bedrock.spec.ts`: the ConverseStream input for Nova 2 Lite `high` (`inferenceConfig: {}`); a custom ARN of the
  Nova 2 Lite profile gets Nova's `reasoningConfig`; `completePrompt` sends GLM 5.4 `reasoning_effort: "highest"`.
- Mutations (each restored): Nova `high` keeping max tokens 1 red; `levelNames` ignored 1 red; `disable` check removed
  1 red; falling back to the catalog default when unset 2 red; strategy keyed on the ARN instead of its model 1 red;
  Claude path for every model 3 red.
- `check-types` in packages/types and src; vitest `--changed fix/bedrock-region-prefix-table`: types 684 pass; src 7688
  pass, 14 fail, all in `extensionMap.realWasm.spec.ts` (needs a built `src/dist`). Test-only exports gate clean.

## Open items

- Nemotron 3 Super: the card lists levels, the AWS GovCloud blog says it takes no `reasoning_effort`. Needs a test call
  or an AWS answer before adding.
- Grok 4.7, Ergo 1.0, GPT-6.2: efforts are documented for the Responses or Chat Completions APIs only. Whether Converse
  passes `reasoning.effort` / `reasoning_effort` through `additionalModelRequestFields` needs a live call.
- Nova 2 Lite `high`: AWS warns the output "may generate output that exceeds 65k tokens ... up to 128K". The catalog
  keeps `maxTokens: 65_535`, so the context reservation can be short for such answers. Nova returns its reasoning as
  `[REDACTED]`, which the chat shows as the reasoning text.
- GPT-OSS and GLM 5.4 always reason; neither offers "off", like their native providers.
