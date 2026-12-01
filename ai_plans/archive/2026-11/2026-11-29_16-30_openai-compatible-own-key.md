# An OpenAI-compatible profile never takes OPENAI_API_KEY

**Status:** done on `fix/openai-compatible-own-key`, not pushed
**Related plans:** [CLI on profiles](2026-11-25_20-30_cli-runs-on-profiles.md)
**Touched:** `packages/types/src/provider-validation.ts`, `packages/types/src/__tests__/provider-validation.spec.ts`,
`apps/cli/src/lib/utils/provider-config.ts`, `apps/cli/src/lib/storage/migrate-cli-settings.ts` (+ its test),
`apps/cli/src/agent/__tests__/extension-host.test.ts`, `apps/cli/README.md`, `docs/09-environment-variables.md`,
`.changeset/cli-runs-on-profiles.md`.

## Symptom

Found in the review of #1401. A hand-written or VS Code `openai` profile with a third-party `openAiBaseUrl` and no
key, run in the CLI with the user's real `OPENAI_API_KEY` set, sends that key to the third-party server. The same
happens with `--provider openai --base-url X`.

## What was happening

`providerApiKeyEnvVars` mapped both `openai` (the OpenAI-compatible provider, any server) and `openai-native` (OpenAI
itself) to `OPENAI_API_KEY`. `withApiKeyFromEnv`, applied by `buildApiHandler` in the CLI runtime and by the CLI's
start and `/model` check (`findProfileProblem`), filled the empty `openAiApiKey` of every `openai` profile from it.

## Rule (owner, 2026-11-29)

Every profile that uses an OpenAI-compatible server carries its own key; a key is never shared between providers.
Scope chosen by the owner: only `openai` loses its variable. `openai-native` keeps `OPENAI_API_KEY`, which only
reaches OpenAI, and the other providers keep their own variables.

## Fix

- `openai` is removed from `providerApiKeyEnvVars`. `openAiApiKey` is a required field of `openai`
  (`providerValidationRegistry`), so `findProfileProblem` refuses such a profile at startup and in `/model`.
- The refusal names the env variable only when the provider has one (it printed `or set undefined` otherwise).
- The migration notice for a dropped `apiKeyEnv` no longer suggests `OPENAI_API_KEY`; it says an `openai` profile
  needs the key in the profile.
- README, `docs/09-environment-variables.md` and the unreleased changeset of #1401 say the same.

## Tests

- `withApiKeyFromEnv`: fill and keep cases moved to `openai-native`; new case: an `openai` profile is left without a
  key while `OPENAI_API_KEY` is set.
- `switchProfile`: a keyless `openai` profile is refused with `OPENAI_API_KEY` set, and the message names only the
  profile field.
- Mutations: restoring `openai: "OPENAI_API_KEY"` turns both red; dropping the "only when it has one" condition turns
  the CLI test red.

## Notes

- A user who ran an OpenAI-compatible profile on `OPENAI_API_KEY` now gets a startup error naming `openAiApiKey`.
- Base-URL env variables do not exist in the CLI any more, so nothing else points `openai` at an env value.
