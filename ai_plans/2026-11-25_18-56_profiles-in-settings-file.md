# Provider profiles in one settings file for the extension and the CLI (overview)

**Status:** branch 1 in progress on `feat/profiles-in-settings-file`
**Related plans:** [branch 1](2026-11-25_19-15_profiles-file-store.md); branch 2 plan when it starts.

## Problem

`~/.roo/cli-settings.json` describes models twice, in two formats with two owners:

- The CLI's own keys: top-level `provider`, `model`, `baseUrl`, `apiKey`, `modes.<slug>` and `models.<id>`
  (`apps/cli/src/types/types.ts`, `CliSettings`). `/model` writes `models.<id>.modes`
  (`apps/cli/src/lib/storage/mode-model.ts`).
- The `vscode` section, a one-way copy of the editor's settings and provider profiles that the extension rewrites
  on every change (`src/core/config/cliSettingsMirror.ts`). The real profiles live in VS Code SecretStorage
  (`ProviderSettingsManager.load/store`, keys `roo_cline_config_api_config` and
  `roo_cline_config_provider_profile_secrets_v2`).

The CLI layers its keys over the copied profile (`apps/cli/src/commands/cli/run.ts`, `resolveProviders`;
`apps/cli/src/lib/utils/vscode-profiles.ts`), so a top-level `model` silently overrides every mode's VS Code
profile, and a `models` entry repeats the facts a profile already holds. `vscode-profiles.ts` `modelSettingsOf`
maps a profile onto a `models` entry field by field: profiles already say everything `models` says.

The section has a parent `vscode` because it is owned by the extension: flattening it while the copy stays
one-way would let the next editor save wipe hand edits and `/model` choices.

## Goal (owner decisions 2026-11-25)

1. One store of provider profiles, read and written by both the extension and the CLI: a file under `~/.roo`.
   No copy, no sync.
2. API keys inside the profiles in that file (mode 600), as the CLI's `apiKey` is today.
3. Profiles first. The editor's global settings stay a one-way mirror for now and move in a later effort.

## Key fact that keeps this small

The CLI runs the extension's own code in `@tumble-code/vscode-shim`, including `ClineProvider` and its
`ProviderSettingsManager`. Once that manager reads and writes the file, the CLI gets profiles, mode bindings and
profile switching from the same code VS Code runs, and the CLI's parallel layer (`models`, `modes`, top-level
connection, `cliModeProviderSettings`, `vscode-profiles.ts`, `mode-model.ts`, most of `provider-config.ts`) can go.

## Branches (stacked)

1. `feat/profiles-in-settings-file` (extension). `ProviderSettingsManager` keeps profiles and their keys in the file
   instead of SecretStorage. Only `load`, `store`, `loadProfileSecrets`, `storeProfileSecrets` and
   `resetAllConfigs` change. Writes under `withLockedJsonTransaction` (cross-process: VS Code windows, CLI runs).
   One-time migration on first load when the file has no profiles: copy from SecretStorage, keys merged in.
   The legacy entries are NOT deleted: under Remote-SSH SecretStorage is shared by the laptop and the remote host,
   and the second machine must still find them to migrate. The mirror stops writing `vscode.profiles`.
2. `feat/cli-runs-on-profiles` (CLI). The CLI's engine uses the file's profiles; mode switches follow
   `modeApiConfigs` as in VS Code. `/model` lists profiles and binds the chosen one to the mode (written to the
   file, so VS Code sees it too). `--provider/--model/--base-url/--reasoning-effort` stay as a session-only override
   of every mode. One-time migration of the old keys: the top-level connection and each `models` entry become
   profiles, `modes` and `models.<id>.modes` become mode bindings. Removed: `models`, `modes`, top-level
   connection keys, `cliModeProviderSettings`, `vscode-profiles.ts`, `mode-model.ts`.
3. Docs and changeset: `docs/architecture.md` (CLI runtime contract), CLI README and settings example,
   `.changeset` entry (`New:`), both apps.

## Decisions (owner, 2026-11-25)

- File: `~/.roo/settings.json`. Branch 2 moves the CLI's `cli-settings.json` into it.
- Format: hand-editable. `profiles: { current, modes: { <mode>: <profile name> }, list: { <name>: { flat settings,
keys, id } } }`, no `schemaVersion`/`data` wrapper; the manager keeps its v2 form in memory and converts on read
  and write. A profile without `id` takes its name as id.
- A profile that does not validate (unknown key or bad value, known providers only) and a mode bound to a missing or
  skipped profile are skipped, reported once per process, and written back as they were. Retired and unknown
  providers are opaque and never checked.

## Caveats

- Remote-SSH: today laptop and remote share profiles through SecretStorage; afterwards each machine has its own
  file. Both start from the same migrated copy.
- Keys move from the OS keychain into a 600 file for every extension user, not only CLI users.
- A CLI `/model` changes the profile of that mode in VS Code as well; that is the point of one store.
