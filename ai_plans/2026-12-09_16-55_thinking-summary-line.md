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

- New prompt section PROGRESS SENTENCE (`getThinkingSummarySection`), rendered only when
  `SystemPromptSettings.reasoningCollapsed` is `true`. The condition lives in code: the text never tells the model
  that the interface hides its thinking, because the model cannot check that. It asks, in a round where the model
  thought first or changes its plan, for one full sentence to the user before the tool call: what it found out and
  what it does next, naming the file, error or decision, with one example.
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

## Live check (CLI, Qwen4-35B-A3B, 3 runs per text)

A copy of the installed extension bundle read the section text from a file at the same place in the prompt. Task: two
bugs in a small Python project. Counted rounds after the first (which only reads files) where the model thought and
then called a tool, and whether it wrote a sentence in between:

| Text                                                                                   | Rounds | With sentence |
| -------------------------------------------------------------------------------------- | ------ | ------------- |
| no section                                                                             | 2      | 1             |
| earlier long text (six rules, "the interface hides it", skip conditions)               | 1      | 0             |
| short text with "start your visible text"                                              | 2      | 2             |
| short text with "write one full sentence to the user before you call a tool" (shipped) | 4      | 4             |

The first round, which only reads files, got no sentence with any text.

## Caveats

- The section is unconditional on the model: a model that does not think writes the sentence only when it changes its
  plan. Gating on the model's reasoning capability was not added, because the capability flags differ per provider.
- Three runs per text on one model; the difference between the two short texts is not significant.
