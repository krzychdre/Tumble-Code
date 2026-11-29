# Strict tools: one profile option, off by default

**Status:** implemented on `feat/strict-tools-option`, not merged.
**Touched:** `packages/types/src/provider-settings.ts`, `provider-config/shared.ts`, `provider-profile.ts`;
`src/api/transform/strict-json-schema.ts`, `src/api/providers/base-provider.ts`, `xai.ts`, `openai-native.ts`,
`openai-codex.ts`, `responses-api/request.ts`; `src/core/prompts/tools/native-tools/compact/index.ts` (comment);
`webview-ui/src/components/settings/StrictToolsControl.tsx` (new), `ApiOptions.tsx`, 18 `settings.json` locales;
`apps/cli/src/types/types.ts`, `lib/utils/model-settings.ts`, `provider-config.ts`, `vscode-profiles.ts`,
`apps/cli/README.md`, `apps/cli/examples/README.md`, `cli-settings.example.json`; specs listed under Tests;
`.changeset/strict-tools-option.md`.

## Problem

Every Chat Completions provider sent native tools with `strict: true` and the strict schema (every property in
`required`, `null` stripped from unions), and the Responses API paths (OpenAI Native, Codex, xAI) did the same. Only a
compact profile was exempt (`convertToolsForOpenAI(tools, { compactProfile })`). Strict mode makes a weaker or local
model invent values for parameters it should leave out (read_file's `limit`, `mode`, `indentation`), and some local
servers reject or mishandle it. A user had no way to turn it off without also taking the compact prompt and toolset.

## Change

- New shared profile field `strictTools: z.boolean().optional()` beside `compactProfile` (flat schema, the shared
  section of a persisted profile, its field list).
- One rule, `isStrictTool(profile, toolName)` in `src/api/transform/strict-json-schema.ts`:
  `profile?.strictTools === true && !isMcpTool(toolName)`. Every path that puts a `strict` flag on the wire asks it:
    - `BaseProvider.convertToolsForOpenAI(tools, this.options)` (OpenAI-compatible, OpenAI, DeepSeek, OpenRouter,
      LiteLLM, LM Studio, Qwen Code, Moonshot, Z.ai): strict tool gets the strict schema and `strict: true`, every other
      function tool its own schema and `strict: false`. The `compactProfile` branch is gone; a compact profile is
      non-strict because the flag is unset, and strict if the user turns it on.
    - `toResponsesApiTools(tools, profile)` via `buildResponsesApiRequestBody({ profile: this.options })` (OpenAI
      Native, Codex): strict as before, otherwise the MCP treatment (own `required`, `additionalProperties: false`, which
      the Responses API wants) with `strict: false`.
    - `XAIHandler.mapResponseTools`: strict schema and `strict: true`, otherwise the original schema and `strict: false`.
- Providers whose wire format has no strict flag are unchanged: Anthropic, Anthropic on Vertex, MiniMax (Anthropic
  format), Bedrock, Gemini and Vertex Gemini, Mistral, native Ollama, VS Code LM. Their converters drop the field.
- The literal `strict: true` in `src/core/prompts/tools/native-tools/*.ts` is left in place: every path above either
  overwrites it or drops it, so it never reaches the wire as written. Removing it would change the pinned native-tools
  golden snapshots for no wire effect.
- Settings UI: `StrictToolsControl` (checkbox plus `StandardTooltip` info icon) under "Advanced settings", after
  "Model size", writing through `setApiConfigurationField` (the cachedState buffer). The providers tab is not in the
  static search index (its controls are not searchable), so the index is unchanged.
- CLI: `strictTools` in a `models` entry (any provider, true or false, validated at startup) becomes the extension's
  `strictTools`, written always so a run does not inherit the previous model's value; a VS Code profile's
  `strictTools` is mirrored into the CLI's model settings.

## Tests

- `base-provider.spec.ts`: off for `undefined`, `null`, `{}`, `{ strictTools: false }`, `{ compactProfile: true }`
  sends every native schema unchanged with `strict: false`; on (also with compact) sends read_file strict with every
  property required; MCP stays non-strict with its schema while on. The DEF-C10 block runs with strict on.
  `base-provider.compact.spec.ts` is deleted, its cases folded in here.
- `xai.spec.ts`, `openai-native.spec.ts`: the request's `tools` for off and on (schema and `strict`).
- `moonshot-wire.spec.ts`: the default sends the tool as defined with `strict: false`.
- `strict-schema-characterization.spec.ts` and `compact-off-golden.spec.ts` (c) run with `strictTools: true`, so the
  pinned strict bytes are unchanged; `responses-api-characterization` snapshots updated to the non-strict default.
- `packages/types`: schema snapshots, the shared field lists, and the persisted round trip carries `strictTools`.
- `ApiOptions.spec.tsx`: the checkbox is unchecked for an unset flag, checked for `true`, and a click writes
  `strictTools` through `setApiConfigurationField`.
- CLI: `provider-config.test.ts` (true, false, unset), `model-settings.test.ts` (validation, any provider),
  `vscode-profiles.test.ts` (mirrored), `run.test.ts` expectations.
- Mutations: `isStrictTool` returning `strictTools !== false` (old default on) turned 7 tests red across base-provider,
  moonshot-wire, openai-native and xai; `||` instead of `&&` turned 6 red; the checkbox reading `strictTools !== false`
  turned the ApiOptions case red. All restored.

## Notes

- Behaviour change for every existing profile: strict is now off unless the user enables it. Changeset says so.
- OpenAI's own models handle strict well; users of OpenAI Native or Codex who want it back tick the box.
