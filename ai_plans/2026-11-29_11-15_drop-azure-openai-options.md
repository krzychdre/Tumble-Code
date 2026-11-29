# Drop the Azure OpenAI special handling (provider and code-index embedder)

Status: done

Touched:

- `src/api/providers/openai.ts`, `src/api/providers/deepseek.ts` (comment)
- `packages/types/src/provider-config/shared.ts`, `packages/types/src/providers/openai.ts`,
  `packages/types/src/provider-profile.ts`
- `webview-ui/src/components/settings/providers/OpenAICompatible.tsx`, 18 `settings.json` locales
- `src/services/code-index/embedders/openai-compatible.ts`
- specs: `openai.spec.ts`, `provider-profile.spec.ts`, `openai-sdk-embedders.spec.ts`, the `openai` module mocks of `compact-off-golden.spec.ts` and
  `compact-tools.spec.ts`; schema snapshots

## Symptom

The OpenAI Compatible form showed "Use Azure" and "Set Azure API version". The owner asked whether they were still
needed.

## What was happening

`createClient()` in `src/api/providers/openai.ts` picked one of three clients:

- any `*.azure.com` host, or `openAiUseAzure`: `AzureOpenAI` with `apiVersion` = `azureApiVersion` or
  `2024-08-01-preview`;
- a `*.services.ai.azure.com` host: `OpenAI` with an `api-version` query (`2024-05-01-preview` by default) and the
  request path `/models/chat/completions`;
- everything else: `OpenAI`.

Microsoft's v1 API (since August 2025,
[API version lifecycle](https://learn.microsoft.com/en-us/azure/foundry/openai/api-version-lifecycle)) takes the
plain `OpenAI` client with base URL `https://<resource>.openai.azure.com/openai/v1/` (or
`https://<resource>.services.ai.azure.com/openai/v1/`), with no `api-version` and no deployment in the path. The
`azure-ai-inference` SDK retired on 2026-08-26.

Running the real `openai` 7.52 package with a recording `fetch` showed what the host check did to a v1 base URL:

| Client                                                   | Request URL                                                                         |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `AzureOpenAI` (our auto-detection), base `.../openai/v1` | `.../openai/v1/deployments/<model>/chat/completions?api-version=2024-08-01-preview` |
| `OpenAI`, base `.../openai/v1`                           | `.../openai/v1/chat/completions`                                                    |

`AzureOpenAI.buildRequest` inserts `/deployments/<model>` whenever the base URL has no `deployments` segment, so the
address Microsoft documents could not work, and no setting turned the detection off.

## Fix

- One `new OpenAI({ baseURL, apiKey, defaultHeaders, timeout, fetch })` for every base URL; `AzureOpenAI`,
  `_isAzureAiInference`, the Inference request path and both default API version constants are gone.
- `openAiUseAzure` and `azureApiVersion` leave the strict config schema and join
  `REMOVED_PROVIDER_SETTINGS_KEYS`. `migrateRemovedProviderSettings` now drops every listed key, so stored profiles,
  imports and the global-state copy that `ContextProxy.migrateRemovedProviderState` cleans still parse.
- The two checkboxes and their i18n keys are removed.
- The OpenAI Compatible embedder of the code index drops its Azure deployment URL pattern (`/deployments/<name>/embeddings`,
  already covered by the generic `/embeddings` pattern) and the `api-key` header it sent to every full endpoint URL.
  A full URL is still posted as is, with the key as `Authorization: Bearer`; Azure takes the v1 base URL, to which
  the SDK appends `/embeddings`.

## Failure surface (before/after)

| Profile                                             | Before                                     | After                             |
| --------------------------------------------------- | ------------------------------------------ | --------------------------------- |
| `https://<res>.openai.azure.com/openai/v1`          | `AzureOpenAI`, `/deployments/...` path     | plain client, documented route    |
| `https://<res>.openai.azure.com/openai` (dated API) | worked                                     | the user must append `/v1`        |
| proxy + "Use Azure" (dated API)                     | worked                                     | point the proxy at the v1 route   |
| `https://<res>.services.ai.azure.com/models`        | `/models/chat/completions` + `api-version` | the user switches to `/openai/v1` |
| embedder, full Azure deployment URL + key           | `api-key` header                           | use the v1 base URL               |
| stored profile with the old keys                    | n/a                                        | keys dropped on read and save     |

## Tests

- `openai.spec.ts`: the plain-client config case is parametrized with an Azure v1 base URL. Mutation: re-adding a
  host-based path rewrite for `.azure.com` turned it red.
- `provider-profile.spec.ts`: a stored config with both Azure keys reads as `{}`. Mutation: taking the keys off
  `REMOVED_PROVIDER_SETTINGS_KEYS` turned it red (strict schema rejects the envelope).
- `openai-sdk-embedders.spec.ts`: the full-endpoint request pins its exact headers (Bearer only); the Azure URL cases
  and the `deployments.example.com` host case went with the pattern.

## Caveats

- Breaking for users of the dated API: their base URL needs `/openai/v1`. The changeset says so.
- Microsoft's v1 page shows an API key passed to the plain client (sent as `Authorization: Bearer`). Not tested
  against a live Azure resource.
- The embedder keeps the generic full-URL mode (Databricks `/serving-endpoints/<name>/invocations`, `/embeddings`,
  `/embed`), which is not Azure-specific.
