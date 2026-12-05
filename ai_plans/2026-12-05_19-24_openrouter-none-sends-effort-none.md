# OpenRouter: "None" sends `effort: "none"`

**Status:** done, branch `fix/openrouter-none-sends-effort-none` (worktree `/tmp/roo-wt-openrouter-1205`), stacked on
`feat/openrouter-reasoning-from-api`.
**Owner decision (2026-12-05):** the "None" entry of the reasoning effort select sends OpenRouter's `effort: "none"`.

## Problem

On a model whose reasoning is optional, the select offered "None" as our `disable` value, which sends no `reasoning`
parameter. OpenRouter then applies its own default, and for most models that is reasoning on (`default_enabled: true`
on 82 of the 122 optional models with levels in the live list of 2026-12-05). A user who picked "None" kept paying for
reasoning. An untouched setting showed "None" too, although the model reasoned.

OpenRouter, reasoning tokens guide (https://openrouter.ai/docs/guides/best-practices/reasoning-tokens, fetched
2026-12-05): `"effort": "none"` "Disables reasoning entirely"; `default_enabled` is the "Default on/off state when the
user has not set `reasoning.enabled`"; `default_effort`: "Pre-select this effort when enabling reasoning"; `mandatory`:
"hide disable controls and do not send `effort: "none"`".

## Fix

`parseOpenRouterModel` (`src/api/providers/fetchers/openrouter.ts`) reads `default_enabled` and maps optional models
so that the select shows what is sent:

| OpenRouter `reasoning` (optional)         | `supportsReasoningEffort`            | `reasoningEffort` (default)                                 |
| ----------------------------------------- | ------------------------------------ | ----------------------------------------------------------- |
| `supported_efforts` (always holds `none`) | the levels as published, with `none` | `none` if `default_enabled` is false, else `default_effort` |
| no `supported_efforts`                    | `none`, `low`, `medium`, `high`      | `none` if `default_enabled` is false, else `medium`         |

The request path needs no change: `none` is a listed level, so `shouldUseReasoningEffort` accepts it and
`getOpenRouterReasoning` sends `{ effort: "none" }`; an untouched setting falls back to the model default. The
settings select shows both `none` and `disable` as "None", and only `none` is now listed.

Not changed:

- Mandatory models: levels and default as before; a stored `none` is dropped.
- Claude models with the thinking toggle (adaptive ids and `OPEN_ROUTER_REASONING_BUDGET_MODELS`: Opus 4.1, 4.5,
  4.6, Sonnet 4.6, Haiku 4.5): the toggle is the off switch, the effort list keeps the levels only and gets no
  default. A default there would be sent with the toggle off (`shouldUseReasoningEffort` accepts a model default).

## Behaviour notes

- An untouched optional model now sends its default explicitly (for example `{ effort: "medium" }` for
  `openai/gpt-5.5`), which is what OpenRouter applied without the parameter.
- Models without published levels and with reasoning on by default (73 in the live list, `default_enabled` true or
  missing) send `{ effort: "medium" }` while untouched, where they sent nothing. OpenRouter publishes no default effort
  for them; `medium` is our choice for "on". Missing `default_enabled` counts as on.
- A profile left on `disable` by an earlier version keeps sending nothing (`shouldUseReasoningEffort` treats
  `disable` as off), so OpenRouter's default applies as before. Opening the settings shows the model default (the
  select clamps a value the model does not list) and stores it.

## Tests

`src/api/providers/fetchers/__tests__/openrouter.spec.ts`:

- Recorded models list: `openai/gpt-5.5` lists `none` and defaults to `medium`; `z-ai/glm-4.7` (no levels) gets the
  generic levels and `medium`; an untouched optional model sends its default, a picked `none` sends
  `{ effort: "none" }`, a stored `none` on a mandatory model is dropped.
- `parseOpenRouterModel` with live objects: `default_enabled: false` with levels (`upstage/solar-pro4`) and without
  (`google/gemma-4-26b-a4b-it`) default to `none`; Sonnet 4.6 and Haiku 4.5 keep the toggle contract.

Mutations (each red, then restored): `default_enabled` ignored (1), `none` filtered from the levels (2), budget models
not treated as toggle models (2), no mapping without levels (3), `default_enabled` ignored without levels (1).

## Open items

- `medium` as the untouched default for models without published levels is our choice, not OpenRouter's.
