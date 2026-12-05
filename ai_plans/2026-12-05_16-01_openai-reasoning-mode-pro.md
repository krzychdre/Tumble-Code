# OpenAI: pro reasoning mode per profile

**Status:** done on branch `feat/openai-reasoning-mode-pro` (worktree `/tmp/roo-wt-openai-1205`), stacked on
`fix/openai-drop-prompt-cache-retention`.
**Related plans:** `ai_plans/2026-12-05_14-00_provider-model-refresh.md` (owner decision: "OpenAI `reasoning.mode:
"pro"`" as its own branch), `ai_plans/2026-12-05_15-52_openai-drop-prompt-cache-retention.md` (the branch below),
`ai_plans/archive/2026-11/2026-11-29_strict-tools-option.md` (the shared profile flag this one follows).
**Touched:** `packages/types/src/model.ts`, `providers/openai.ts`, `provider-settings.ts`,
`provider-config/shared.ts`, `provider-profile.ts`; `src/api/providers/responses-api/request.ts`, `openai-native.ts`;
`webview-ui/src/components/settings/ReasoningModeProControl.tsx` (new), `ApiOptions.tsx`, 18 `settings.json` locales;
specs `openai-native.spec.ts`, `ApiOptions.spec.tsx`, `compact-profile-settings.spec.ts`, `provider-config.spec.ts`,
`provider-profile.spec.ts`, `provider-settings-arms.spec.ts` and the two schema snapshots;
`.changeset/openai-reasoning-mode-pro.md`.

## Problem

OpenAI added a pro execution mode to the Responses API that we could not send. Docs, fetched 2026-12-05:

- Reasoning guide (`developers.openai.com/api/docs/guides/reasoning`), "Reasoning mode": "GPT-5.6 and GPT-6 models
  support `standard` and `pro` reasoning modes in the Responses API. `standard` is the default. Set `reasoning.mode`
  to `pro` for difficult tasks that need more model work and can tolerate higher latency and token usage."
- Same section, effort: "Reasoning mode and reasoning effort are independent. Mode selects standard or pro
  execution, while `reasoning.effort` controls how much reasoning the model applies within that mode. If you omit
  `reasoning.effort`, GPT-5.6 defaults to `medium` in both modes." The example sends
  `"reasoning": { "mode": "pro", "effort": "medium" }` to `gpt-6.2-sol`.
- Pricing: "Pro mode aggregates the model work performed to produce the final answer and bills those tokens at the
  selected model's standard token rates. Pro mode performs more model work than standard mode, increasing token usage
  and cost. Existing Pro model IDs keep their current behavior and pricing." The pricing page lists no separate pro
  mode rate.
- API reference (`responses/methods/create`): "`mode` (string or "standard" or "pro") - Optional - Controls the
  reasoning execution mode for the request. When returned on a response, this is the effective execution mode."
- Changelog, Jul 9 (GPT-5.6 release): "persisted reasoning, `max` reasoning effort, and Pro mode".
- Model pages (`gpt-6.2-sol`, `gpt-6-luna`, `gpt-5.6-luna`) do not mention the mode; the guide's family statement is
  the only per-model source.
- Cache: the prompt caching guide's "Which settings affect the cached prefix?" table lists `model`, `tools`,
  `parallel_tool_calls`, `text.format`, `reasoning.effort`, `text.verbosity` and `context_management`; it does not
  mention `reasoning.mode`, and no page says how the mode affects caching.
- Codex: the Codex CLI (openai/codex main 64486281e) never sends a mode. `Reasoning` in
  `codex-rs/codex-api/src/common.rs` has only `effort`, `summary` and `context`; `models.json` has no mode field. Its
  `ultra` effort is a local multi-agent setting that `resolve_reasoning_effort` (`codex-rs/protocol/src/openai_models/
reasoning_effort.rs`) turns into `max` or the model's `multi_agent_reasoning_effort` before sending. The Codex
  backend is not covered by the API docs, so Codex gets no pro mode.

Which models in our catalogs: OpenAI Native `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6-astra`, `gpt-6-sol`,
`gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6-luna`, `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`. Not `gpt-5.5-pro`,
`gpt-5.4-pro`, `gpt-5.2-pro` ("Existing Pro model IDs keep their current behavior") or any earlier model.

## Fix

- Catalog: `supportsReasoningModePro` (`ModelInfo`, `model.ts`), set on the ten models above in
  `providers/openai.ts`, with the guide quoted in the table comment.
- Profile: shared flag `reasoningModePro: z.boolean().optional()`, registered like `strictTools`: flat schema
  (`provider-settings.ts`), the shared section of a persisted profile (`provider-config/shared.ts`) and its field list
  (`provider-profile.ts`). An unset flag sends nothing.
- Request: `usesReasoningModePro(info, profile)` in `responses-api/request.ts` is the one rule
  (`profile.reasoningModePro === true && info.supportsReasoningModePro === true`). `responsesApiReasoning` takes its
  result and adds `mode: "pro"` inside `reasoning`, so the mode is only sent together with an effort (a profile that
  turned reasoning off gets no `reasoning` block at all, as before). The shared builder passes
  `usesReasoningModePro(params.info, params.profile)`; the Native one-shot completion passes the same for its body.
  Codex goes through the same builder, but no Codex model has the flag, so nothing is sent there.
- Mid-task switches: the handler reads `this.options` (the current profile) and the current model's info on every
  request, so a mode or profile switch takes effect on the next request. A model without the capability ignores the
  flag and hides the checkbox. Picking another model in the settings clears the flag together with `reasoningEffort`
  and the token limits (`handleModelChangeSideEffects`), so pro mode, which costs far more, never carries over to
  another model unnoticed (owner decision 2026-12-05).
- Settings UI: `ReasoningModeProControl` (checkbox plus `StandardTooltip` info icon, as `StrictToolsControl`), shown
  in `ApiOptions` after the Verbosity select when the selected model has `supportsReasoningModePro`, writing through
  `setApiConfigurationField` (the cachedState buffer). Strings under `settings:providers.reasoningModePro` in all 18
  locales.
- CLI: no code. The CLI runs on the provider profiles of the settings file, written flat with the extension's field
  names, so `"reasoningModePro": true` in a profile works as it does in VS Code.

## Tests

- `openai-native.spec.ts`, "request settings" table (both request paths, `toEqual` on the whole settings):
  `gpt-6-luna` with `reasoningModePro: true` sends `reasoning: { effort: "medium", mode: "pro", summary: "auto" }`;
  `gpt-5.1` with the flag on sends no mode; `gpt-6.2-sol` without the flag sends no mode.
- `ApiOptions.spec.tsx`: the checkbox is unchecked for an unset flag, checked for `true`, and a click writes
  `reasoningModePro` through `setApiConfigurationField` (folded into the strict tools test, one row per field and
  value); it is hidden for a model without the capability.
- `providerModelConfig.spec.ts`: a model change clears `reasoningModePro` with the other per-model settings (the
  reset had no test before; the Bedrock custom ARN case was added with it).
- `compact-profile-settings.spec.ts`: the persisted round trip keeps `reasoningModePro` in the shared section.
- Key lists in `provider-config.spec.ts`, `provider-profile.spec.ts`, `provider-settings-arms.spec.ts`; schema
  snapshots gained `reasoningModePro` and `supportsReasoningModePro`.
- Mutations (each restored): the rule ignoring the model flag turned 2 red (`gpt-5.1`, both paths); ignoring the
  profile turned 2 red (`gpt-6.2-sol`, both paths); the builder passing `false` turned 1 red; the one-shot path
  passing `false` turned 1 red; the checkbox reading `!== false` turned 1 red; the checkbox shown without the
  capability turned 1 red; `reasoningModePro` missing from `sharedFieldNames` turned the round trip red (no test caught
  that before the round-trip case got the key); the model-change reset without `reasoningModePro` turned 1 red.

## Open items

- Codex: whether the Codex backend accepts `reasoning.mode` is undocumented and the Codex CLI does not send it. Owner
  decision whether to try it live; until then Codex shows no checkbox.
- Cache: no doc says whether turning pro mode on or off mid-conversation affects prompt cache reuse (the caching
  guide's settings table does not list it).
