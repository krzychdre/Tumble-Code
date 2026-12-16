# Image limits in the OpenAI-compatible model settings

Status: done, pending review

Branch: `feat/openai-compatible-image-limits` from `origin/main`, in a `/tmp` worktree (another agent works in the
live tree). Follows #1463 (`2026-12-16_10-40_fit-images-for-model.md`).

## Goal

A local model's image limits are known from its config, but #1463 could only learn them from a server's refusal. With
"Image Support" ticked, an OpenAI-compatible profile now takes three numbers, shown only while images are on:

1. **Max tokens per image** (`maxImageTokens`), for example DeepSeek-V4.1-Flash `max_image_tokens: 1024`.
2. **Image token size (px)** (`imagePatchSize`): the side of the square cell one token covers, `patch_size` times the
   spatial merge size or downsample ratio (DeepSeek 14 x 3 = 42, Qwen-VL 14 x 2 = 28, Inkling 40). Empty means 28.
3. **Max images per request** (`maxImagesPerRequest`), for example vLLM `--limit-mm-per-prompt '{"image":8}'`.

The configured values are the base; learned limits apply only where the model info sets nothing.

## Design

- `ModelInfo` gains `maxImageTokens` and `maxImagesPerRequest`. The OpenAI, Qwen and Claude tables move from
  `maxImagePixels = tokens * P * P` to `maxImageTokens: tokens, imagePatchSize: P` (same numbers, same behaviour);
  `maxImagePixels` is plain area only. `imageLimitsForModel` builds `maxImagePatches` from `maxImageTokens` with
  `size: imagePatchSize ?? 28`.
- Size precedence: a model info that sets `maxImageSide`, `maxImagePixels` or `maxImageTokens` gets no learned area.
  Count precedence: `info.maxImagesPerRequest` wins over a learned count.
- Learning: `/At most (\d+) image\(s\)/`. N = 0 is the old "no images"; N > 0 stores a learned count.
  `learnFromImageRefusal` takes the model info and returns false (no retry, the error reaches the user) when the
  refused limit is set in the model info: retrying the same settings would be refused again.
- Count at request time: `maxImagesForModel(info, apiConfiguration)` (0 without images, else the info's count or the
  learned one, undefined for no limit) feeds `maybeRemoveImageBlocks`, which keeps the newest N image blocks of the
  request and turns older ones into "[Referenced image in conversation]". The stored history is not rewritten.
  Callers: `ApiRequestBuilder`, `summarize.ts` (another profile's learned limits are unknown there, so it passes no
  profile). `Task.ts` only had an unused import, removed.
- UI: `OpenAICompatible.tsx` renders the three fields from one table with the existing `ModelInfoNumberField`; a
  positive integer is stored, anything else unsets the field. Keys `settings:providers.customModel.imageLimits.*` in
  all 18 locales.
- CLI: reads `openAiCustomModelInfo` from the same profiles (`apps/cli/src/lib/utils/provider-config.ts`) and has no
  model-info editor of its own, so it gets the limits with no change.

## Files

- `packages/types/src/model.ts`, `providers/{openai,qwen-code,claude}.ts`, fixture `claude-model-tables.json`
- `src/core/images/imageLimits.ts`, `src/api/transform/image-cleaning.ts`, `src/core/task/{ApiRequestBuilder,TaskApiLoop,Task}.ts`,
  `src/core/condense/summarize.ts`
- `webview-ui/src/components/settings/providers/OpenAICompatible.tsx`, `webview-ui/src/i18n/locales/*/settings.json`
- `docs/architecture.md`, `.changeset/openai-compatible-image-limits.md`

## Tests

- `imageLimits.spec.ts`: size precedence per field (area, side, tokens in 28 px cells by default, own cell size),
  learned count and the info's count winning over it, no learning when the refused limit is configured.
- `image-cleaning.spec.ts`: newest N kept across messages, 0 notes all, undefined keeps all, history untouched.
- `TaskApiLoop.image-refusal.spec.ts`: "At most 0" and "At most 1" refusals leave the older images out of the retry.
- `OpenAICompatible.spec.tsx`: the fields hide without images, show the stored values, write a positive integer and
  unset on 0.
