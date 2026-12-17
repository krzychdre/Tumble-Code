# Remove the custom tools feature

Status: done, pending review

Branch: `refactor/remove-custom-tools` from `origin/main`, in the `/tmp/roo-wt-rm-custom-tools` worktree (two other
agents work in parallel: one moves `preventFocusDisruption` to a normal setting, one removes the `deferredTools` flag).

## Problem

The owner decided to drop the experimental "Enable custom tools" feature: TypeScript or JavaScript files in a
project's `.roo/tools` or in `~/.roo/tools`, bundled with esbuild-wasm and imported into the extension host. Everything
belonging to it goes, unless removing a part would break something that stays.

## Map of uses and decision per place

Removed (only custom tools used them):

- `packages/core/src/custom-tools/` (registry, esbuild runner, serialize, format-native, fixtures, specs) and its export
  in `packages/core/src/index.ts`.
- `packages/types/src/custom-tool.ts` (`defineCustomTool`, `parametersSchema`, the definition types) and its spec.
- The `customTools` experiment in `packages/types/src/experiment.ts` (id, schema key, `CUSTOM_TOOLS` key, default).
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
  `steps/toolUseRun.ts` (`runCustomTool`, the `custom_tool` recording), `validateToolUse.ts` (`isValidToolName` lost
  its `experiments` parameter), `build-tools.ts`, `ApiRequestBuilder.ts`, `src/extension.ts`.
- Deferral: the `customTools` input of `applyDeferralStrategy` (`src/core/task/deferred-tools.ts`) and of
  `getDeferredToolsSection` (`src/core/prompts/sections/deferred-tools.ts`), and the `customTools: []` in
  `system.ts`. The surrounding deferral logic is untouched (the other agent's area).
- `handleError`'s optional tool name (`src/shared/tools.ts`, `toolCallbacks.ts`): the custom tool catch was the only
  caller that left it out on purpose, so the parameter is now required and the "no tool name" guard is gone.
- CLI: `apps/cli/src/agent/extension-host.ts` no longer forces `experiments.customTools: true`; the editor's
  experiments still pass through via `vscodeSettings`.
- Webview: `CustomToolsSettings.tsx` and its spec, its branch and import in `ExperimentalSettings.tsx`, the search
  index entry, the `experimental.CUSTOM_TOOLS` keys in all 18 `settings.json`, the `customTools.trust` keys in all 18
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

## Stored settings

An existing user's `experiments` may still hold `customTools: true`. `experimentsSchema` is a plain `z.object`, so the
key is stripped at parse; a case in `zod-behavior.characterization.spec.ts` pins it
(`globalSettingsSchema.parse({ experiments: { customTools: true } })` gives `{ experiments: {} }`).

## Tests

- Deleted: the registry, runner, serialize, format-native, custom-tool type, project trust, refresh handler,
  `presentAssistantMessage-custom-tool`, `CustomToolsSettings` and build-tools custom-tool specs, the "no tool name"
  case of `presentAssistantMessage-runtime-errors`, the custom cases of the parser snapshot spec, the deferral specs
  and `teaching-errors`.
- Updated snapshots: `NativeToolCallParser.args-snapshot` (two cases removed), `ClineProvider.stateBuilder`
  (`customTools: false` gone), `strict-schema-characterization` (set renamed).
- `registry.spec.ts`: 138 routed message types.
- Specs that used `customTools` as an example experiment id (`settingsDraftStore.spec.ts`,
  `ExtensionStateContext.spec.tsx`) now use `deferredTools`.

## Caveats

- `settingsDraftStore.spec.ts`, `ExtensionStateContext.spec.tsx`, `experiments.spec.ts` and the CLI
  `extension-host.test.ts` now name `deferredTools` / `preventFocusDisruption`, which the parallel branches remove;
  expect conflicts there.
