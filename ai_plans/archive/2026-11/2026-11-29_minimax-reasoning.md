# MiniMax M3 thinking and M3.1-Flash effort - 2026-11-29

**Status:** done, branch `fix/minimax-reasoning`.
**Related plans:** `ai_plans/2026-11-29_provider-model-refresh.md` (open item "MiniMax handler never sends
`output_config.effort` or adaptive thinking").
**Touched:** `packages/types/src/providers/minimax.ts`, `src/api/providers/minimax.ts`; specs
`src/api/providers/__tests__/minimax.spec.ts`, `src/api/providers/__tests__/anthropic-sdk-wire.spec.ts`,
`packages/types/src/__tests__/claude-model-tables.spec.ts`; `.changeset/minimax-reasoning.md`.

## Symptom

MiniMax M3 never thinks in Tumble, and the reasoning effort chosen for MiniMax M3.1-Flash has no effect (the model
always runs at `max`).

## Vendor contract

Sources, fetched 2026-11-29:
[Anthropic SDK](https://platform.minimax.io/docs/api-reference/text-anthropic-api),
[Create Message](https://platform.minimax.io/docs/api-reference/text-chat-anthropic.md),
[Model Invocation](https://platform.minimax.io/docs/guides/text-generation.md),
[Prompt Caching](https://platform.minimax.io/docs/api-reference/text-prompt-caching.md),
[Pricing](https://platform.minimax.io/docs/guides/pricing-paygo), [Model List](https://platform.minimax.io/docs/faq/models).

| Field                            | MiniMax-M3                                                                     | MiniMax-M3.1-Flash                                                      |
| -------------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| `thinking` omitted               | thinking off                                                                   | thinking on                                                             |
| `thinking: { type: "adaptive" }` | thinking on                                                                    | thinking on                                                             |
| `thinking: { type: "disabled" }` | thinking off                                                                   | HTTP 400                                                                |
| `output_config.effort`           | ignored                                                                        | `low`, `medium`, `high`, `xhigh`, `max`; default `max`; `none` is a 400 |
| `temperature`                    | ignored, always 1                                                              | ignored, always 1                                                       |
| `max_tokens`                     | recommended 131,072, maximum 524,288; thinking tokens count                    | same                                                                    |
| thinking blocks                  | "preserve them unchanged in later turns, especially in tool-use conversations" | same                                                                    |

Context (1M), image input, prices and the M3 long-context doubling above 512k input tokens match the catalog.

## Root cause

The handler sent neither field (origin/main): the streaming body at `src/api/providers/minimax.ts:111-122` holds
`model`, `max_tokens`, `temperature`, `system`, `messages`, `stream`, `tools`, `tool_choice` and nothing else; the
`completePrompt` body at `:155-161` likewise. So M3 ran with its default (thinking off) and M3.1-Flash with its default
effort (`max`), whatever the user picked. The catalog gave M3 no reasoning capability at all
(`packages/types/src/providers/minimax.ts:11-34`), so the settings offered no switch for it either. Both entries also
had `maxTokens: 16_384` (`:12`, `:36`), well below the vendor's recommended 131,072, which thinking tokens share.

## Fix

- Handler: the thinking toggle and the effort come from the shared Anthropic helpers
  (`getAnthropicProviderReasoning`, `getAnthropicEffort` in `src/api/transform/reasoning.ts`), driven by catalog
  fields, as `anthropic.ts` does. `thinking: { type: "adaptive" }` goes out when the model has
  `supportsReasoningBinary` and reasoning is on; `output_config.effort` goes out when the chosen level is one the
  model lists. `completePrompt` sends the effort too. `temperature` is no longer sent (the local
  `SamplingTemperature` type is gone).
- Catalog: M3 gains `supportsReasoningBinary` (the "Enable reasoning" switch; off by default, as the API is);
  M3.1-Flash keeps its five levels with default `max` and has no switch, so `disabled` is never sent. Both get
  `supportsTemperature: false` (hides the slider) and `maxTokens: 131_072`.

On the wire, before and after:

| Request                                | before                                   | after                                                  |
| -------------------------------------- | ---------------------------------------- | ------------------------------------------------------ |
| M3, reasoning off                      | `temperature: 1`, `max_tokens: 16384`    | no thinking, no effort, `max_tokens: 131072`           |
| M3, reasoning on                       | (no switch existed)                      | `thinking: { type: "adaptive" }`, `max_tokens: 131072` |
| M3.1-Flash, effort `low`               | `temperature: 1`, no effort (runs `max`) | `output_config: { effort: "low" }`                     |
| M3.1-Flash, level it lacks (`minimal`) | no effort                                | no effort (API default `max`)                          |

## Tests

- `minimax.spec.ts`: one parametrized case per model and effort asserts `thinking` and `output_config` in the body
  passed to the SDK; the base case asserts no `temperature` even with a user temperature; `completePrompt` asserts
  the chosen effort.
- `anthropic-sdk-wire.spec.ts`: the real-SDK MiniMax body carries no temperature.
- `claude-model-tables.spec.ts`: MiniMax models report no temperature control.
- Mutations: dropping `thinking` and the `output_config` spread from the streaming body turned 3 cases red;
  dropping `supportsReasoningBinary` from M3 turned the "M3 with reasoning on" case red. Both restored.

## Notes

- Thinking round-trip: MiniMax returns `signature_delta` and wants thinking blocks back with their signature.
  `processAnthropicStream` does not map signatures (for any Anthropic-protocol handler), so the task stores MiniMax
  reasoning as a plain `reasoning` block and, with `preserveReasoning`, sends that block back as is. Capturing the
  signature (and `getThoughtSignature` on the handler, which `TaskMessageLog` already uses to store a `thinking`
  block for Anthropic-protocol providers) would be a separate change across the Anthropic, Vertex and MiniMax
  handlers.
- `cache_control`: the Create Message schema says the marker is "Not supported by MiniMax-M3 or
  MiniMax-M3.1-Flash"; caching is automatic prefix matching. The handler still sets the markers; harmless if
  ignored, removable separately.
- `tool_choice`: the vendor supports only `auto`; Tumble only ever sends `auto`, so the `any`/`tool` mapping in the
  handler is unused.
- M3's switch is off by default, matching the API default; turning it on by default would need the settings
  checkbox to show a default, which no other binary-thinking model has today.
