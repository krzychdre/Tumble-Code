# A profile keeps only its own provider's key; a profile switch leaves the code index keys alone

**Status:** done on `fix/profile-keys-own-provider-only`
**Related plans:** [old keys on a profile switch](2026-11-25_20-50_profile-switch-clears-old-keys.md),
[OpenAI-compatible own key](2026-11-29_16-30_openai-compatible-own-key.md)
**Touched:** `packages/types/src/provider-config/index.ts`, `packages/core/src/profiles/index.ts`,
`src/core/config/ProviderSettingsManager.ts`, `src/core/config/ContextProxy.ts` and their specs,
`.changeset/profile-keeps-own-key-only.md`.

## Symptom

The owner's `~/.roo/settings.json` (19 profiles): every `openai` profile held the Anthropic key in `apiKey`, every
`anthropic` profile held the local server's key in `openAiApiKey`, and every profile held a copy of the code index
keys (`codeIndexQdrantApiKey`, `codebaseIndex*ApiKey`).

## What was happening

- `ProviderSettingsManager.updateProfileSecrets` stored every `SECRET_STATE_KEYS` entry of the saved config. The
  settings view sends the whole live state, which held the previous profile's key (the bug of #1402) and the code
  index keys, so each save copied them into the profile. `readProfilesSection` read every secret key of an entry too.
- The code index fields are part of `providerSettingsSchema` (`...codebaseIndexProviderSchema.shape`), so they are in
  `PROVIDER_SETTINGS_KEYS`. Since #1402 `ContextProxy.setProviderSettings` clears secret keys as well, so activating a
  profile without copies of the code index keys wiped them from secret storage, and a profile with an old copy wrote it
  over the current value. The review of #1402 wrongly said these keys were not provider settings keys.

## Fix

- `profileCredentialKeys(provider)` (packages/types, next to `providerCredentialFields`): the provider's own credential
  fields; a retired or unknown provider keeps every provider credential; never the code index keys.
- `updateProfileSecrets` stores exactly those (replacing what the profile held); `readProfilesSection` reads exactly
  those, so stale copies in the file go at its next write.
- `setProviderSettings` neither clears nor sets the code index fields (`CODE_INDEX_KEYS`, from
  `codebaseIndexProviderSchema`): they are global settings.

## Tests

- `ProviderSettingsManager` save: an anthropic profile saved with an OpenRouter key and a Qdrant key keeps only
  `apiKey` (the old case asserted it kept every key).
- `readProfilesSection`: a hand-written `openai` entry with a foreign `apiKey` and a Qdrant key yields only its
  `openAiApiKey`.
- `ContextProxy`: a switch to a profile without the code index keys, and to one with an old copy, leaves them as they
  were (`it.each`).
- Mutations: restoring `SECRET_STATE_KEYS` in either filter, the clear of code index keys, or the unfiltered `values`
  each turns its test red.

## Notes

- The code index fields stay in `providerSettingsSchema`; taking them out touches the settings view and is a separate
  change.
- The owner's file was cleaned by hand on 2026-11-29 (foreign provider keys first, the code index copies after this
  fix), backup `~/.roo/settings.json.bak-20261129`.
