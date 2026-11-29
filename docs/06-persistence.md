# Level 3: persistence

## What is stored where

```mermaid
graph TD
  subgraph vscodeStore["VS Code storage"]
    GS[globalState<br/>settings, mode, UI flags]
    SEC[SecretStorage<br/>global API keys]
  end
  SF["~/.roo/settings.json<br/>provider profiles with their API keys"]
  subgraph disk["globalStorage folder (or the custom storage path)"]
    IDX[tasks/_index.json<br/>history index]
    TD["tasks/&lt;id&gt;/"]
    TD --> API[api_conversation_history.json<br/>what the model sees]
    TD --> UI[ui_messages.json<br/>what the chat shows]
    TD --> META[task_metadata.json, history_item.json]
    CKP[checkpoints: shadow git repo per task]
  end
  CP[ContextProxy] --> GS
  CP --> SEC
  PSM[ProviderSettingsManager] --> SF
  TH[TaskMessageLog - per task] --> API
  TH --> UI
  THS[TaskHistoryStore - all tasks] --> IDX
  THS --> META
```

| Owner                                                | Stores                                                                                              |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `src/core/config/ContextProxy.ts`                    | Settings (`globalState`) and secrets (`SecretStorage`) behind one cache; runs legacy key migrations |
| `src/core/config/ProviderSettingsManager.ts`         | Named provider profiles and their keys, in `~/.roo/settings.json` (see below)                       |
| `src/core/task/TaskMessageLog.ts`                    | One task's API and UI messages                                                                      |
| `src/core/task-persistence/TaskHistoryStore.ts`      | The history list across tasks: in-memory cache, `_index.json`, per-task records                     |
| `src/core/checkpoints/`, `src/services/checkpoints/` | Shadow git repositories                                                                             |

The provider profiles live in the `profiles` section of `~/.roo/settings.json`, the one store the extension and
the CLI (which runs the same manager in the shim) both read and write (`packages/core/src/profiles/`). Each
profile is written flat, with the fields the settings view edits and its API keys, so the file is mode 600; a mode
names its profile by name. Every manager operation reads the file and writes it once at its end under a
cross-process lock (`withLockedJsonTransaction`), so VS Code windows and CLI runs never overwrite each other's
change. A profile with a key this version does not know, or a mode bound to a missing profile, is skipped with a
warning and written back as it was. Once per machine (a flag in VS Code's `globalState`), the profiles VS Code
kept in SecretStorage in earlier versions are added to the file, next to any it holds already (the CLI may have made
one); a name or id the file has wins. The old entries stay in SecretStorage: under Remote-SSH the laptop and the
remote host share that storage and each moves it into its own file.
The CLI keeps its own settings at the top level of the same file (`apps/cli/src/lib/storage/settings.ts`), and the
extension mirrors its global settings and the code index keys into the `vscode` section for it
(`src/core/config/cliSettingsMirror.ts`).

The keys and schemas of every setting are in `packages/types/src/global-settings.ts` and
`provider-settings.ts`; defaults for unset values are in `packages/types/src/settings-defaults.ts`
(`SETTINGS_DEFAULTS`).

## Atomic writes

Every JSON file above is written with `safeWriteJson` (`packages/core/src/fs/safeWriteJson.ts`):

```mermaid
flowchart LR
  L[take a proper-lockfile lock<br/>on the target] --> W[stream JSON to<br/>.name.new_ts.tmp]
  W --> S[fsync the temp file]
  S --> R[rename temp over target]
  R --> U[release lock]
  W -. error .-> D[delete temp, keep old file]
```

Rename is atomic on the same file system, so a reader sees the old file or the new one, never half of each. The
`fsync` before the rename makes sure the new bytes are on disk before the name points at them; without it a power
loss could leave an empty file. A lock left by a crashed process goes stale after about 31 seconds.

## Reading a damaged file

`readApiMessages` and `readTaskMessages` (`src/core/task-persistence/`) return `[]` when a task file does not
parse or is not an array, because every caller expects an array. Before that they call `quarantineCorruptFile`,
which renames the file to `<name>.corrupt-<timestamp>`. The task's next save therefore writes a fresh file
instead of overwriting the damaged one, and the original bytes stay on disk for manual recovery. A read error
such as a missing permission is not treated as damage: the file stays where it is.

## Save timing

- UI messages are saved with a debounce (1 s after the last change, at most 3 s late). `deactivate()` and task
  dispose flush a pending save.
- API history is saved after each turn.
- `TaskHistoryStore` updates records inside a per-record lock (`atomicReadAndUpdate`), writes `_index.json` with a
  debounce, watches the live and recently modified task folders for changes made by other windows, and reconciles
  the index with the disk every five minutes. A folder keeps a watcher while its task occupies a task slot or its
  record was modified within the last ten minutes (2× the reconcile interval); older tasks rely on the five-minute
  reconcile for updates, so the watcher count no longer grows with the number of saved tasks.
