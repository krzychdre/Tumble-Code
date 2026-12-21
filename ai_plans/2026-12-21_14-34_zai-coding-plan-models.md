# Z.ai Coding Plan lines list only the plan's models

**Status:** done on branch `fix/zai-coding-plan-models`
**Related plans:** `2026-12-21_14-13_provider-model-refresh.md` (open item "Z.ai Coding Plan accepts only GLM-5.4,
GLM-5.3 and GLM-5.3-Flash")
**Touched:** `packages/types/src/providers/zai.ts`, `packages/types/src/provider-model-selection.ts`,
`packages/types/src/providers/index.ts`, `webview-ui/src/components/settings/ApiOptions.tsx`,
`webview-ui/src/components/settings/utils/providerModelConfig.ts`, `webview-ui/src/components/settings/constants.ts`
(comment); tests `packages/types/src/__tests__/zai-api-line.spec.ts`, `packages/types/src/__tests__/provider-models.spec.ts`,
`src/api/providers/__tests__/zai.spec.ts`, `src/api/providers/__tests__/chat-completions-characterization.spec.ts`,
`src/api/providers/__tests__/cancellation-contract.spec.ts`, `src/api/providers/__tests__/error-contract.spec.ts`,
`webview-ui/src/hooks/models/__tests__/useSelectedModel.spec.ts`,
`webview-ui/src/components/settings/utils/__tests__/providerModelConfig.spec.ts`

## Symptom

The International Coding and China Coding lines (the GLM Coding Plan endpoints `/api/coding/paas/v4`) offered the
whole regional model table: 22 international models, 23 mainland ones. The plan serves three. Any other model fails
with a Coding Plan key (the FAQ names error 1113 "Insufficient Balance" for calls outside the plan's conditions).
International Coding is also the line of a profile with no line set, so it is the common case.

A second, older gap: the settings model picker showed the international table on every line, so the China lines
missed GLM-5-Turbo and GLM-5V-Turbo there although the request and the model info already used the mainland table.

## Sources (fetched 2026-12-21)

- <https://docs.z.ai/devpack/overview>: "All plans support GLM-5.4, GLM-5.3 and GLM-5.3-Flash."
- <https://docs.z.ai/devpack/faq>: "Only the following three models can be called: GLM-5.4, GLM-5.3, GLM-5.3-Flash."
- <https://docs.z.ai/devpack/latest-model>: ids `glm-5.4`, `glm-5.3-flash` in lower case; OpenAI endpoint
  `https://api.z.ai/api/coding/paas/v4`.
- <https://docs.bigmodel.cn/cn/coding-plan/overview> and `/faq`: the same three models (`GLM-5.4`, `GLM-5.3`,
  `GLM-5.3-Flash`); `/latest-model`: `glm-5.4`, `glm-5.3-flash`, endpoint `https://open.bigmodel.cn/api/coding/paas/v4`.

Both Coding Plan lines therefore serve `glm-5.4`, `glm-5.3`, `glm-5.3-flash`.

## Root cause

`zaiModelCatalog` chose the table by region only (`isZaiChinaLine`): a Coding line and the API line of the same
region shared one table. The settings picker read `MODELS_BY_PROVIDER.zai`, the international table, for every line.

## Fix

- `zaiApiLineConfigs` (one table, `packages/types/src/providers/zai.ts`) now holds each line's `models` and
  `defaultModelId` next to its URL. The Coding lines take `codingPlanModels(<regional table>)`, the three plan models
  with the region's prices and limits; the API lines keep the full regional table. The `zaiApiLine` helper types the
  default as a key of the line's own models, so a default outside the set does not compile.
- `zaiModelCatalog` reads the line's config; the request, the settings hook and the CLI (through
  `resolvePortableProviderModel`) all go through it.
- `getProviderDefaultModelId("zai", settings)` takes the line's default instead of an `isChina` flag; `ApiOptions`
  passes the profile. `isZaiChinaLine` stays for the API key page link.
- The settings picker (`getStaticModelsForProvider`) shows the line's models for Z.ai, like
  `getDefaultModelIdForProvider` already did for the default.
- CLI: no own Z.ai handling. Its context-window gauge resolves through `resolvePortableProviderModel`, so it follows
  the line automatically; nothing to change.

## Profiles with a model the line no longer lists

No migration. The catalog's unknown-model policy for Z.ai is `keep-id` (`resolveCatalogModel`):

- The request sends the saved id unchanged and sizes it with the line's default model (`glm-5.4`: context window,
  output cap, reasoning effort, prices). The default is always in the line's set, so the stand-in is always defined;
  nothing can crash. Z.ai then answers with its own error, as it did before this change.
- The settings view shows the unknown-model warning ("The model ... is not in this provider's model list ...") and the
  picker lists the three plan models, so one click fixes the profile.
- Changing the line in the form does not reset the model; the same warning appears.

## Tests

- `zai-api-line.spec.ts`: each line (and an unset line) lists exactly its ids, each entry the region's own record.
- `zai.spec.ts`: line table checks `glm-5.3` per line; new case: a Coding line keeps `glm-4.6` as the request's model
  and sizes it with the default model's info. The shared `handlerFor` now uses International API, the line that lists
  every model the thinking and request cases use.
- `useSelectedModel.spec.ts`: per-line prices via `glm-5.3`; `glm-4.6` is unknown exactly on the Coding lines.
- `providerModelConfig.spec.ts`: the picker shows the line's models for every Z.ai line.
- `chat-completions-characterization`, `cancellation-contract`, `error-contract`: their `glm-4.6` handler moved to
  International API, which still lists it, so the snapshots stay unchanged.
- Dropped `provider-models.spec.ts` "uses the mainland Z.ai default for China": the `isChina` option is gone, and a
  per-line default check could not fail while every line defaults to `glm-5.4`.
- Mutations: Coding line with the full table turned 2 cases red in `zai-api-line.spec`, 1 in `zai.spec`, 2 in
  `useSelectedModel.spec`; the picker without its Z.ai branch turned 3 line cases red in `providerModelConfig.spec`;
  a Coding default of `glm-4.5` fails `tsc` (`Type '"glm-4.5"' is not assignable to type '"glm-5.4" | "glm-5.3" |
"glm-5.3-flash"'`).
- `vitest run --changed origin/main`: types 684, webview 2088 and CLI 968 tests pass; src 7795 pass, the 14 failures
  are all `extensionMap.realWasm.spec.ts` (ENOENT on `src/dist/*.wasm`, the worktree has no build), unrelated.
  `pnpm check-types` and `knip` clean.

## Notes

- The Coding lines keep the per-token prices of the regional tables, so the cost shown is the API list price, not
  Coding Plan credits (unchanged behaviour).
- `providerModelDefinitions.zai` and `MODELS_BY_PROVIDER.zai` stay the International API table: they feed the
  provider-switch validation in `ApiOptions` and the static-provider checks, which do not know the line.
