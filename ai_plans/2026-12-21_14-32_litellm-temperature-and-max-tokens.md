# LiteLLM: temperature only when set, max_tokens for every model

**Status:** done on branch `fix/litellm-temperature-and-completion-tokens`
**Related plans:** `2026-12-21_14-13_provider-model-refresh.md` (owner decision: own branch for LiteLLM temperature
and `max_completion_tokens`)
**Touched:** `src/api/providers/lite-llm.ts`, `src/api/providers/router-provider.ts`,
`src/api/providers/fetchers/litellm.ts`, `src/api/transform/model-params.ts`,
`src/api/providers/__tests__/lite-llm.spec.ts`, `src/api/providers/fetchers/__tests__/litellm.spec.ts`,
`src/api/transform/__tests__/model-params.spec.ts`, `.changeset/litellm-temperature-and-max-tokens.md`

## Symptom

- Every LiteLLM request carried `temperature: 0` (or the user's value) unless the id started with `openai/o3-mini`,
  a model OpenAI has shut down. The LiteLLM default model is `claude-sonnet-5-5`. For Claude 4.7 and later the proxy
  answers any temperature other than 1 with a 400 ("does not support temperature=0. Only temperature=1 is
  supported"), unless the proxy runs with `drop_params`. OpenAI o-series and GPT-5/GPT-6 models behave the same way
  while reasoning is on.
- GPT-5.x ids got `max_completion_tokens`, GPT-6.x ids `max_tokens`, decided by a regex on the name we send.

## Root cause

- `src/api/providers/router-provider.ts:91-93` (on `origin/main`): `supportsTemperature(modelId)` returned
  `!modelId.startsWith("openai/o3-mini")`; `lite-llm.ts:223` and `:263` sent `this.options.modelTemperature ?? 0`
  whenever it was true. The model info's `supportsTemperature` was never read, and `reasoningParams`
  (`lite-llm.ts:126`) called `getModelParams` with `defaultTemperature: 0` but used only its reasoning part.
- `src/api/transform/model-params.ts:157`: the `openai` format decided temperature by the ids `o1`/`o3-mini` only,
  so `supportsTemperature: false` in a model info had no effect there (the `anthropic` and `openrouter` formats
  honour it).
- `lite-llm.ts:54-58`, `:191`, `:218`, `:254`, `:269`: `isGpt5` (`/\bgpt-?5(?!\d)/i`) picked
  `max_completion_tokens`. The id we send is the proxy's `model_name`, an alias the admin chooses; the upstream model
  is `litellm_params.model`, which we never see.

What the proxy does (LiteLLM `main`, read 2026-12-21):

- `/v1/model/info` fills `model_info` from `litellm.get_model_info`, which carries `supported_openai_params`
  (`litellm/utils.py` `_build_model_info`). The cost map's `supports_sampling_params` flag (false for Claude Sonnet 5,
  Sonnet 5.5, Opus 4.7 and later, Fable) is left out on purpose (`_PUBLIC_MODEL_INFO_KEYS`, with a TODO).
- `supported_openai_params` keeps `temperature` for every Anthropic model, o-series and GPT-5/6 model, because
  temperature 1 is accepted (`anthropic/chat/transformation.py` `get_supported_openai_params`,
  `anthropic/common_utils.py` `_apply_sampling_param`). It leaves it out for, among others, the GPT-5 search models.
  So no `/v1/model/info` field says "rejects a non-default temperature" for Claude 4.7+.
- By default the proxy raises on an unsupported param; `drop_params` drops it instead
  (docs.litellm.ai/docs/completion/drop_params).
- `max_tokens` is accepted for every provider in the translated-params table (docs.litellm.ai/docs/completion/input);
  `max_completion_tokens` is not (Replicate, Anyscale, Aleph Alpha, NLP Cloud, Petals). The OpenAI and Azure
  o-series and GPT-5/GPT-6 configs rename `max_tokens` to `max_completion_tokens`
  (`openai/chat/o_series_transformation.py`, `openai/chat/gpt_reasoning_transformation.py`, chosen by the deployment's
  model name with markers `gpt-5`, `gpt-6`).

## Fix

- One rule for temperature, the shared one: `LiteLLMHandler.requestParams` takes temperature and reasoning from
  `getModelParams` with `defaultTemperature: undefined`. A temperature goes out only when the user sets one (or a
  model info sets `defaultTemperature`), and never when the model info has `supportsTemperature: false`. This is the
  OpenAI Compatible provider's behaviour (`openai.ts` `temperatureParam`).
- `getModelParams`, `openai` format: `supportsTemperature === false` drops the temperature, as in the `anthropic` and
  `openrouter` formats. The other `openai`-format callers send the same requests as before: OpenAI native, OpenAI
  Compatible and Moonshot build their temperature with their own flag check, Codex sends none, and the xAI, Mistral
  and DeepSeek tables set no `supportsTemperature: false`.
- LiteLLM fetcher: `supportsTemperature: false` when `supported_openai_params` is a list without `temperature`.
- `max_tokens` for every model; the proxy renames it for OpenAI reasoning models by the deployment's model, which
  covers GPT-6 and later without an id list on our side. `isGpt5` removed.
- `RouterProvider.supportsTemperature` (the `openai/o3-mini` check) removed; LiteLLM was its only caller and the
  shared rule covers it.

## Tests

- `lite-llm.spec.ts`: the default request has no temperature; the temperature table (user value, none by default,
  none for a model info with `supportsTemperature: false`) on both request kinds; `gpt-5.5` gets `max_tokens` and no
  `max_completion_tokens` on both request kinds. The old GPT-5 id table and the o3-mini row are gone.
- `fetchers/__tests__/litellm.spec.ts`: `supported_openai_params` without `temperature`, with it, and null.
- `model-params.spec.ts`: the `openai` format with `supportsTemperature: false` sends no temperature (was 0.5,
  "decides by id only").
- Before the fix the four new LiteLLM cases, the fetcher case and the model-params row were red.
- Mutations, each red then restored: `defaultTemperature: 0` back in `requestParams` (2 LiteLLM cases);
  the `supportsTemperature` check removed from `getModelParams` (LiteLLM and model-params cases); the fetcher never
  setting the flag (fetcher case); a `gpt-?5` switch to `max_completion_tokens` (GPT-5 case).
- `vitest run --changed origin/main` in `src`; `pnpm check-types`; `knip`.

## Notes

- A temperature the user sets explicitly still reaches Claude 4.7+ and OpenAI reasoning models, and the proxy rejects
  it unless `drop_params` is on: `/v1/model/info` does not expose `supports_sampling_params`. If LiteLLM starts
  projecting it, the fetcher can map it to `supportsTemperature`.
- A proxy older than the GPT-5 `max_tokens` rename (LiteLLM issue 13381, August 2025) would now reject `max_tokens`
  for GPT-5. Such proxies also predate GPT-6.
- The `o1`/`o3-mini` id check in `getModelParams` stays; whether those ids still need it belongs to the OpenAI catalog
  refresh.
