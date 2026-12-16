# Animated GIF stills made in the fitImage worker

Status: done, pending review

Branch: `fix/gif-stills-in-worker` from `origin/main` 31e7f9efa, in a `/tmp` worktree.

## Related plans

- [2026-12-16_10-05_image-format-sniff-gif-frames.md](2026-12-16_10-05_image-format-sniff-gif-frames.md) (#1462):
  what the stills are, the two caps, the parse fallback.
- [2026-12-16_10-40_fit-images-for-model.md](2026-12-16_10-40_fit-images-for-model.md) (#1463): the fitImage
  worker; its "Not in this branch" item 6 is this plan.

## Touched

- `src/core/images/gifStills.ts`: `fitGif`, the worker's second method; `parseGif` and `gifStills` are now private.
- `src/core/images/imageFitRules.ts`: `fitSingleImage` (was `fitOne` in `fitImageForModel.ts`, now given the scale
  function), `FitGifRequest`, `FitGifResponse`; `FitImageResponse` renamed `FittedImage` (one name for one shape).
- `src/core/images/fitImageForModel.ts`, `fitImagePool.ts` (`runFitGifWorker`), `scaleImage.ts`,
  `src/workers/fitImage.ts`.
- Tests: `src/core/images/__mocks__/fitImagePool.ts` (new, shared inline pool), `fitImageForModel.spec.ts`,
  `imageHelpers.spec.ts`, `readFileTool.spec.ts`, `TaskMessageLog.image-fit.spec.ts`,
  `packages/build/src/__tests__/extension-build-options.spec.mjs`.
- `docs/architecture.md` ("Images on their way to a model"), `.changeset/gif-stills-in-worker.md`.

## Problem

`gifStills` (omggif decode, fast-png encode, about 180 million pixels a second) ran synchronously on the extension
host from `fitImageForModel`. Since #1463 that is every write of an image to the task history, not only read_file.
Measured on two animated GIFs of the incident folder, the call blocked the extension host for 908 ms (4.3 MB, 156
frames) and 682 ms (3.7 MB, 24 frames 1280 x 720), freezing every extension in the window.

## Fix

- Every GIF goes to the worker whole, as `fitGif({ data, header, limits, region })`: telling a still GIF from an
  animated one means parsing it, and omggif must not reach `extension.js`. The worker parses it; a still GIF, or one
  omggif cannot parse, is fitted like any image; an animated one becomes its stills, each fitted. One round trip per
  GIF, in the same pool of at most two workers.
- The main thread keeps the header read and its refusals (no header, over 50 megapixels, empty region) and clamps
  the region before the worker.
- `fitSingleImage` (fast path, WebP rules, else `scale`) is shared: the main thread passes `runFitImageWorker`, the
  worker passes `scaleImage`.
- Both caps keep their values. The picture cap still bounds the allocation a declared size causes, now in the worker;
  the drawn-pixel cap now bounds a worker's time per GIF.
- Unchanged: the frames and their disposal, first frame only over the drawn cap, refusal over the picture cap, the
  notices, the worker-failure handling (the history keeps the block, read_file notes it). A still GIF within the
  limits now costs a worker round trip instead of none.

## Tests

- The four specs that ran the pool inline now share `__mocks__/fitImagePool.ts` (`vi.mock` without a factory), which
  runs `scaleImage` and `fitGif` inline. The GIF cases of #1462/#1463 (disposal 1/2/3, first frame only, both caps,
  unparsable GIF, notices, history funnel) run through `fitGif` unchanged.
- `fitImageForModel.spec.ts`: a still GIF and an animated GIF cropped to a region in the worker (the request's
  region and both worker branches).
- Build-options spec: an in-memory esbuild of the release extension (about 1 s) with a metafile lists no module of
  omggif, fast-png or Jimp.

Mutation checks (each line broken on purpose, a test went red, the line restored):

| Broken line                                   | Red test                                                                        |
| --------------------------------------------- | ------------------------------------------------------------------------------- |
| `fitImageForModel` imports `fitGif` directly  | build-options spec, image decoders                                              |
| a still GIF returned without `fitSingleImage` | `fitImageForModel.spec.ts` still GIF region                                     |
| stills fitted without the region              | `fitImageForModel.spec.ts` animated GIF region                                  |
| region left out of the worker request         | `fitImageForModel.spec.ts` (2 tests)                                            |
| picture cap removed                           | `imageHelpers.spec.ts` animated GIF too large                                   |
| omggif parse error not caught                 | `imageHelpers.spec.ts` odd.gif unchanged                                        |
| GIFs take the single-image path               | 8 tests in `imageHelpers`, `readFileTool`, `TaskMessageLog`, `fitImageForModel` |

## Measured

The same two GIFs through `fitImageForModel` with `maxImageSide` 8000 and 5 MB, the built worker, a 1 ms timer
recording the longest event-loop stall:

| GIF                          | Before: main thread blocked | After: main thread blocked | After: total (worker) |
| ---------------------------- | --------------------------- | -------------------------- | --------------------- |
| 4.3 MB, 156 frames           | 908 ms                      | 4 ms                       | 1013 ms               |
| 3.7 MB, 24 frames 1280 x 720 | 682 ms                      | 20 ms                      | 853 ms                |

The stills are byte-identical before and after. The remaining milliseconds are the base64 decode for the header and
handing the string to the worker.

## Gates

src 672 files, 10302 tests passed (36 skipped); `packages/build` 26 passed; `pnpm check-types`, `pnpm lint` clean;
`pnpm knip` no findings; no test-only exports. Production bundle: `dist/extension.js` has no omggif, fast-png or
Jimp module in its source map (nor `GifReader` or `decodeAndBlitFrameRGBA`); `dist/workers/fitImage.js` (1.08 MB)
has all three.

## Not in this branch

1. A worker missing the `fitGif` method fails only at run time; no spec loads the built worker (the measurement
   above did).
