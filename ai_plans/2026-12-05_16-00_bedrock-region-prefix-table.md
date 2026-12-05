# Bedrock inference profile per model and Region

**Status:** done, branch `fix/bedrock-region-prefix-table` (worktree `/tmp/roo-wt-bedrock-1205`), stacked on
`chore/provider-model-refresh-2026-12-05` (c50d89a8d).
**Related plans:** `ai_plans/2026-12-05_14-00_provider-model-refresh.md` (owner decision: a per-model region-prefix
table on its own branch).
**Touched:** `packages/types/src/providers/bedrock.ts`, `src/api/providers/bedrock.ts`,
`src/api/providers/bedrock/request.ts`, `src/api/providers/__tests__/bedrock.spec.ts`,
`webview-ui/src/components/settings/providers/Bedrock.tsx` and its spec, `webview-ui/src/i18n/locales/*/settings.json`.

## Problem

Sources, fetched 2026-12-05 by appending `.md` to the user-guide URLs: the model cards of every model in
`bedrockModels` (`docs.aws.amazon.com/bedrock/latest/userguide/model-card-*.html`, sections "Programmatic access" and
"Regional availability"), `models-region-compatibility.html`, `inference-profiles-support.html`,
`geographic-cross-region-inference.html`, `govcloud-us/latest/UserGuide/govcloud-bedrock.html`.

1. The default model fails in a new profile. The Opus 5.5 card: "In-Region inference with the bare model ID is
   available in `eu-west-2` (London) only. From any other Region, use a geo or global inference profile ID." Both
   `awsUseCrossRegionInference` and `awsUseGlobalInference` default to off, so a profile in `us-east-1` sent
   `anthropic.claude-opus-5-5` and got AWS's "on-demand throughput isn't supported". The same holds for every Claude
   model in the table outside its few In-Region Regions, for GPT-6.2, Grok 4.7, Ergo, GLM 5.4, Nova 2 Lite and
   DeepSeek R1 everywhere.
2. With cross-Region inference on, the prefix came from the Region name only (`AWS_INFERENCE_PROFILE_MAPPING`):
    - `ca-` gave `ca.` for every model, but only Haiku 5.5, Sonnet 5.5 and Nova Lite have a CA profile. Opus 5.5's US
      profile lists `ca-central-1` and `ca-west-1` as source Regions ("Geo: US ... ca-central-1 (Canada) |
      ca-central-1 (Canada), us-east-1 ...").
    - `ap-south-*` gave `apac.`, but Opus 5, Sonnet 5 and Haiku 4.5 use `in.` ("Geo: India", `in.anthropic.claude-opus-5`).
    - `us-gov-` gave `ug.`, which no AWS page names. The GPT-OSS and Nemotron cards name `us-gov.`
      ("US GovCloud CRIS Inference ID: `us-gov.openai.gpt-oss-120b-1:0`"), and a GovCloud ARN in our own spec
      (commit eac0d62cf) uses `us-gov.anthropic...`.
    - `sa-` gave `sa.`, which no page names either.
    - A model with no profile at all (Qwen, MiniMax, Mistral Large 3, DeepSeek V3.2, Kimi K2) still got a prefix.
3. Stripping a prefix (cost lookup of a custom ARN, a prompt router's invoked model) knew neither `in.` nor
   `us-gov.`, so such ids were priced with the unknown-model stand-in.

## Fix

Data, in `packages/types/src/providers/bedrock.ts`:

- `BEDROCK_GEO_PREFIXES` (`us`, `us-gov`, `ca`, `eu`, `apac`, `au`, `jp`, `in`) and the type `BedrockGeoPrefix`.
- `BEDROCK_INFERENCE_PROFILES`: per model id, `inRegion` (Regions serving the bare id on bedrock-runtime), `geo`
  (prefix to source Regions, from each card's "Geo inference details" tables) and `global`. A listed model missing
  from the table is In-Region only. Shared Region lists (`US`, `US_CA`, `EU`, `AU`, `JP`, `IN`, the Nova lists...) keep
  it short. `ca` is listed before `us`, so a Canadian Region keeps its data in Canada when the model has a CA profile.
- `BEDROCK_GLOBAL_INFERENCE_MODEL_IDS` is gone; `global: true` in the table replaces it (same 22 models).
- `AWS_INFERENCE_PROFILE_MAPPING` became `BEDROCK_REGION_NAME_GEO_PREFIXES`, used only for model ids missing from
  `bedrockModels`; `ug.` became `us-gov`, `sa.` went.

Resolution, in one function `inferenceModelId(baseModelId, region, settings)` (`bedrock/request.ts`), called from
`AwsBedrockHandler.getModel` for a model chosen by id (an ARN is still sent as is):

| Model                          | Global on, profile exists | Cross-Region on        | Both off                                                           |
| ------------------------------ | ------------------------- | ---------------------- | ------------------------------------------------------------------ |
| listed, geo profile for Region | `global.`                 | the model's geo prefix | bare id where the Region serves it In-Region, otherwise geo prefix |
| listed, no geo profile         | `global.`                 | bare id                | bare id                                                            |
| not in `bedrockModels`         | bare id                   | Region-name guess      | bare id                                                            |

A profile without a Region yet (the registry resolves its model too) gets the bare id. `parseBaseModelId` strips any `BEDROCK_GEO_PREFIXES` entry or `global.`. The settings form reads `global` from the
table; under the cross-Region checkbox a new line (`awsCrossRegionDescription`, all 18 locales) says what off now
means: "Sends every request through the inference profile of your Region's geography. When off, that profile is used
only for models your Region does not serve directly." Unchecked used to mean "the bare id"; now data may leave the
Region, inside its geography, for a model the Region cannot serve.

## Tests

- `src/api/providers/__tests__/bedrock.spec.ts`: one table of 20 cases (Region, model, cross-Region flag, sent id):
  Opus 5.5 from `us-east-1`, `eu-west-2`, `ca-central-1`, `ap-south-1`; Haiku 5.5 from `ca-central-1` (`ca.`); Opus 5
  from `ap-south-1` (`in.`) and `ap-northeast-2` (In-Region); Nova Pro from `us-east-1`/`us-east-2` with and without
  the flag; GPT-OSS 120B in both GovCloud Regions; Qwen3 Coder Next with the flag (no profile); the unknown-id guess.
  The GovCloud ARN case is now priced as Sonnet 4.6. Expectations of requests from `us-east-1` with Sonnet 4.6,
  Haiku 4.5 and Opus 4.8 changed to their `us.` ids, which is what AWS accepts there.
- `webview-ui/.../Bedrock.spec.tsx`: the global checkbox shows for Opus 5.5, not for Nova Pro.
- Mutations (each restored): ignoring `inRegion` (cross-Region flag only) 24 red; ignoring the flag 3 red; `us` before
  `ca` for Haiku 5.5 1 red; `us-gov` not stripped 1 red; unknown-id branch keyed on the profile table 1 red; webview
  checking the entry instead of `global` 1 red.
- `check-types` in packages/types, src, webview-ui; vitest `--changed chore/provider-model-refresh-2026-12-05` in
  each: types 684, webview-ui 2165 pass; src 7675 pass, 14 fail, all in `extensionMap.realWasm.spec.ts`, which needs a
  built `src/dist` that a fresh worktree lacks. `provider-definitions.spec.ts` resolves a Bedrock model with no Region
  (the registry does that for a profile not set up yet); a mutation passing `awsRegion` unchecked turns it red.

## Open items

- **Listed model, Region with neither In-Region nor a geo profile, global inference off** (for example Opus 5.5 from
  `ap-south-1` or `sa-east-1`; Fable, Mythos, GPT-6.2 and Grok outside the US and Canada; Ergo and GLM 5.4 outside
  the US): the cards offer
  only `global.` there. We send the bare id, which AWS rejects, as before. Falling back to `global.` would move data
  out of the geography, so it is the owner's call (automatic global, or a settings hint for such a model and Region).
- **Claude and Grok in GovCloud**: the cards mark Geo as supported in `us-gov-east-1`/`us-gov-west-1` but name no
  profile id, so the table has none and the bare id is sent. The `us-gov.anthropic...` ARN in our spec suggests the
  prefix; add it once AWS documents it or the owner confirms it.
- **Unlisted model ids** keep the Region-name guess when cross-Region inference is on (now `us-gov`, no `sa`). The
  alternative is the bare id; the guess helps a user who types a new Claude id before the catalog has it.
- Global availability per source Region is not modelled (Ergo is not served from `ap-east-1` or the `me-*` Regions,
  GPT-6.2 not from `me-south-1`, Grok not from `ca-west-1`); AWS rejects such a request with global inference on.
- Prices: Claude, GPT and Grok rows carry the Global rate; geo and In-Region requests bill 10% more. More requests now
  use geo profiles by default, so the shown cost of those is 10% low (unchanged since the refresh plan).
- Doc inconsistencies kept out of the table: the Nova Micro card's at-a-glance table marks Geo in five APAC Regions
  but names only the US and EU profiles; `models-region-compatibility` lists fewer In-Region Regions than the cards
  for MiniMax, DeepSeek V3.2, GPT-OSS and Nemotron (no effect on the prefix, none of them has a geo profile there).
- Every catalog refresh must update `BEDROCK_INFERENCE_PROFILES` for new Bedrock models; a model left out is treated
  as In-Region only.
