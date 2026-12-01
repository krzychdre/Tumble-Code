# One-shot completions send the profile's reasoning settings

**Status:** fixed on `fix/one-shot-completion-reasoning`
**Related plans:** `2026-11-29_11-48_dream-duplicates-and-contradictions.md`, `2026-09-25_memory-writers-single-shot.md`
**Touched:** `src/api/providers/{openai,deepseek,base-openai-compatible-provider,anthropic,minimax,bedrock,gemini,mistral,xai}.ts`
and their specs.

## Symptom

Memory writes and the dream ask one-shot questions through `completePrompt` / `completePromptWithUsage`. On
2026-11-29 the owner wanted those questions to think at a low level, set in the writer's profile. The OpenAI
compatible handler (`openai.ts`) sent no reasoning field in its one-shot request, so the profile's reasoning effort
reached only chat, never the memory writers. Measured on epyc with `Qwen3.8-27B` and one dream question: no effort
5373 output tokens in 28 s, `reasoning_effort: "low"` 1733 tokens in 9 s, thinking off 591 tokens in 4 s.

## Decision

The one-shot path sends the same reasoning fields as `createMessage`, read from the profile. Nothing is forced for
memory writers: the owner sets the level in the profile.

## Survey of every handler

| Handler                                          | Gap in the one-shot                                                           | Fix                                                                                 |
| ------------------------------------------------ | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `OpenAiHandler`                                  | no `reasoning_effort`, no GLM `thinking`                                      | `addOneShotReasoning` adds both                                                     |
| `DeepSeekHandler` (inherits the OpenAI one-shot) | no `thinking`, no DeepSeek effort scale                                       | overrides `addOneShotReasoning` with the `thinkingParams` that `createMessage` uses |
| `ZAiHandler` (inherits the base one-shot)        | the base sent only the binary switch, which no Z.ai model has                 | the base one-shot sends `getExtraStreamParams()`, like its stream                   |
| `AnthropicHandler`                               | `thinking: undefined`, `max_tokens` fixed at 8192                             | same `thinking` and `max_tokens` as chat                                            |
| `MiniMaxHandler`                                 | no adaptive `thinking`, fixed `max_tokens`                                    | same as chat                                                                        |
| `AwsBedrockHandler`                              | no thinking fields; read `content[0]`, which is reasoning when thinking is on | same thinking fields; reads the text block                                          |
| `GeminiHandler` (and `VertexHandler`)            | no `thinkingConfig`, no `maxOutputTokens`                                     | same as chat                                                                        |
| `MistralHandler`                                 | no `reasoningEffort`                                                          | same as chat                                                                        |
| `XAIHandler`                                     | no `reasoning`                                                                | same as chat                                                                        |

Already equal on both paths: Anthropic Vertex, Moonshot, Qwen Code, OpenAI Native, OpenAI Codex, OpenRouter. No
reasoning on either path: LiteLLM, LM Studio, Ollama, VS Code LM.

## Tests

Each fixed handler's one-shot test asserts the reasoning fields next to the streamed request; every new assertion
was checked by removing the new line and seeing the test fail.
