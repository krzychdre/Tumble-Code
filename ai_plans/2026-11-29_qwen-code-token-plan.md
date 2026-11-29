# Qwen Code provider: Alibaba Token Plan API key instead of Qwen OAuth

Status: done (branch `fix/qwen-code-token-plan`), owner decision 2026-11-29.

## Touched

- `src/api/providers/qwen-code.ts` (on `BaseOpenAiCompatibleProvider`), `src/shared/checkExistApiConfig.ts`,
  `src/core/config/ContextProxy.ts` (old base URL values in the live global-state copy)
- `packages/types/src/providers/qwen-code.ts` (catalog, endpoint constants), `provider-config/configs.ts`,
  `provider-config/index.ts`, `provider-validation.ts`, `provider-descriptors.ts`, `provider-registry.ts` (label),
  `provider-profile.ts` (removed key, replaced base URL values)
- `webview-ui/src/components/settings/providers/QwenCode.tsx` (deleted), `providers/index.ts`,
  `provider-ui-registry.tsx`, 18 `settings.json` locales
- `apps/cli/src/lib/utils/provider-types.ts`, `apps/cli/src/commands/cli/run.ts` (comment), `apps/cli/README.md`,
  `docs/09-environment-variables.md`
- specs: `src/api/providers/__tests__/qwen-code.spec.ts`; deleted `qwen-code-native-tools.spec.ts` and
  `qwen-code-token-refresh.spec.ts`; the Qwen rows of `cancellation-contract`, `error-contract` and
  `chat-completions-characterization` (row and its 8 snapshots dropped); `provider-test-helpers.ts`
  (`extraClientFields` gone); `provider-profile.spec.ts`, `provider-validation.spec.ts`,
  `provider-descriptors.spec.ts`, schema snapshots; `ContextProxy.spec.ts`; `checkExistApiConfig.spec.ts`; CLI
  `run.test.ts`; webview `provider-forms.table`, `provider-validation-registry`, `providerModelConfig`,
  `ApiOptions.provider-filtering`, `text-field.call-sites` (Qwen OAuth path case dropped)

## Symptom

The provider signed in through the Qwen OAuth device flow (chat.qwen.ai, client id `f0304373...`, credentials read from
`~/.qwen/oauth_creds.json` or `qwenCodeOauthPath`). QwenLM's own docs
(`docs/users/qwen-serve.md` in github.com/QwenLM/qwen-code, line 1167) say:

> Qwen OAuth free tier was discontinued on 2026-04-15. The `qwen-oauth` examples below are a reference for the legacy
> device-flow protocol.

## Which plan

Alibaba Cloud Model Studio sells two subscriptions for coding tools, both with `sk-sp-` keys. The Token Plan is the
current one: the documentation menu lists "Token Plan" first and the older plan as "Coding Plan (legacy)"
(alibabacloud.com) and "Coding Plan（旧版）" (help.aliyun.com), and the China pages advertise "Token Plan 模型订阅计划
NEW". The keys are not interchangeable: the Token Plan FAQ lists `401 InvalidApiKey: Invalid API-key provided.` for
"Used a pay-as-you-go API key or a Coding Plan key by mistake" and `401 invalid access token or token expired` for
"Used the Coding Plan or another billing mode Base URL by mistake".

Coding tools are the intended use. Token Plan FAQ: "Does Token Plan support third-party tools such as Cursor, Claude
Code, and Cline? Yes. Token Plan is compatible with the OpenAI and Anthropic protocols. Any tool that supports a custom
Base URL and API key can connect." The permissions page limits it to "interactive use only in coding tools and agent
tools" and forbids "automation scripts, custom application backends, or any non-interactive batch call scenarios".

## Sources (fetched 2026-11-29)

- Token Plan overview, https://www.alibabacloud.com/help/en/model-studio/token-plan-overview (updated 2026-11-23);
  Personal Edition, `/token-plan-personal-overview`; Team Edition, `/token-plan-team-overview`; FAQ, `/token-plan-faq`;
  permissions and usage policy, `/token-plan-permissions-and-usage`.
- Generic integration guide, https://www.alibabacloud.com/help/en/model-studio/more-tools: OpenAI base URL
  `https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1`, Anthropic base URL `.../apps/anthropic`.
  China page, https://help.aliyun.com/zh/model-studio/more-tools: `https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1`.
  Personal Edition is "currently available only in the Singapore region" (international) and "华北2（北京）" (China).
- Models: Personal Edition text models qwen4-max, qwen3.8-max, qwen3.8-flash, qwen3.7-max, qwen3.7-plus,
  qwen3.6-flash, deepseek-v4.1-flash, deepseek-v4.1-flash-1017, deepseek-v4-pro, deepseek-v4-pro-0813,
  deepseek-v4-flash-0731, glm-5.3, glm-5.2 (plus `auto`); Team Edition adds qwen3.6-plus, kimi-k2.7-code, kimi-k2.6,
  kimi-k2.5, glm-5.1, glm-5, MiniMax-M2.5. A Personal key on a Team-only model gets `403 AccessDenied.Unpurchased`.
- OpenCode page, https://www.alibabacloud.com/help/en/model-studio/opencode, Token Plan Personal and Team blocks:
  context window, output limit and image input per model.
- Thinking: https://www.alibabacloud.com/help/en/model-studio/deep-thinking (hybrid or thinking-only per model, server
  default) and the `enable_thinking` and `reasoning_effort` entries of
  https://www.alibabacloud.com/help/en/model-studio/qwen-api-via-openai-chat-completions (levels and defaults per
  model).
- Upstream preset `packages/core/src/providers/presets/alibaba-token-plan.ts`: both base URLs, env key
  `BAILIAN_TOKEN_PLAN_API_KEY`, qwen3.7-plus first (the default).

## Change

- Settings: `qwenCodeApiKey` (secret, in `providerCredentialFields`, so it lands in secret storage and the CLI key
  lookup by derivation) and `qwenCodeBaseUrl` (enum of the Singapore and Beijing endpoints, Singapore when unset, the
  Moonshot pattern). Validation is the plain API-key rule; the descriptor form replaces the hand-written OAuth form,
  with the get-key link following the endpoint (the Personal Edition key page of each region's console).
- Handler: `BaseOpenAiCompatibleProvider` on the chosen endpoint, Bearer key, plus the thinking fields the catalog
  asks for:
    - `supportsReasoningBinary` (the hybrid models without an effort ladder: qwen3.7-max/plus, qwen3.6-plus/flash,
      deepseek-v4.1-flash-1017, kimi-k2.6/k2.5): `enable_thinking` from the reasoning checkbox, sent both ways because
      the server default differs per model.
    - an effort list (qwen4-max, qwen3.8-max/flash, the DeepSeek V4 models, the GLM-5 family): `reasoning_effort`, the
      chosen level or the model default when the model does not list the chosen one; `enable_thinking: false` when the
      user picks "None" and the list has "disable". glm-5.3 has no "disable" (Alibaba: "enable_thinking only supports
      true; passing false will cause the API request to fail") and always gets an effort.
    - neither (kimi-k2.7-code, MiniMax-M2.5, thinking-only): no field.
      `completePrompt` sends the same fields.
- Catalog: the Personal and Team text models listed above with the documented limits; Team-only models say so in their
  description. Default qwen3.7-plus (both editions, upstream's first). Label "Qwen Code (Token Plan)"; service link to
  the Token Plan overview.
- CLI: `BAILIAN_TOKEN_PLAN_API_KEY` and `BAILIAN_TOKEN_PLAN_BASE_URL`; qwen-code is not keyless.
- Deleted: the OAuth flow, credentials-file reading and writing, the 401 refresh retry, `qwenCodeOauthPath`, the
  `QwenCode` form, the `qwenCodeOauthPath` validation message (18 locales).

## Migration

`qwenCodeOauthPath` is in `REMOVED_PROVIDER_SETTINGS_KEYS`, so a stored or exported profile and the live global-state
copy load and save without it (strict schemas). Nothing replaces it: the user pastes the key. A profile whose model is
no longer in the catalog keeps it (owner decision 5); the settings warn that the id is unknown.

`qwenCodeBaseUrl` is an enum, so the two Alibaba Coding Plan endpoints
(`https://coding-intl.dashscope.aliyuncs.com/v1`, `https://coding.dashscope.aliyuncs.com/v1`) would make a stored
profile unreadable. `REPLACED_PROVIDER_SETTINGS_VALUES` in `provider-profile.ts` maps each to the Token Plan endpoint
of the same region, and `migrateRemovedProviderSettings` applies it wherever it drops removed keys (stored profiles,
saved flat settings). `ContextProxy.migrateRemovedProviderState` runs it on every start, so the live copy in global
state is rewritten too. A Coding Plan key does not work on the Token Plan endpoint; the user pastes a Token Plan key.

## Tests

- `qwen-code.spec.ts` stubs only `fetch` (real OpenAI SDK): URL per endpoint, `Authorization: Bearer <key>`, default
  model, the thinking fields per catalog kind and setting (checkbox on and unset, default effort, chosen effort, an
  effort the model does not list, "None" on a model with and without "disable", a thinking-only model), the same
  fields in `completePrompt`.
- `provider-profile.spec.ts`: a qwen-code profile with `qwenCodeOauthPath` reads without it; a profile on either
  Coding Plan endpoint reads with the Token Plan endpoint of the same region.
- `ContextProxy.spec.ts`: a Coding Plan URL in global state is rewritten at start-up.
- `provider-forms.table.spec.tsx`: the key field and the get-key link for both endpoints.
- Mutations (each turned the named test red, then restored): ignoring `qwenCodeBaseUrl`; not passing the key;
  `enableReasoningEffort !== false` instead of `=== true`; accepting an effort the model does not list; sending
  `enable_thinking: false` to a model without "disable"; dropping the fields from `completePrompt`; a wrong default
  effort in the catalog; dropping one URL mapping; not applying the replacements; the old early return in
  `ContextProxy`; removing the key from `REMOVED_PROVIDER_SETTINGS_KEYS`; swapping the get-key link's region.

## Notes

- With the checkbox unset a binary model gets `enable_thinking: false`, so Qwen3.7 Plus (the default) does not think
  until the user ticks "Use reasoning" (the checkbox reads unset as off for every binary-reasoning model). Defaulting
  it on would need a change in `ThinkingBudget`.
- `auto` is not in the catalog: Alibaba says it "does not support `tool_choice`", and every agent request sends
  `tool_choice: "auto"`.
- Team Edition: its overview says it "provides a separate Base URL ... in the API Key section of My Subscriptions",
  while the Qwen Code and generic integration pages give Team keys the same `token-plan.ap-southeast-1` URL. Not
  verified against a live key.
- Not done (no caller yet): `thinking_budget`; `preserve_thinking` and sending `reasoning_content` back (on by default
  for qwen4-max and Qwen3.8; Alibaba: a history without `reasoning_content` is not an error); a model list from the
  server (upstream qwen-code turns on model discovery; Alibaba's Token Plan pages document no list endpoint); the
  Anthropic-compatible endpoint; the Responses API built-in tools.
- Qwen OAuth still exists for paid chat.qwen.ai Plus/Pro subscriptions (`docs/users/configuration/auth.md`); this
  provider does not offer it.
