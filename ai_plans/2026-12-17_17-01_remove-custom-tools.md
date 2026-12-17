# Remove the custom tools feature and the experiments mechanism

Status: done, pending review

Branch: `refactor/remove-custom-tools` on top of `origin/main` after #1467 (background editing became a regular
setting) and #1468 (tool schemas are always deferred), in the `/tmp/roo-wt-rm-custom-tools` worktree. Two commits:
the custom tools feature, then the experiments mechanism.

## Problem

The owner decided to drop the experimental "Enable custom tools" feature: TypeScript or JavaScript files in a
project's `.roo/tools` or in `~/.roo/tools`, bundled with esbuild-wasm and imported into the extension host. Everything
belonging to it goes, unless removing a part would break something that stays.

`customTools` was the last experiment, so the experiments mechanism goes too: the `experiments` setting, its schema,
the plumbing that carried it to the tool filters and the prompt, and the Experimental tab of Settings.

## Map of uses and decision per place

Removed (only custom tools used them):

- `packages/core/src/custom-tools/` (registry, esbuild runner, serialize, format-native, fixtures, specs) and its export
  in `packages/core/src/index.ts`.
- `packages/types/src/custom-tool.ts` (`defineCustomTool`, `parametersSchema`, the definition types) and its spec.
- The `custom_tool` entry of `toolNames` and `TOOL_DISPLAY_NAMES` (`packages/types/src/tool.ts`). It was only the
  usage-statistics bucket a custom tool call was recorded under; nothing records it now. With it gone,
  `DispatchableToolName` (`Exclude<ToolName, "custom_tool">`) equalled `ToolName` and was replaced by it
  (`toolDescriptors.ts`, `toolHandlers.ts`, specs), and `DYNAMIC_TOOL_NAMES` in `examples.ts` keeps only
  `use_mcp_tool`.
- Messages `refreshCustomTools` / `customToolsResult` and the `tools` field of `ExtensionMessage`
  (`packages/types/src/vscode-extension-host*.ts`), the handler in
  `src/core/webview/messageHandlers/commandsAndSkills.ts`.
- `src/core/tools/projectToolTrust.ts` and its spec: only `build-tools.ts` and the refresh handler called it; MCP and
  other project-level features do not use it. The `trustedProjectToolDirectories` globalState key it wrote is left
  behind in existing installs, unread.
- Registry calls in `NativeToolCallParser.ts`, `presentAssistantMessage.ts`, `steps/toolUseGuards.ts`,
  `steps/toolUseRun.ts` (`runCustomTool`, the `custom_tool` recording), `validateToolUse.ts`, `build-tools.ts`,
  `ApiRequestBuilder.ts`, `src/extension.ts`.
- Deferral: the `customTools` input of `applyDeferralStrategy` (`src/core/task/deferred-tools.ts`) and of
  `getDeferredToolsSection` (`src/core/prompts/sections/deferred-tools.ts`), and the `customTools: []` in
  `system.ts`. The surrounding deferral logic is untouched (the other agent's area).
- `handleError`'s optional tool name (`src/shared/tools.ts`, `toolCallbacks.ts`): the custom tool catch was the only
  caller that left it out on purpose, so the parameter is now required and the "no tool name" guard is gone.
- CLI: `apps/cli/src/agent/extension-host.ts` no longer forces `experiments.customTools: true`.
- Webview: `CustomToolsSettings.tsx` and its spec, the `customTools.trust` keys in all 18
  `src/i18n/locales/*/tools.json`.
- Build and deps: the esbuild-wasm copy into `dist/bin` (`packages/build/src/esbuild.ts`), `esbuild-wasm` in
  `src/package.json`, the `pnpm-workspace.yaml` override, `.github/dependabot.yml`, `knip.jsonc`; `execa` and `openai`
  in `packages/core/package.json` (knip reported them unused after the registry went).
- `scripts/test-only-exports-allowlist.mjs` entry for `defineCustomTool`; `custom_tool` in the agent-interchange tool
  vocabulary (it was never a name a model called).
- Docs: `docs/02-extension-host.md` (startup step), `docs/10-adding-things.md`, a comment in
  `RooDirectoryResolver.ts`.

Kept (not part of the feature):

- `ToolGroupConfig.customTools` / `TOOL_GROUPS.edit.customTools` (`packages/types/src/tool.ts`) and its readers in
  `filter-tools-for-mode.ts`, `validateToolUse.ts` and `shared/modes.ts`: the opt-in tools of a group enabled by a
  model's `includedTools`, unrelated.
- `ChatCompletionCustomTool` comments in `converters.ts` / `filter-tools-for-mode.ts` and the converter spec: the
  OpenAI SDK tool type.
- `gemini-3.1-pro-preview-customtools` in `providers/gemini.ts`, `vertex.ts` and `claude-model-tables.json`: a model id.
- `RooProtectedController` still protects `~/.roo/**`; only the spec row naming a custom tool file went (the
  `~/.roo/mcp.json` row covers the same path).
- `strict-schema-characterization.spec.ts`: its "custom" tool set tests the providers' strict-schema conversion of
  shapes the native tools lack (MCP servers can send them too). Renamed to `edgeShape`, snapshot keys renamed, content
  unchanged.
- `CHANGELOG.md` and `ai_plans/` history.

## Experiments mechanism (second commit)

Removed:

- `packages/types/src/experiment.ts` and `experiments.spec.ts`, the `experiments` key of `globalSettingsSchema`, the
  `experiments` field of the extension state (`vscode-extension-host/state.ts`) and of `CreateTaskOptions`.
- The `experiments` parameters and fields that only carried the flags: `filterNativeToolsForMode`,
  `filterMcpToolsForMode`, `isToolAllowedForMode` and `validateToolUse` (with the experiment-gated tool check),
  `rejectMalformedToolCall` and the tool-use validation context, `build-tools.ts`, `ApiRequestBuilder.ts`,
  `TaskContextManager.buildCondensingMetadata`, `Task`, `BackgroundTaskRunner`, `ClineProvider`,
  `ProviderStateBuilder`, `getEnvironmentDetails`, the `experiments` branch of `messageHandlers/settings.ts`.
- Webview: `ExperimentalSettings.tsx`, `ExperimentalFeature.tsx`, the Experimental tab (nav entry, section name,
  search index entries), `setExperimentEnabled` in `settingsDraftStore.ts`, the `experiments` entry of the save
  schema, the `experiments` merge in `extensionStateReducer.ts`, the `sections.experimental` key and the whole
  `experimental` section of all 18 `settings.json` (it still held strings of experiments retired long ago).
- `apps/cli/README.md` no longer lists experiments among the settings the editor passes to the CLI.

Kept:

- `experimentalDecorators` in `src/tsconfig.json`, the tree-sitter fixtures, the Portuguese verb "experimente" in two
  locale strings, "Separation experiment" in `scripts/agent-bench/README.md`, the other branches' changesets, and
  `CHANGELOG.md`.

## Stored settings

An existing install may still store `experiments` in globalState (`customTools`, `preventFocusDisruption`, older
ids). `ContextProxy.migrateRemovedExperiments` reads the raw key at startup, moves `preventFocusDisruption: true` to the
top-level `preventFocusDisruption` setting (the migration #1467 introduced), and deletes the key. The schema no longer
knows `experiments`, so a value that slips past is stripped at parse.

An exported settings file may still contain `experiments`. `importExport.ts` lists it in `REMOVED_GLOBAL_SETTINGS_KEYS`,
so the import drops it without an "unknown setting" warning; `importExport.spec.ts` covers it.

## Tests

- Deleted: the registry, runner, serialize, format-native, custom-tool type, project trust, refresh handler,
  `presentAssistantMessage-custom-tool`, `CustomToolsSettings` and build-tools custom-tool specs, the "no tool name"
  case of `presentAssistantMessage-runtime-errors`, the custom cases of the parser snapshot spec, the deferral specs
  and `teaching-errors`.
- Updated snapshots: `NativeToolCallParser.args-snapshot` (two cases removed), `ClineProvider.stateBuilder`
  (`experiments` gone), `strict-schema-characterization` (set renamed), `provider-schema-derivation` (`experiments`
  gone from the global settings keys).
- `registry.spec.ts`: 138 routed message types.
- Experiments used as samples lost that part: the `setExperimentEnabled` and `ExperimentalFeature` tests are deleted;
  `settingsDraftStore.spec.ts`, `ExtensionStateContext.spec.tsx`, `SettingsView.spec.tsx` (the Experimental row) and
  the CLI `extension-host.test.ts` keep their other assertions; `experiments: {}` fixtures are gone.
- `ContextProxy.spec.ts`: the migration case covers `preventFocusDisruption` on, off and absent, and checks the
  `experiments` key is deleted each time.
