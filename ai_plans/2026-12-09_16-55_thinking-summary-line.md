# Thinking summary line while thinking is collapsed

**Status:** done on `feat/thinking-summary-line`
**Touched:** `src/core/prompts/sections/thinking-summary.ts` (new), `src/core/prompts/system.ts`,
`src/core/prompts/system-prompt-input.ts`, `src/core/prompts/types.ts`, `src/core/prompts/sections/index.ts`,
`CONTRIBUTING.md`, tests and snapshots under `src/core/prompts/__tests__/`

## Symptom

With "Collapse thinking messages" on (`reasoningBlockCollapsed`, default `true`) the chat shows only a collapsed
"Thinking" row and then a tool call. The user cannot tell what the model concluded without expanding the block. The
owner asked for one short, plain sentence after the thinking that says what the model found out or is doing.

## Fix

- New prompt section THINKING SUMMARY (`getThinkingSummarySection`), rendered only when
  `SystemPromptSettings.reasoningCollapsed` is `true`. It asks for one full sentence in the reply language, concrete
  (file, error, decision), without unexplained abbreviations, with a good and a bad example for weak models.
- The sentence is declared to be the one short sentence that Output Efficiency (long prompt) and the compact head
  already allow before a tool call, so the two rules do not conflict and the section names no other section.
- `buildSystemPromptInput` reads `state.reasoningBlockCollapsed ?? SETTINGS_DEFAULTS.reasoningBlockCollapsed`. The
  live request and the "copy system prompt" preview both go through it. The CLI does not mirror the setting
  (`cliSettingsMirror.ts` lists it as editor-only), so the CLI takes the default `true`, which matches its own
  collapsed thinking row.
- Placement: first entry of the variable tail in both the long and the compact prompt (KV-cache contract rule 1: a
  new section defaults to the tail). It is the same for every mode, so a mode switch still shares the prefix through
  it; toggling the setting re-prefills from the tail only.

## Tests

- `system-prompt-input.spec.ts`: the setting maps to `reasoningCollapsed` (unset gives `true`).
- `prefix-stability.spec.ts`: absent when off; when on it opens the tail of the long and the compact prompt and stays
  in the prefix all modes share.
- Golden and parity snapshots updated: the only diff is the added section.
- Mutations checked: default `?? false` turns the input spec red; dropping the section from the compact tail turns
  the prefix-stability spec red.

## Caveats

- The section is unconditional on the model: a model that does not think is told to skip the sentence. Gating on the
  model's reasoning capability was not added, because the capability flags differ per provider.
- Not verified with a live model run yet.
