# tools_load is offered only when there are MCP tools to load

**Status:** done
**Related plans:** `2026-12-17_17-00_deferred-tools-always-on.md`
**Touched:** `src/core/task/deferred-tools.ts`, `src/core/task/build-tools.ts`,
`src/core/task/__tests__/deferred-tools.spec.ts`, prompt snapshots under `src/core/prompts/__tests__/__snapshots__/`

## Symptom

`tools_load` is in `ALWAYS_AVAILABLE_TOOLS`, so every request carried its schema (about 1.4 KB), also when nothing
was deferred. Its description points the model at the system prompt's "Deferred tools" section, which is absent when
the catalog is empty. Deferral is always on, but only MCP tools are deferred, so this is every task without an MCP
server and every mode that does not offer MCP (orchestrator, vision, slim and compact profiles).

## Fix

- `applyDeferralStrategy` leaves `tools_load` out of the active tools when it receives no MCP tools. With MCP tools
  present it stays, also once all of them are materialized, so the tool array does not change in the middle of a task
  whose history already holds `tools_load` calls.
- Gemini branch of `buildNativeToolsArrayWithRestrictions`: `allowedFunctionNames` is limited to names that are
  declared or deferred, since Gemini may only allow declared functions. Without it the slim Gemini path would allow
  `tools_load` without declaring it.

## Tests

- `deferred-tools.spec.ts`: no MCP tools gives no `tools_load`; MCP tools keep it, also when all are materialized. The
  `ALWAYS_AVAILABLE_TOOLS` case now passes an MCP tool so `tools_load` is expected in the active set.
- `build-tools-slim-toolset.spec.ts` (unchanged) fails without the `allowedFunctionNames` filter.
- Mutation: replacing the new condition with `false` turns the new spec red.
- Snapshots: `compact-off-golden` tool arrays for modes and profiles without MCP lose exactly the `tools_load` entry;
  `compact-tools/sizes` records one tool fewer there. System prompt text is unchanged.
