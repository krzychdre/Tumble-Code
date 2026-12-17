# Tool-schema deferral always on

Status: done, branch `feat/deferred-tools-always-on`

Related plans: `archive/undated/deferred-tool-loading.md` (the design of deferral and `tools_load`),
`archive/2026-05/2026-05-26_too-many-tools-threshold-by-deferred-tools.md` (the warning threshold that rode the flag).

## Problem

Tool-schema deferral (MCP and custom tools advertised by name in a prompt catalog, their schemas loaded on demand
through the `tools_load` meta tool) sat behind the `deferredTools` experiment, off by default. The owner runs with it on
and wants it for every task, with no setting left to turn it off.

## What changed

The `deferredTools` experiment is gone; every place that read it keeps the "on" branch only.

- `packages/types/src/experiment.ts`: `deferredTools` removed from `experimentIds`, `experimentsSchema`,
  `EXPERIMENT_IDS` and `experimentConfigsMap`. An old stored `experiments` object that still carries `deferredTools`
  parses: `z.object` strips the unknown key (checked with `experimentsSchema` and `globalSettingsSchema`).
- `packages/types/src/mcp.ts`: `getMaxMcpToolsThreshold(deferred)` and `MAX_MCP_TOOLS_THRESHOLD_DEFERRED` removed;
  `MAX_MCP_TOOLS_THRESHOLD` is now 120 (the value the deferred path used). `TaskLifecycle.startTask` and the webview hook
  `useTooManyTools` read the constant.
- `src/core/task/build-tools.ts`: both returns (Gemini `includeAllToolsWithRestrictions` and the normal one) always run
  `applyDeferralStrategy`; the unused full-universe `allTools` array is gone; `deferredCatalog` is a required field of
  the result.
- `src/core/task/ApiRequestBuilder.ts`: the deferred-tool directory is always rebuilt from the catalog (no
  `if (deferredCatalog)`).
- `src/core/task/deferred-tools-resolver.ts`: `tryAutoMaterializeDirectCall` lost its `experiments` option.
- `src/core/assistant-message/steps/toolUseGuards.ts`, `steps/toolUseRun.ts`, `presentAssistantMessage.ts`: the empty
  `tools_load` arguments allowance and the direct-call auto-materialization always apply;
  `answerDeferredDirectCall` lost its `stateExperiments` parameter; the MCP path no longer reads provider state just
  for the flag (and the try/catch around it went with it).
- `src/core/prompts/sections/deferred-tools.ts`, `system.ts`, `types.ts`, `system-prompt-input.ts`: the `experiments`
  field of `SystemPromptOptions` and `SystemPromptState` existed only for this flag and is removed.
- `webview-ui`: `experimental.DEFERRED_TOOLS` strings removed from all 18 locales; the settings search entry removed.
  `ExperimentalSettings` lists `experimentConfigsMap`, so the checkbox disappears with the map entry.

Conditions of deferral that stay exactly as they were:

- Only MCP tools and filesystem custom tools are deferred; native tools never are.
- Names in `ALWAYS_AVAILABLE_TOOLS` are never deferred; tools the task loaded (`materializedDeferredTools`) are
  promoted back into the tools array.
- The prompt catalog is empty (no section) when no MCP or custom tool would be deferred.
- The compact profile builds its prompt before any deferral work (no catalog under compact); a slim profile with
  `slimHidesMcp` drops MCP before deferral, so nothing is catalogued.
- The prompt catalog lists MCP tools only (`customTools: []` in `system.ts`), while the API layer also defers custom
  tools.

## Tests

- Flag-off cases deleted: `deferred-tools-resolver.spec.ts` (two), `build-tools-deferral.spec.ts` (one),
  `sections/__tests__/deferred-tools.spec.ts` (one). The remaining deferral tests lost the flag setup.
- Specs that counted MCP names in the tools array now count the full schemas plus the deferred catalog through a shared
  helper `advertisedToolNames` (`src/core/prompts/__tests__/utils.ts`): `build-tools-slim-toolset`,
  `slim-toolset-prompt`, `prefix-stability`. The Gemini non-slim case asserts that MCP schemas are no longer declared.
- `compact-off-golden` non-vacuity: the MCP tool is now checked in the prompt catalog, `tools_load` in the tools array.
- Snapshots updated, diffs read: the default-profile system prompts gain the catalog section at the end; the
  default-profile tools arrays (native and OpenAI-converted) lose the `mcp--docs-server--lookup` schema;
  `compact-tools/sizes.json` drops one tool per mode; the prefix-stability canonical prompt gains the catalog; the
  parity fingerprint of a plain task changes, while the "one deferred tool loaded" fingerprint is unchanged (same
  bytes as with the flag on before). Slim and compact snapshots did not change.
- `ClineProvider.stateBuilder` snapshot: `deferredTools: false` gone from the experiments defaults.

## Caveats

- `compact-off-golden.spec.ts` says its snapshots must pass without `-u`; this change legitimately changes the default
  path, so its default-profile snapshots were regenerated.
- `tools_load` is in `ALWAYS_AVAILABLE_TOOLS`, so it is advertised even when nothing is deferred (no MCP server, no
  custom tool) and its description then points at a "Deferred tools" section that is absent. Unchanged by this branch.
- On the Gemini branch `allowedFunctionNames` names deferred tools whose schemas are not declared; `gemini.ts` does not
  send `allowedFunctionNames`, so the provider never sees the mismatch.
