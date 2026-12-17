# Background editing becomes a regular setting

Status: done

## Problem

"Background editing" (edits are written straight to disk, no diff view, no focus change) lived in the Experimental tab
as the `preventFocusDisruption` experiment, stored inside the `experiments` object. It is a plain user preference, so it
belongs with the other file-writing settings and needs no experiment machinery.

## What changed

- `packages/types`: `preventFocusDisruption` is a top-level global setting (`global-settings.ts`, default `false` in
  `settings-defaults.ts`, part of `ExtensionState` in `vscode-extension-host/state.ts`). The experiment id is gone from
  `experiment.ts`; `experiments-preventFocusDisruption.spec.ts` (it only tested the flag table) is deleted and
  `experiments.spec.ts` tests `isEnabled` with another id.
- Readers: `WriteToFileTool.handlePartial` and `helpers/applyComputedEdit.ts` read
  `state.preventFocusDisruption ?? SETTINGS_DEFAULTS.preventFocusDisruption`. Comments in `toolStreamState.ts` and
  `DiffViewProvider.ts` name the setting.
- Migration: `ContextProxy.initialize` runs `migrateBackgroundEditingExperiment`, next to the existing
  `migrateRemovedProviderState` carry-over. A stored `experiments.preventFocusDisruption: true` becomes
  `preventFocusDisruption: true`; the key leaves `experiments` either way, so the next start does nothing. The CLI
  gets the new key through the `vscode` section of `~/.roo/settings.json`, which the extension rewrites at start-up
  from the migrated state.
- Webview: a checkbox in the Context tab right after "Delay after writes" (`ContextManagementSettings.tsx`), bound with
  `useSetting("preventFocusDisruption")`, saved on Save (`schema.ts`). The Context tab is eager, so the row registers
  itself in the search index through `CheckboxRow`/`SearchableSetting`; the static `experimental-prevent_focus_disruption`
  entry is removed from `settingsSearchIndex.ts`.
- i18n: `experimental.PREVENT_FOCUS_DISRUPTION.{name,description}` moved to
  `contextManagement.backgroundEditing.{label,description}` in all 18 webview locales (existing translations kept).

## Tests

- `ContextProxy.spec.ts`: the migration for a stored `true` and `false`, including that the old key leaves
  `experiments` and the remaining experiments parse. Mutation-checked (dropping the `experiments` rewrite or inverting
  the condition turns both cases red).
- Edit pipeline specs (`editPipeline`, `writeAndApplyDiffPipeline`, `editTool`) switch background editing on through the
  new setting; other tool specs lose the empty `experiments` stub.
- `SettingsView.spec.tsx`: the Context tab case also toggles the new checkbox and expects it in the Save payload; the
  Experimental tab case uses the `DEFERRED_TOOLS` checkbox.
- Snapshots: `ClineProvider.stateBuilder` (new key in the posted state, fixture's experiments back to default) and
  `provider-schema-derivation` (new global state key).

## Caveats

- Parallel branches remove the `customTools` and `deferredTools` experiments. `experiments.spec.ts`, the Experimental
  case in `SettingsView.spec.tsx`, `settingsDraftStore.spec.ts` and `ExtensionStateContext.spec.tsx` now use those ids as
  sample experiments and need the coordinator's choice when the branches meet.
- An old settings export file that holds `experiments.preventFocusDisruption` imports without error (zod strips the
  unknown key), but the import does not carry the value over.
