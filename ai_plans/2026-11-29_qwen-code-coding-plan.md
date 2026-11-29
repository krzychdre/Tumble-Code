# Qwen Code provider: Alibaba Coding Plan API key instead of Qwen OAuth

Status: done (branch `fix/qwen-code-coding-plan`), owner decision 2026-11-29.

## Touched

- `src/api/providers/qwen-code.ts` (rewritten on `BaseOpenAiCompatibleProvider`), `src/shared/checkExistApiConfig.ts`
- `packages/types/src/providers/qwen-code.ts` (catalog, endpoint constants), `provider-config/configs.ts`,
  `provider-config/index.ts`, `provider-validation.ts`, `provider-descriptors.ts`, `provider-registry.ts` (label),
  `provider-profile.ts` (removed key)
- `webview-ui/src/components/settings/providers/QwenCode.tsx` (deleted), `providers/index.ts`,
  `provider-ui-registry.tsx`, 18 `settings.json` locales
- `apps/cli/src/lib/utils/provider-types.ts`, `apps/cli/src/commands/cli/run.ts` (comment), `apps/cli/README.md`,
  `docs/09-environment-variables.md`
- specs: new `src/api/providers/__tests__/qwen-code.spec.ts`; deleted `qwen-code-native-tools.spec.ts` and
  `qwen-code-token-refresh.spec.ts`; the Qwen rows of `cancellation-contract`, `error-contract` and
  `chat-completions-characterization` (row and its 8 snapshots dropped); `provider-test-helpers.ts`
  (`extraClientFields` gone); `provider-profile.spec.ts`, `provider-validation.spec.ts`,
  `provider-descriptors.spec.ts`, schema snapshots; `checkExistApiConfig.spec.ts`; CLI `run.test.ts`; webview
  `provider-forms.table`, `provider-validation-registry`, `providerModelConfig`, `ApiOptions.provider-filtering`,
  `text-field.call-sites` (Qwen OAuth path case dropped)

## Symptom

The provider signed in through the Qwen OAuth device flow (chat.qwen.ai, client id `f0304373...`, credentials read from
`~/.qwen/oauth_creds.json` or `qwenCodeOauthPath`). QwenLM's own docs
(`docs/users/qwen-serve.md` in github.com/QwenLM/qwen-code, line 1167) say:

> Qwen OAuth free tier was discontinued on 2026-04-15. The `qwen-oauth` examples below are a reference for the legacy
> device-flow protocol.

## Sources (fetched 2026-11-29)

- Coding Plan overview, https://www.alibabacloud.com/help/en/model-studio/coding-plan (updated Nov 27, 2026): key format
  `sk-sp-xxxxx`, OpenAI-compatible base URL `https://coding-intl.dashscope.aliyuncs.com/v1`; supported models
  qwen3.7-plus, qwen3.6-plus, kimi-k2.5, qwen3.5-plus (image understanding), glm-5, MiniMax-M2.5; "Models not listed
  above are not supported."
- China page, https://help.aliyun.com/zh/model-studio/coding-plan: same models, base URL
  `https://coding.dashscope.aliyuncs.com/v1`.
- Coding Plan FAQ, https://www.alibabacloud.com/help/en/model-studio/coding-plan-faq: context windows (qwen3.x-plus
  1,000,000; kimi-k2.5 262,144; glm-5 202,752; MiniMax-M2.5 196,608); "Coding Plan only supports the OpenAI Chat
  Completions protocol and the Anthropic Messages protocol"; the model list "cannot be queried through an API".
- OpenCode and OpenClaw setup pages (`/help/en/model-studio/opencode`, `/openclaw`), Coding Plan block: output limits
  (qwen3.x-plus 65,536; kimi-k2.5 98,304; glm-5 16,384; MiniMax-M2.5 32,768) and image input (the three Qwen models and
  kimi-k2.5).
- Deep thinking, https://www.alibabacloud.com/help/en/model-studio/deep-thinking: hybrid thinking, on by default for
  qwen3.7/3.6/3.5-plus and glm-5, off by default for kimi-k2.5; MiniMax-M2.5 thinking-only ("you do not need to set the
  enable_thinking parameter"). GLM page (`/help/en/model-studio/glm`): glm-5 `enable_thinking` default true.
- Upstream preset `packages/core/src/providers/presets/alibaba-coding-plan.ts`: both base URLs, env key
  `BAILIAN_CODING_PLAN_API_KEY`, qwen3.5-plus first (the default), `extra_body: { enable_thinking: true }`.

## Change

- Settings: `qwenCodeApiKey` (secret, in `providerCredentialFields`, so it lands in secret storage and the CLI key
  lookup by derivation) and `qwenCodeBaseUrl` (enum of the two endpoints, international when unset, the Moonshot
  pattern). Validation is the plain API-key rule; the descriptor form replaces the hand-written OAuth form, with the
  get-key link following the endpoint (Alibaba's console pages for each region).
- Handler: `BaseOpenAiCompatibleProvider` on the chosen endpoint, Bearer key. It adds only `enable_thinking`: for a
  model with `supportsReasoningBinary` it sends the reasoning checkbox both ways (true or false), because the server
  default differs per model; MiniMax-M2.5 gets nothing. `completePrompt` sends the same switch.
- Catalog: the six plan models with the documented limits; qwen3-coder-plus, qwen3-coder-next, qwen3-max-2026-01-23,
  glm-4.7 and qwen3-coder-flash are gone (Alibaba: not supported). Default stays qwen3.5-plus. Label "Qwen Code
  (Coding Plan)"; service link to the Coding Plan overview.
- CLI: `BAILIAN_CODING_PLAN_API_KEY` and `BAILIAN_CODING_PLAN_BASE_URL`; qwen-code is no longer keyless.
- Deleted: the OAuth flow, credentials-file reading and writing, the 401 refresh retry, `qwenCodeOauthPath`, the
  `QwenCode` form, the `qwenCodeOauthPath` validation message (18 locales).

## Migration

`qwenCodeOauthPath` is appended to `REMOVED_PROVIDER_SETTINGS_KEYS`, so a stored or exported profile and the live
global-state copy load and save without it (strict schemas). Nothing replaces it: the user pastes the key. A profile
whose model is one of the removed ids keeps it (owner decision 5); the settings warn that the id is unknown.

## Tests

- `qwen-code.spec.ts` stubs only `fetch` (real OpenAI SDK): URL per endpoint, `Authorization: Bearer <key>`, default
  model, `enable_thinking` per model and checkbox state, the switch in `completePrompt`.
- `provider-profile.spec.ts`: a qwen-code profile with `qwenCodeOauthPath` reads without it.
- `provider-forms.table.spec.tsx`: the key field and the get-key link for both endpoints.
- Mutations (each turned exactly one test red, then restored): `enableReasoningEffort !== false` instead of `=== true`;
  ignoring `qwenCodeBaseUrl`; dropping the switch from `completePrompt`; not passing the key; removing the key from
  `REMOVED_PROVIDER_SETTINGS_KEYS`; swapping the get-key link's region.

## Notes

- With the checkbox unset the request sends `enable_thinking: false`, so Qwen and GLM-5 do not think until the user
  ticks "Use reasoning" (the checkbox reads unset as off for every binary-reasoning model). The plan bills per call,
  not per token, so thinking costs latency only; defaulting it on would need a change in `ThinkingBudget`.
- Not done (no caller yet): `thinking_budget`, `preserve_thinking` / sending `reasoning_content` back, DashScope
  `cache_control` prompt caching, the `X-DashScope-*` headers upstream qwen-code sends.
- Alibaba says the plan is for coding tools only and answers "Coding Plan is currently only available for Coding
  Agents" to other clients; how it tells them apart is not documented. Not verified against a live key.
- Qwen OAuth still exists for paid chat.qwen.ai Plus/Pro subscriptions (`docs/users/configuration/auth.md`); this
  provider no longer offers it. Alibaba's console now lists the Coding Plan as "legacy" next to the Token Plan
  (also `sk-sp-` keys, different endpoints).
