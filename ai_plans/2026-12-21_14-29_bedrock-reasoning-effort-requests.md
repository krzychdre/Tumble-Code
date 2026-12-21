# Bedrock reasoning effort requests: GLM 5.4 level name, Grok 4.7 effort

**Status:** done, branch `feat/bedrock-reasoning-effort-requests` (worktree `/tmp/roo-wt-bedrock-reasoning`), from
`origin/main`.
**Related plans:** `ai_plans/2026-12-21_14-13_provider-model-refresh.md`,
`ai_plans/2026-12-05_16-10_bedrock-non-claude-reasoning.md` (how `BEDROCK_REASONING_REQUESTS` and `buildReasoning`
work).
**Touched files:** `packages/types/src/providers/bedrock.ts`, `src/api/providers/bedrock/request.ts`,
`src/api/providers/bedrock/__tests__/request.spec.ts`, `src/api/providers/__tests__/bedrock.spec.ts`,
`.changeset/bedrock-reasoning-effort-glm-grok.md`.

## Symptom

- GLM 5.4 on Bedrock with the Max level sends `additionalModelRequestFields.reasoning_effort: "highest"`, a value the
  current model card no longer lists.
- Grok 4.7 on Bedrock has no reasoning effort control in the settings, and its requests carry no effort, although
  the model offers four levels.

## Root cause

Sources fetched 2026-12-21 (model cards as `.md` from docs.aws.amazon.com):

- GLM 5.4 card: "The supported values are `low` for light thinking, `high` for enhanced thinking, and `max` for deep
  thinking. If you don't set a value, the model uses `max`." and "Converse API: `reasoning_effort` in
  `additionalModelRequestFields`". Summary line: "Reasoning: Supported (effort configurable: low, high, max; default
  max)". The word "highest" is gone; our `levelNames: { max: "highest" }` follows the card of 2026-12-05.
- Grok 4.7 card: "Reasoning: Supported (configurable: low, medium, high, xhigh)" and "`"low"`, `"medium"`, `"high"`
  (default), or `"xhigh"`", with a sample for the Responses API only. The AWS launch post "Grok 4.7 is now available
  on Amazon Bedrock" (2026-09-28) gives the Converse shape: "On Converse, you set the effort level through
  additionalModelRequestFields rather than a reasoning parameter" with
  `additionalModelRequestFields={"reasoning_effort": "xhigh"}`. The Grok 4.6 launch post shows the same field. The
  catalog record had no `supportsReasoningEffort` and the table no entry, so the strategy took the Claude path, which
  sends nothing for a non-Claude model.

## Fix

- Catalog: Grok 4.7 lists `["low", "medium", "high", "xhigh"]` with `reasoningEffort: "high"` (the model's default,
  which preselects the control). GLM 5.4's comment no longer mentions an AWS alias.
- `BEDROCK_REASONING_REQUESTS` maps a model id straight to its `BedrockReasoningField`. With GLM's alias gone no
  entry renames a level, so the `BedrockReasoningRequest` interface and its `levelNames` are removed; Grok 4.7 is
  added on `reasoning_effort`.
- `buildReasoning` sends the chosen level under that field unchanged. As before, an unset level sends nothing, so the
  model's own default applies.

Checked and left unchanged:

- NVIDIA Nemotron 3 Super (`nvidia.nemotron-super-3-120b`): the card says "Reasoning: Supported (effort configurable:
  none, low, medium, high)" but names no field, and its Converse and InvokeModel samples set none. The AWS post "Run
  NVIDIA Nemotron and OpenAI GPT OSS models on Amazon Bedrock in AWS GovCloud (US)" says to "remove the
  reasoning_effort parameter (reasoning effort control is specific to GPT OSS)". NVIDIA's own model exposes reasoning
  on, off and low effort through `chat_template_kwargs`, not four named levels. No source proves a Converse field.
- Amazon Ergo 1.0: "always reasons at a fixed effort level. Reasoning effort values from `low` to `max` are accepted
  but don't change how much the model reasons." A control would do nothing.
- GPT-6.2 Sol, GPT-6.2 Astra, GPT-6.3 Astra: the cards document only `additionalModelRequestFields.reasoning.summary`
  on Converse, no effort.
- Nova 2 Lite (`reasoningConfig`, low/medium/high, high without temperature, topP and maxTokens) and GPT-OSS
  (low/medium/high) match their pages.
- DeepSeek R1 and V3.2, Qwen3, Kimi K2 Thinking, MiniMax M2/M2.5, Mistral Large 3, Llama: "Reasoning: Supported" at
  most, no control.

## Tests

- `request.spec.ts` `buildReasoning`: GLM 5.4 `max` sends `reasoning_effort: "max"`; Grok 4.7 `xhigh` sends
  `reasoning_effort: "xhigh"`; Grok 4.7 unset sends nothing. The GLM `low` case was dropped, it runs the same path as
  GPT-OSS `high`.
- `bedrock.spec.ts` `completePrompt`: the ConverseStream input for Grok 4.7 `xhigh` (`us.xai.grok-4.7`,
  `additionalModelRequestFields: { reasoning_effort: "xhigh" }`) replaces the GLM `highest` case.
- Test first: before the fix 3 red (GLM `max`, Grok in both specs).
- Mutations (each restored): Grok removed from the table 2 red; GLM `max` sent as `highest` 1 red; Grok without
  `xhigh` in its levels 2 red; Grok on the `reasoningConfig` field 2 red; unset level falling back to the catalog
  default 3 red.
- vitest `--changed origin/main`: types 684 pass; src 7793 pass, 15 fail: 14 in `extensionMap.realWasm.spec.ts`
  (needs a built `src/dist`) and 1 in `Task.spec.ts` (queued messages after a condense), which passes on its own
  (48/48) and fails only under the load of the full run. `pnpm check-types` and knip clean.

## Notes

- Grok 4.7 Converse field: AWS's launch posts show `reasoning_effort`; pydantic-ai's Bedrock model sends
  `additionalModelRequestFields.reasoning.effort` (the Responses shape) for Grok on Converse. A live call would settle
  which one Converse honours; this change follows AWS.
- Grok 4.7 temperature: the AWS post "Build long-horizon agents with Grok 4.7 on Amazon Bedrock" says "In
  inferenceConfig, set maxTokens only", and pydantic-ai notes that Converse rejects `temperature` and `topP` on Grok
  4.6 with a ValidationException. The record does not set `supportsTemperature: false`, so the handler sends the
  temperature. Not proven for 4.7; needs a live call.
- Nemotron 3 Super: add an effort control once AWS documents the Converse field or a live call shows the levels take
  effect.
