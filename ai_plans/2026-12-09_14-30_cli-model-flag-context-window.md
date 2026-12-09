# CLI: context window with --model

## Symptom

`tumble --model Qwen4-35B-A3B` showed a 128K context window although the profile for that model in
`~/.roo/settings.json` sets `contextWindow: 524288`.

## Root cause

The run started on the code mode's profile (`DeepSeek-v4.1-Flash-WARMIND`, also `openai` on the same server).
`buildProviderOverride` replaced its `openAiModelId` and dropped its `openAiCustomModelInfo`, because that info
describes the profile's own model. With no model info, `resolvePortableProviderModel` falls back to
`openAiModelInfoSaneDefaults` (128K). The override is also what the extension runs on, so condensing used 128K too.
Evidence: the shim's `global-state.json` held `openAiModelId: Qwen4-35B-A3B` with no `openAiCustomModelInfo`.

## Fix

When the flags leave an `openai` override without model info, take it from a profile that runs the same
`openAiModelId` on the same `openAiBaseUrl` (`findOpenAiModelInfo` in `apps/cli/src/lib/utils/provider-config.ts`).
A model on another server, or one no profile describes, keeps the defaults as before.

## Tests

`provider-config.test.ts`: same server takes the profile's info; `--base-url` to another server does not.
Both cases go red when the match is broken (mutation-checked). Checked against the real settings file: 524288.
