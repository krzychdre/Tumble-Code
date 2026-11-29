# The CLI runs on the provider profiles in ~/.roo/settings.json (branch 2 of 2)

**Status:** done on `feat/cli-runs-on-profiles` (stacked on `feat/profiles-in-settings-file`), not pushed
**Related plans:** [overview](2026-11-25_18-56_profiles-in-settings-file.md), [branch 1](2026-11-25_19-15_profiles-file-store.md)

## Problem

After branch 1 the CLI's engine already uses the profiles in `~/.roo/settings.json` (it runs the extension's
`ProviderSettingsManager` in the shim), but the CLI never lets it: it resolves its own provider from
`~/.roo/cli-settings.json` (`provider`, `model`, `baseUrl`, `apiKey`, `apiKeyEnv`, `modes`, `models`, the mirrored
`vscode.profiles`) in `apps/cli/src/commands/cli/run.ts` `resolveProviders`, and hands the result to the engine as
in-memory `cliModeProviderSettings` (`src/core/webview/ModeProfileBinding.ts:112-175`), which wins over every
profile binding. `/model` writes `models.<id>.modes` (`apps/cli/src/lib/storage/mode-model.ts`).

## Owner decisions (2026-11-25)

- One config: the CLI uses only the profiles; `models`, `modes`, `apiKeyEnv` and the top-level connection keys go.
- The CLI's settings file is `~/.roo/settings.json`; its other keys move to the top level once.
- `/model` lists the profiles; a choice binds the profile to the current mode in the file (VS Code sees it).
- `--provider/--model/--base-url/--reasoning-effort` stay a session-only override of every mode.
- When the active profile has no key, the provider's conventional env var (for example `OPENAI_API_KEY`) is used.

## Design

- **Start.** After `webviewDidLaunch` the CLI sends `cliSessionStart { text: mode, apiConfiguration?: override }`
  and waits for `cliSessionStarted { text?: error }` (webview messages run concurrently in the shim, so the first
  `newTask` must wait). Without an override the engine activates the mode's bound profile, else `profiles.current`,
  without writing a binding; from then on mode switches, subagents and resumed tasks take the VS Code path.
- **Override.** Flags, or `--ephemeral` (which must persist nothing), make the CLI send an override: the start
  profile with the flags applied. `ModeProfileBinding` keeps one in-memory `cliProviderSettings` for every mode,
  replacing the per-mode `cliModeProviderSettings`.
- **`/model`.** Checks the profile with the start check (`findProfileProblem`, moved from `run.ts` to
  `provider-config.ts`; the Codex sign-in check stays in `run.ts`), then sends `cliSwitchProfile` (the engine's
  `activateProviderProfile` binds and writes) and waits for `cliSessionStarted`, so a failed activation is reported
  and the next task runs on the new profile; under an override it sends `cliSessionStart` with the chosen profile as
  the new override, so it stays session-only.
- **Env key.** In the CLI runtime `buildApiHandler` (`src/api/index.ts`) fills an empty key field from the
  provider's env var (`withApiKeyFromEnv`, next to `providerApiKeyFields` in `packages/types`). `openai`
  (OpenAI-compatible) has no env var: its base URL can point at any server, so `OPENAI_API_KEY` would reach a third
  party; each such profile carries its own key (see [its plan](2026-11-29_16-30_openai-compatible-own-key.md)).
- **Profiles read by the CLI.** The pure section code of `src/core/config/profilesFile.ts` moves to
  `@tumble-code/core` (core depends on types and zod already); the extension keeps `SETTINGS_PATH`. The CLI reads
  `profiles` with `readProfilesSection` to pick the start profile, list `/model` and print skipped-profile problems,
  which the shim's `showWarningMessage` would swallow.
- **Migration** (`apps/cli/src/lib/storage/migrate-cli-settings.ts`, run first in `index.ts` under the file lock):
  when `cli-settings.json` has keys besides `vscode`, copy its CLI keys to the top level of `settings.json` (keys
  already there win), copy `vscode.settings`/`codeIndexSecrets` when `settings.json` has no `vscode`, and only when
  `settings.json` has no `profiles` and the old file sets `provider`, turn the old top-level connection into one profile
  `cli`. Without `provider` the old CLI took the provider from its own extension state, so a model or key alone makes
  none: a guessed provider (the old `openrouter` default) could send an Anthropic key to openrouter.ai. Then rename the old file to
  `cli-settings.json.bak` (mode 600, it may hold a key) and print what was dropped (`models` ids, `modes` slugs, `apiKeyEnv`,
  `reasoningEffort`). VS Code's own profiles join the file later through branch 1's once-per-machine merge.
- **Mirror.** `cliSettingsMirror.ts` writes only `vscode.settings` and the code-index keys, into `settings.json`.
- **Start checks** (`run.ts`): no profile and no flags is an error that shows a three-line `profiles` example; the
  start profile is checked for a CLI-supported provider, a key (after the env fallback), a model, and the codex rules.
- **Engine startup paths that must not run in the CLI:** the first-time profile sync and current-name repair in
  `webviewDidLaunch` (`messageHandlers/taskLifecycle.ts:44-76`), which would write a flag or env key into the file;
  `restoreForHistoryItem` skips only under an override.

## Removed

`apps/cli/src/lib/utils/{model-settings,vscode-profiles,vscode-config,provider}.ts`,
`apps/cli/src/lib/storage/mode-model.ts`, most of `provider-config.ts` (keeps `summarizeProviderSettings`, adds
`startProfile` and `buildProviderOverride`), the env helpers of `provider-types.ts`, `ExtensionHost.switchModel`,
`CliModeProviderSettings` and the `cliModeProviderSettings` message, the `models`/`modes` README sections and the
pending changesets of features removed before release (`cli-mirrors-vscode-profiles.md`,
`cli-model-temperature-headers.md`).

## Tests

- `packages/types`: `withApiKeyFromEnv` (`it.each`: fills, keeps the profile's key, empty variable, keyless provider,
  no provider); the message-type surface specs.
- `src`: `ClineProvider.cliSessionStart.spec.ts` (new, real temp settings file): start without override for a bound
  mode, an unbound mode (the file's `current` wins over the shim state) and a binding to a deleted profile, no binding
  written; override applied to every mode, file byte-identical, a second override replaces the task handler; the
  reply carries the error text; `cliSwitchProfile` activates the profile, binds it to the current mode and then
  replies; `webviewDidLaunch` writes the live key into the only profile in VS Code and nothing
  in the CLI. `ClineProvider.modeProfileBinding` and `findImageCapableModes` specs moved to the one override; a task
  resumed in the CLI runtime without override restores its own profile. `buildApiHandler` passes the env key only in
  the CLI runtime. `cliModeProviderSettings.spec.ts` deleted.
- `apps/cli` (1786 to about 1610 tests: the `models`/`modes` resolution and its specs are gone): `startProfile` and
  `buildProviderOverride` (`it.each`), the migration (temp dir; moved and dropped keys, the `cli` profile only with a
  provider, `settings.json` wins, vscode-only file left alone, backup and file mode 600), `startSession`
  and `switchProfile` (persisted vs session-only, a profile the CLI cannot run refused before any message, the
  extension's error rejected instead of a confirmation), fake AI as override, the reducer's `setProfiles`, `/model`, the
  start problems printed by `run.ts`, the screen kept after a migration. Specs that import `index.ts` mock the
  migration, so a run never touches the developer's `~/.roo`.
- Every new test was proven with a mutation of the line it guards.

## Caveats

- Removing a WebviewMessage member is not additive; it is safe because the CLI bundles its own extension build.
- The start activation changes `profiles.current` in the file (as a VS Code profile switch does).
- A VS Code edit during a CLI session reaches the CLI on its next activation or mode switch.
- A mode bound to a profile the CLI cannot run (vscode-lm, a retired provider) fails at that mode switch; the start
  profile and a `/model` choice are checked up front.
- `/model` to an openai-codex profile does not check the Codex sign-in; a missing sign-in fails the first request.
- In an override session the `/model` list marks no profile as current.
