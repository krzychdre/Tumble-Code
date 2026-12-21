# OpenAI Compatible: GLM-5.4 with reasoning off - 2026-12-21

**Status:** done, branch `fix/openai-compatible-glm-5-4-forced-thinking`.
**Related plans:** `ai_plans/2026-12-21_14-13_provider-model-refresh.md`.
**Touched:** `packages/types/src/providers/zai.ts`, `src/api/providers/openai.ts`, `src/api/providers/zai.ts`; spec
`src/api/providers/__tests__/openai.spec.ts`; `.changeset/openai-compatible-glm-forced-thinking.md`.

## Symptom

A GLM-5.4 model used through the OpenAI Compatible provider (Z.ai's own endpoint, or a local vLLM or llama-swap server
serving it as `zai-org/GLM-5.4-FP8` and the like) fails every request with an API error once the user turns reasoning
off. GLM-5.3 in the same setup works.

## Vendor contract

[Deep Thinking](https://docs.z.ai/guides/capabilities/thinking) and [GLM-5.4](https://docs.z.ai/guides/llm/glm-5.4),
fetched 2026-12-21:

- "GLM-5.4, GLM-5.3 and GLM-5.3-Flash no longer support disabling thinking (an error will occur if the `thinking.type`
  parameter in the API request is set to `disabled`)."
- GLM-5.4: "`thinking.type` only supports `enabled`".
- GLM-5.2 still accepts `disabled`; for it `reasoning_effort` `none` or `minimal` also stop thinking.
- GLM-4.7 "uses forced thinking" when enabled, but is not in the list that rejects `disabled`.

Our Z.ai table (`packages/types/src/providers/zai.ts`) already encodes exactly this: GLM-5.3, GLM-5.4, GLM-5.3-Flash,
GLM-5.3-FlashX and GLM-5.3-FlashX-Legal list the efforts `low`, `high`, `max` without `disable` (`:202`, `:220` and
the Flash entries after them); GLM-5.2 lists `disable` (`:186`); the older models have only the binary toggle.

## Root cause

`isGLMForcedThinkingModel` (origin/main `src/api/providers/openai.ts:70-72`) was the literal
`modelId.toLowerCase().includes("glm-5.3")`. It caught the GLM-5.3 family, Flash variants included, by substring, but
not GLM-5.4, so with reasoning off `addGLMThinkingIfNeeded` (`:596`, `:605`) sent `thinking: { type: "disabled" }`
for GLM-5.4 and the API rejected the request. Every new always-reasoning model needed another literal here, separate
from the Z.ai table that the Z.ai handler already reads (`src/api/providers/zai.ts:101`).

## Fix

One rule, read from the Z.ai table, for both handlers:

- `packages/types/src/providers/zai.ts`: `zaiModelAlwaysReasons(info)` (an effort list without `disable`) and
  `findZaiModelInId(modelId)`, which returns the Z.ai record whose id the given id contains, longest id first, so
  local ids with an org prefix or a quantization suffix (`zai-org/GLM-5.4-FP8`, `GLM-5.3-NVFP4`) find their record and
  `glm-5.3-flash` wins over `glm-5.3`, `glm-5.2` over `glm-5`.
- `src/api/providers/openai.ts`: `isGLMForcedThinkingModel` looks the id up in the Z.ai table and applies
  `zaiModelAlwaysReasons`. The profile's own model info is still not used, as before: on this path it is user-supplied
  and usually carries no capability flags.
- `src/api/providers/zai.ts`: `canDisableReasoning` uses the same predicate instead of its inline copy.

A future always-reasoning Z.ai model now needs only its table entry (which the model refresh adds anyway); no id
literal anywhere else.

## Tests

`src/api/providers/__tests__/openai.spec.ts`, "GLM thinking" table, reasoning off:

- `zai-org/GLM-5.4-FP8` keeps `thinking: { type: "enabled" }` (the regression case; red on origin/main).
- `GLM-5.3-NVFP4` (replaces the bare `glm-5.3` case) and `glm-5.3-flashx` stay enabled.
- `GLM-5.2-NVFP4` still gets `thinking: { type: "disabled" }`.

Mutations, each run against `openai.spec.ts` and `zai.spec.ts`, code restored afterwards (86/86 green):

| Mutation                                    | Result                                              |
| ------------------------------------------- | --------------------------------------------------- |
| old literal `includes("glm-5.3")`           | GLM-5.4 case red                                    |
| no longest-first sort in `findZaiModelInId` | 4 red (5.3, 5.3-Flash, 5.3-FlashX, 5.4 match glm-5) |
| `zaiModelAlwaysReasons` ignores `disable`   | GLM-5.2 case red                                    |
| `zaiModelAlwaysReasons` always false        | 4 OpenAI Compatible cases and 2 Z.ai cases red      |

`vitest run --changed origin/main` in `src` and `packages/types`.

## Notes

- Ids that do not contain a Z.ai id (a llama-swap alias such as `glm54`) are not recognised, as before; the
  OpenAI Compatible path has nothing else to go on.
- `isGLMThinkingModel` (which GLM ids get the `thinking` field at all) is unchanged.
