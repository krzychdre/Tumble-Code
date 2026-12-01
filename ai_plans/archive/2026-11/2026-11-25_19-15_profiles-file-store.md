# Provider profiles stored in ~/.roo/settings.json (branch 1 of 2)

**Status:** done on `feat/profiles-in-settings-file`, not pushed
**Related plans:** [overview](2026-11-25_18-56_profiles-in-settings-file.md)
**Touched:** `src/core/config/profilesFile.ts` (new), `src/core/config/ProviderSettingsManager.ts`,
`src/vitest.setup.ts`, `src/__tests__/helpers/settingsFileMocks.ts` (new), specs in `src/core/config/__tests__/` and
two in `src/core/webview/__tests__/`, `docs/06-persistence.md`, `docs/10-adding-things.md`,
`.changeset/profiles-in-settings-file.md`.

## Problem

`ProviderSettingsManager` kept profiles in VS Code SecretStorage (`roo_cline_config_api_config`, keys apart in
`roo_cline_config_provider_profile_secrets_v2`). Only VS Code could read them; the CLI got a key-less, one-way copy
(`vscode.profiles` in `~/.roo/cli-settings.json`) and kept a second, parallel model config (`models`, `modes`).

## Fix

- `profilesFile.ts`: the `profiles` section and its conversion to and from the manager's v2 form plus keys by id
  (`readProfilesSection`, `writeProfilesSection`, `toPersistedProfile`, `toFlatProfile`). Known-provider profiles are
  checked with `providerSettingsWithIdSchema.strict()`; a failing profile or a mode bound to a missing/skipped one
  is skipped, reported and written back as written.
- `ProviderSettingsManager.lock()` runs each operation inside `withLockedJsonTransaction(SETTINGS_PATH)`: one read,
  one write at the end, mode 600, never after a throw and never when the file would come out the same (a cloud sync
  that changes nothing leaves a hand-formatted file alone). `load`, `store`, `loadProfileSecrets` and
  `storeProfileSecrets` work on the transaction; the public API is unchanged, so `ClineProvider`,
  `ModeProfileBinding`, import/export, cloud sync and the CLI mirror need no change.
- Migration: once per machine (`providerProfilesMovedToSettingsFile` in VS Code's `globalState`, set only after the
  file is written) the SecretStorage profiles are added to the file (`addMovedProfiles`): a name or id the file has
  already, and a mode it binds already, stay as the file has them, so profiles the CLI wrote first (branch 2 makes
  one from its old settings) do not strand VS Code's. The entries are not deleted (Remote-SSH shares them between
  hosts); `resetAllConfigs` deletes them with the section. A legacy key record that is not a JSON object moves no
  keys, as the old reader treated it. The CLI
  runtime never reads its shim SecretStorage, which is not the user's.
- Problems are logged and shown once per process (`vscode.window.showWarningMessage`).
- Tests: `vitest.setup.ts` points `SETTINGS_PATH` at a temp file per test file (made with the real fs, os and path,
  which specs may mock), deletes it before each test and its folder after the file.

## Tests

- `profilesFile.spec.ts` (new, 7): merge of moved profiles (name, id and skipped-name collisions, bindings); round trip flat with keys and modes by name; a hand-written profile without id;
  skip-and-report of an unknown key, a bad value and the modes bound to them, written back as written; a saved
  profile replacing a skipped one; retired and unknown providers kept unchecked. Mutations (no `.strict()`, skipped
  entries not written back) each turn one test red.
- `ProviderSettingsManager.spec.ts` rewritten on the file (1416 to about 880 lines, 57 tests): the eleven
  "secret store fails" cases became one `it.each` over invalid JSON; added: a throwing operation writes nothing,
  other sections survive with tabs and mode 600, a hand-written unknown key is reported once and kept, an unchanged
  sync leaves the file byte-identical, the migration (moves, keeps legacy entries, adds to existing profiles once per
  machine, bad key record, wrong schema, CLI runtime, reset). Mutations of the two late fixes each turn their test red.
- `importExport`, `cliSettingsMirror`, `CloudSecretValues` specs: seam moved to the file.
- `ClineProvider.modeProfileBinding` and `ClineProvider.stateBuilder` stub `fs/promises` and `@tumble-code/core/fs`;
  `settingsFileMocks.ts` lets the settings file's calls through. A binding to a deleted profile is no longer stored
  (modes are written by name), so the "bound profile id no longer exists" cases stub `getModeConfigId`: another
  process can still delete the profile between two reads.

## Notes

- The mirror (`cliSettingsMirror.ts`) still writes `vscode.profiles` for the CLI of this branch; it is triggered by
  setting changes only now (profile edits no longer fire `secrets.onDidChange`, but they update `listApiConfigMeta`).
  Branch 2 removes that copy.
- No file watcher: every operation re-reads the file, as it re-read SecretStorage before. A profile list already
  shown in a webview refreshes on its next state push.
- The legacy SecretStorage entries stay until a later release drops them.
- A binding to a deleted profile now disappears on the next write; the mode then takes the current profile on its
  next switch instead of staying on a dangling id.
- Not changed: a profile keeps the keys of other providers it was saved with (`updateProfileSecrets`), now in
  plain text in the file instead of SecretStorage.
