# Review fixes: provider profile keys (section 2 of the 2026-11-30 review)

Source: `ai_plans/2026-11-30_16-30_review-recent-changes.md`, section "2. Klucze i profile", file:line refs at
df4ab25be. Owner rule: no API key may reach a provider or server it was not issued for.

Every item below has a test that failed before the fix (or under a deliberate mutation of the fix, reverted with
the same exact edit), listed under "Proof".

## 2.1 Renaming a profile deleted its API key

Problem: `renameApiConfiguration` (`src/core/webview/messageHandlers/providerProfiles.ts:144-150`) saved the draft
under the new name with the old id, then `deleteConfig(oldName)` deleted `secrets[id]`, the same id
(`ProviderSettingsManager.ts:461`, `:297`).

Fix: `ProviderSettingsManager.renameConfig(oldName, newName)` moves the stored entry in one transaction; the id, the
keys and the mode bindings (by id) stay, the current profile follows the name, and a name another profile has is
refused. The handler calls it; the webview no longer sends the draft with a rename (the draft stays in the
settings view, unsaved, as before).

Test: `ProviderSettingsManager.spec.ts` "RenameConfig" (real settings file in the test home directory).
Proof: adding `deleteProfileSecrets(profile.id)` to `renameConfig` (what the old handler flow did) turns the test red.

## 2.2 CLI: the key variable went to a profile's own base URL

Problem: `withApiKeyFromEnv` (`packages/types/src/provider-validation.ts:145`) filled the key from the provider's
variable regardless of the profile's base URL; `openAiNativeBaseUrl: https://proxy.example/v1` plus
`OPENAI_API_KEY` sent the real key to the proxy. Callers: `buildApiHandler` (`src/api/index.ts:177`, request path)
and `findProfileProblem` (`apps/cli/src/lib/utils/provider-config.ts:91`, start check).

Fix: the provider to base-URL-field table moved from `apps/cli/src/lib/utils/provider-types.ts:81` to
`providerBaseUrlFields` in `packages/types/src/provider-validation.ts` (types is the leaf both the CLI and the
extension import). `apiKeyEnvVarFor(settings)` names the variable a profile may use: none when it sets its base URL
field. `withApiKeyFromEnv` uses it, so both callers agree: the start check reports the missing key and its hint
names the variable only when it applies. The table includes `mistral: mistralCodestralUrl` (the Codestral URL
receives the key for codestral-* models); the CLI's `getBaseUrlField` keeps refusing `--base-url` for mistral, as
before. Docs: `docs/09-environment-variables.md`, `apps/cli/README.md`.

Tests: `provider-validation.spec.ts` (`withApiKeyFromEnv` with a base URL, Mistral with a Codestral URL);
`run.test.ts` (start stops with the base URL in the profile and with `--base-url`, hint without the variable).
Proof: making `apiKeyEnvVarFor` ignore the base URL turns all four red.

Consequence to know: moonshot, minimax and qwen-code have base URL fields limited to the vendor's own endpoints; a
profile that picks one (for example the China endpoint) now needs its key in the profile too. The rule is uniform
on purpose (the CLI's `--base-url` writes these fields as well).

## 2.3 Import and org sync kept the local key for another server

Problem: import (`src/core/config/importExport.ts:164-168`) gave a same-named imported profile the local id, so the
local key, unconditionally; org sync (`ProviderSettingsManager.ts:~759`) merged a changed cloud profile over the
local one under the same id, so its key too.

Fix: `sameKeyDestination(a, b)` (same provider, same base URL field from `providerBaseUrlFields`; unset and empty
are equal) in `packages/types`. Import reuses the local id only when it holds; otherwise the imported profile keeps
its own id, or gets a fresh one when a local profile holds that id, and carries no key. Mode bindings follow the
new id. Sync deletes the profile's keys when the merged cloud profile names another provider or base URL.

Tests: `importExport.spec.ts` (another provider, another base URL, another base URL under the local id);
`ProviderSettingsManager.spec.ts` (sync keeps the key for a model change, drops it for a base URL change);
`provider-validation.spec.ts` (`sameKeyDestination`).
Proof: forcing the reuse condition to true turns the 3 import cases red; disabling the fresh-id branch turns the
"under the local id" case red; disabling the secret deletion in sync turns the sync case red.

## 2.4 0 and false of the previous profile survived a switch

Problem: `ContextProxy.setProviderSettings` (`ContextProxy.ts:400-404`) cleared a previous value only when truthy,
so `modelTemperature: 0`, `consecutiveMistakeLimit: 0` and `false` flags reached the next profile.

Fix: a global-state value is cleared when it is not `undefined`; the secret side (`!!secretCache[key]`, #1402) and
the code-index exclusion (#1408) are unchanged.

Test: the existing "replaces the previous provider's values" case now seeds `modelTemperature: 0`,
`consecutiveMistakeLimit: 0`, `todoListEnabled: false`. Proof: red before the fix.

## 2.5 Redaction list did not learn keys from the settings file

Problem: `CloudSecretValues` refreshed only on `context.secrets.onDidChange` and at cloud start
(`src/extension.ts:293`, `:316`); since #1400 the profile keys live in `~/.roo/settings.json`, so a saved or
hand-written key never reached the list. The class comment (`CloudSecretValues.ts:17`) said the profiles were in
the secret storage.

Fix: `onDidChangeStoredProfiles` in `ProviderSettingsManager.ts` fires when any manager of the process (each panel
has one) reads or writes a profiles section other than the last one seen. `CloudSecretValues` subscribes to it
(disposed with the extension) and refreshes; its own read sees the same section and does not fire again. No file
watcher: a key reaches a request only through a manager read (activation, mode switch), which is the read that
fires. Comment and `docs/architecture.md` updated.

Test: `CloudSecretValues.spec.ts` (a hand-written key is learned after another manager's read, no second refresh,
a key saved by a manager is learned). Proof: removing the note on read, on write, or the "same section" check each
turns the test red.

## 2.6 Two profiles with one id shared keys

Problem: keys are kept by id and `toFlatProfile` merges them (`packages/core/src/profiles/index.ts:124`); two
entries with one id mixed their keys.

Fix: `readProfilesSection` reports the second entry with an id already read as a problem (`its id "x" is the id of
profile "y"`); it is skipped, reported and written back as written, like any invalid entry. The CLI reads the
section with the same function.

Test: `profiles.spec.ts` "skips and reports an unreadable profile" now has a copy with Haiku's id and a key.
Proof: red before the fix.

## 2.7 (one bullet) JSON syntax error quoted the key file

Problem: `readSettingsFile` (`ProviderSettingsManager.ts:92`) put V8's message into the error; for an unexpected
token it quotes about 20 characters of the file (`Unexpected token 's', ..."apiKey": sk-ant-sec"...`), which
reaches the logger and a toast.

Fix: one helper `parseJsonFile(text, filePath)` in `packages/core/src/fs/parseJsonFile.ts` parses with
`JSON.parse` and, on a syntax error, names the file, the error kind and line/column from `jsonc-parser` (strict: no
comments, no trailing commas), never the text. V8's message has no position for the token error, so it could not be
cut down instead. `jsonc-parser` (MIT, Microsoft) is a new direct dependency of `packages/core`; it was in the
lockfile already as a transitive one. All three readers of `~/.roo/settings.json` use it:
`readSettingsFile` (ProviderSettingsManager), `writeVscodeSection` (`src/core/config/cliSettingsMirror.ts`) and the
CLI's `loadSettings` (`apps/cli/src/lib/storage/settings.ts`).

Tests: `parseJsonFile.spec.ts` (message and position), plus one case per reader that a broken file with a key is
reported without `sk-`: `ProviderSettingsManager.spec.ts`, `cliSettingsMirror.spec.ts` (the file is also left
untouched), `apps/cli/.../settings.test.ts`. Proof: red before the fix (the received message contained `sk-ant-sec`).

## Not done

- The other 2.7 bullets, as instructed: `ExtensionApi.setConfiguration(getConfiguration())` deleting the active
  profile's keys, and `migrate-cli-settings.ts:87` overwriting the older `.bak` and dropping the `vscode` section.
