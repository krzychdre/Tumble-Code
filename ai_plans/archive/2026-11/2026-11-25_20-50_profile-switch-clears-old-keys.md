# A profile switch keeps the previous profile's API key

**Status:** fixed on `fix/profile-switch-clears-old-keys` (stacked on `feat/cli-runs-on-profiles`), not pushed
**Related plans:** [CLI on profiles](2026-11-25_20-30_cli-runs-on-profiles.md)
**Touched:** `src/core/config/ContextProxy.ts`, `src/core/config/__tests__/ContextProxy.spec.ts`,
`.changeset/profile-switch-clears-old-keys.md`.

## Symptom

Live run of branch 2 in an isolated home against a fake OpenAI server: profile `fake-a` (key `key-from-file`) is
current, `ask` is bound to `fake-b` (no key), `OPENAI_API_KEY=key-from-env`. The `ask` run sent model `fake-b` with
`Authorization: Bearer key-from-file`, the key of the other profile, instead of the env key.

## What was happening

`ContextProxy.setProviderSettings` clears the previous provider's fields before writing the new profile, but its
filter skipped every secret key (`!isSecretStateKey(key)`, and the presence check read `stateCache`, which holds no
secrets). Every profile activation (`ModeProfileBinding.activateProviderProfile`, mode switches, the CLI's session
start) therefore left the previous profile's API keys in place, and a profile without its own key ran on them, in
VS Code too: a key for one server could be sent to another. The filter dates from the settings types refactor of
2025-03-26 (`a414c7d02`) without a stated reason.

## Fix

The clear step covers secret keys present in `secretCache` as well. Tests: the existing "replaces the previous
provider's values" case seeds an `openAiApiKey` and asserts it is gone; reverting the line turns it red.

## Notes

The CLI's env-key fallback (`buildApiHandler`) only works with this fix: before it, the stale key filled the field.
