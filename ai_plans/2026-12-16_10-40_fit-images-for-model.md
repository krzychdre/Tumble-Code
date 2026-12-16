# Images reach the model in a size and format it accepts

Status: in progress (plan v3, owner decisions of 2026-12-16 and two independent reviews applied)

Branch (to create): `fix/fit-images-for-model` from `origin/main`, in a `/tmp` worktree (another agent works in the
live tree). One branch, one commit per part below.

## Symptom

Large images never reach the model, and some images break the whole task. Evidence from the cloud table
`llm_exchanges` and the stored tasks under `~/.config/Code/User/globalStorage/qub-it.tumble-code/tasks`:

| When                                | Model                         | Error                                                                                            | Cause found in the stored request                                                                            |
| ----------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| 2026-11-24                          | Inkling-2-Mini (vLLM on epyc) | `image item with 3888 embedding tokens, which exceeds the pre-allocated encoder cache size 2704` | a 2880 x 2160 JPEG (4.4 MB) read by read_file, sent at full size (task `01a20de0-...`)                       |
| 2026-12-15, 26 requests in 33 tasks | DeepSeek-V4.1-Flash-1214      | `400 invalid PNG: Invalid PNG signature.`                                                        | a file named `.png` that is a 405 x 720 JPEG, declared `image/png` (task `01a27b31-...`, message 8, block 8) |
| 2026-12-15, 3 requests              | DeepSeek-V4.1-Flash-1214      | `400 animated GIF is not supported; provide a still image`                                       | an animated GIF passed through as is                                                                         |
| 2026-12-15                          | DeepSeek-V4.1-Flash-1214      | none, the model never saw it                                                                     | read_file refused `1tau9rb_1.png`: `Image file is too large (5.29 MB MB). The maximum allowed size is 5 MB.` |
| 2026-11-22, 2026-10-21              | Hy4, qwen3.8-27b              | `400 At most 0 image(s) may be provided in one prompt.`                                          | the server runs the model without image input although the profile says it has it                            |

Every image stays in the history and is sent again on every turn, so one bad image fails every later request of the
task: the 33 tasks of 2026-12-15 each retried the same 400 up to 9 times and stopped.

The limits differ per model and per server, so no single size is right. Inkling-2-Mini takes one token per 40 x 40 px
cell and does not resize; its lane (`~/lil/blackwell-llm-docker/krzych/lanes/inkling2-mini.sh` on epyc) has raised
vLLM's cap from 2048 to 4096 px per side since 2026-11-24 (10,609 tokens). Claude 4.7 and later scale anything above
2576 px or 4784 patches of 28 x 28 px themselves; older Claude models 1568 px and 1568 patches. Neither vLLM nor
llama-swap reports an image limit in `/v1/models` (none found; llama-swap only copies a hand-written `metadata:`
block), and the owner will not describe each model by hand.

## Already fixed on main (#1462, 2026-12-16)

`readImageForModel` (`src/core/tools/helpers/imageHelpers.ts`) takes the format of a file read by read_file or an
`@path` mention from its leading bytes (`sniffImageMimeType`), refuses a raster-named file that holds no image, and
sends an animated GIF as its first and last frames (`gifStills`, omggif decode and fast-png encode on the main
thread, capped at 25 million pixels per picture and 200 million drawn). This branch builds on it and does not
change the GIF handling. Open review nits of #1462 taken over here: `ImageMemoryTracker` and `sizeInMB` count the
file on disk instead of the image sent; mentions get no first/last frame notice.

## What is happening in our code

1. Images that do not come from a file read (pasted into the chat, MCP results, feedback) keep the MIME type they
   arrived with, and nothing checks the images already stored in a task's history.
2. The only limit is the file size in bytes (`validateImageForProcessing`, 5 MB by default), shared by read_file and
   `resolveImageMentions.ts:117-131`. Pixels are never checked; a 5.29 MB file is refused instead of scaled. The
   notice appends `MB` to a value `prettyBytes` already formatted.
3. BMP, TIFF, ICO, AVIF and SVG still go out under their extension's MIME type, which providers reject.
4. Images from other sources (pasted into the chat, MCP results, approval and follow-up feedback) become blocks in
   `formatImagesIntoBlocks` (`src/core/prompts/responses.ts:399`) with no check.
5. A provider's refusal of an image is an ordinary API error: auto-retry resends the same request unchanged.

## Design

Three sources of a limit, combined by taking the smallest value of each kind:

1. **The model's documented limit**, new optional `ModelInfo` fields `maxImageSide` (px, longest side) and
   `maxImagePixels` (px, area), filled in the static model tables of every provider whose documentation states one.
2. **A limit learned from a refusal**, per server and model (see part 4). This is the source for local models.
3. **The byte cap**, the `maxImageFileSize` setting (default 5 MB), which now means "the largest image sent to the
   model": a larger image is scaled down until it fits. Its description changes in the 18 webview locales.

With no known limit an image keeps its size; only its MIME type and format are corrected. The first refusal teaches
the limit.

### Part 1: one header reader (`packages/core`)

`imageFileSize` moves from `apps/cli/src/ui/graphics/imageEncoding.ts` to `packages/core/src/utils/imageHeader.ts`,
re-exported from `index.ts` and `cli.ts`; the CLI imports it from `@tumble-code/core/cli`. It gains BMP (width and
height at offsets 18 and 22). Its doc comment loses the resvg-specific parts. The spec moves with it.
`sniffImageMimeType` from #1462 is replaced by it (one header reader; both have a production importer, as the
test-only-exports CI gate requires).

### Part 2: `fitImage` (worker) and `fitImageForModel` (main thread)

`fitImageForModel(base64, limits, region?)` returns `{ mime, data, width, height, scaledFrom? }` or
`{ refused: reason }`. Base64 in and out: the form an image block holds, and a string survives the worker's
structured clone unchanged.

1. The header gives the real format and size; the MIME type always comes from it (fixes `invalid PNG signature`).
2. Fast path on the main thread: PNG, JPEG or WebP within the limits and the byte cap, no region, is returned
   unchanged with the sniffed MIME type.
3. No readable header (TIFF, AVIF, ICO, SVG, corrupt data), or WebP that would need decoding, is refused with the
   format named. A header announcing more than 50 megapixels is refused without decoding.
4. A GIF first goes through `gifStills` from #1462 unchanged (an animated one becomes one or two PNG stills, a still
   one stays a GIF); each resulting image then continues here. Everything else over a limit (PNG, JPEG, BMP, a still
   GIF, any region) goes to the worker: Jimp 1.7 decodes it, crops the
   region, scales it to the largest aspect-preserving size within the limits, and encodes it: a JPEG source stays
   JPEG (quality 85), anything else becomes PNG, and a PNG over the byte cap is encoded as JPEG; if that is still
   over the cap the size shrinks until it fits.
5. A worker failure is a refusal; there is no inline fallback, because decoding on the main thread freezes the
   extension host (measured: 2.5 s for the 2880 x 2160 JPEG, 1.5 s for a 2891 x 2062 PNG).

The worker is `src/workers/fitImage.ts`, a second `workerpool` entry like `workers/countTokens.ts`, at most 2
workers. `fitImageForModel.ts` never imports a value from `fitImage.ts` (esbuild would pull Jimp into
`extension.js`); shared constants live in a Jimp-free module. The entry goes into `src/esbuild.mjs` and
`apps/vscode-nightly/esbuild.mjs` (the nightly build keeps its own list), and
`packages/build/src/__tests__/extension-build-options.spec.mjs` asserts both lists match. The CLI needs nothing:
`apps/cli/scripts/build.sh:167` copies the whole `src/dist`. Jimp because the VSIX is one universal package built with
`--no-dependencies`, so native `sharp` would need per-platform packages; Jimp bundles to about 1 MB.

### Part 3: documented limits in the model tables (`packages/types/src/providers/*`)

Every provider whose documentation states an image limit gets `maxImageSide` / `maxImagePixels` on its models:
Anthropic and Claude on Bedrock and Vertex (4.7 and later: 2576 px, 4784 x 784 px; older: 1568 px, 1568 x 784 px,
platform.claude.com "vision"), OpenAI, Gemini and the others, each value with the documentation page in one comment
per provider file. A provider that does not state a limit is left without one. Dynamic model lists (OpenRouter and
other fetchers) map a limit only where the fetched data carries one.

### Part 4: learning from a refusal

Only refusals whose text states the cause are learned; a generic "anything mentioning image" rule was rejected in
review, because it also matches refusals that shrinking cannot fix (`At most 2 image(s)`, `animated GIF`, "does not
support image input") and would store a wrong, shrinking limit.

| Refusal (substring of `error.message`, with or without the `<Provider> completion error:` prefix) | Learned                                                           | Then                                                            |
| ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------- |
| `N embedding tokens, which exceeds the pre-allocated encoder cache size M` (vLLM)                 | `maxImagePixels` = pixels of the largest image sent x M / N x 0.9 | refit the history with the new limit, retry at once             |
| `At most 0 image(s)`                                                                              | the model takes no images                                         | retry at once; the request no longer carries images (see below) |

Where: the first-chunk catch in `TaskApiLoop` (around `TaskApiLoop.ts:1754-1775`), where the request just sent
(`cleanConversationHistory`, `TaskApiLoop.ts:1666`) is known. That, not the raw history, answers "did the request
carry images" and "which was the largest" (the raw history also holds condensed-away images and images stripped for a
text-only model). The branch runs before the context-window, fail-fast and capped-retry checks of
`RetryHandler.handleApiRequestError`, with its own counter `imageRetries` (like `rateLimitRetries`), at most 3 per
request; after that the error takes the normal path. The retry re-enters `attemptApiRequest`, which rebuilds the
request from the rewritten history (`buildRequestMessages`). These 400s always arrive in the first chunk: `create()`
runs inside the first `next()` (`openChatStream`, `openai.ts:440-452`).

vLLM's N belongs to the item that failed, which need not be the largest image; the estimate may then be too generous
and cost one more refusal before it converges within the cap. `invalid PNG signature` and `animated GIF` are not
learned: the MIME type and the format are fixed on every write to the history (part 5), so they cannot recur.

**"No images" is not a history rewrite.** One helper, `modelSeesImages(api, apiConfiguration)`, answers "does the
current model take images": the model info's `supportsImages` and no learned "no images". `maybeRemoveImageBlocks`
(`image-cleaning.ts:8`), read_file (`ReadFileTool.ts:173` and `:650`) and the read_file schema use it, so images
stay in the history and come back after a switch to a vision mode, and read_file gives its "cannot see images"
notice instead of reading an image that would be dropped. `resolveIncomingImages` (`context.ts:56-63`), which today
never passes `supportsImages`, uses it too.

**The store.** `image-limits.json` in the cache folder (`getCacheDirectoryPath(ContextProxy.instance.globalStorageUri.fsPath)`,
the pattern of `modelCache.ts:84,115` and `modelEndpointCache.ts:20-26`, which already works in the CLI through the
shim). Key: `apiProvider`, the profile's base URL (`providerBaseUrlFields`, `provider-validation.ts:141-156`) and
`getModelId(apiConfiguration)`; both `TaskMessageLogAccess` and the API loop carry `apiConfiguration`. Loaded once
into memory and written atomically, so parallel subagents in one extension host share one map. Entries expire after
7 days, because nothing ever corrects a learned limit upwards and a server's limit changes with its configuration
(Inkling's lane raised it on 2026-11-24).

### Part 5: where images are fitted

1. **Reading a file as an image** (read_file and `@image` mentions share one helper in `imageHelpers.ts`): model
   support check through `modelSeesImages`, 50 MB source guard, read, fit with the current model's limits, then
   `maxTotalImageSize` sums the fitted sizes. The read_file notice says what the model got, e.g.
   `Image file (4.3 MB, 2880x2160, scaled to 1270x952)`; a refusal says why. Mentions keep skipping a refused image.
2. **Every write to the history**, all three in `TaskMessageLog`: `addToApiConversationHistory` (role `user`),
   `flushPendingToolResultsToHistory` (delegation and manual condense) and `overwriteApiConversationHistory`
   (`TaskMessageLog.ts:268`: resume, the parent's return from delegation through `DelegationService.ts:697`, condense
   and truncation in `TaskContextManager.ts:355/512/684`, message edits, and the refit after a refusal). Each passes
   the content through `fitImageBlocks`, which replaces each top-level image block by its fitted version or by a text
   block with the reason; fitted images take the fast path, so an overwrite costs one header pass per image. Images
   never sit inside `tool_result` content (`toolCallbacks.ts:163-197` lifts them; every other `tool_result` is a
   string). This covers pasted images, MCP results, feedback, the empty-response path (`TaskApiLoop.ts:1391`),
   retries, and repairs the 33 tasks of 2026-12-15 on resume. Fitting runs even when the current model cannot see
   images (only MIME and format are fixed then, no limits), because the history outlives a mode switch.
3. **After a mode switch** the history may hold images fitted for a model with larger limits; the next model's
   refusal (part 4) shrinks them. Nothing else is needed.

### Part 6: `image_region` in read_file

When an image was scaled, the model may need a detail at full resolution. read_file gains an optional parameter
`image_region` `{ x, y, width, height }` in the pixels of the original image, ignored for other files. The region is
cropped from the original and fitted like any image, so a small region arrives at full resolution. The notice of a
scaled image tells the model how, with the numbers filled in:
`Scaled from 2880x2160 to 1270x952. To read small details, call read_file again on this path with image_region
{"x": ..., "y": ..., "width": ..., "height": ...} in the original 2880x2160 pixels.`
A region outside the image is clamped; an empty one is an error naming the image size.

Footprint: the schema in `native-tools/read_file.ts` (an object modelled on `indentation`, with its own
`additionalProperties: false` so the `strictTools` conversion in `base-provider.ts:38-60` works), offered only when
`modelSeesImages`; `parseReadFileArgs` (`toolArgParsers.ts:175-198`, which drops unknown keys) reads it, coerces the
numbers and accepts a JSON-string form, because weak models stringify nested objects (the legacy `files` handling at
`:150-171` is the pattern); `ReadFileParams` (`tool-params.ts:33-43`) and `toolParamNames` (`tool.ts:120-150`).
`getReadFileSupportsNote` (`read_file.ts:22-27`) stops promising SVG, ICO, AVIF and WebP. Not changed: the compact
descriptors (they drop optional parameters for small models on purpose), the chat and CLI tool rows, the legacy
`files` shape.

## Failure surface (before / after)

| Scenario                                                       | Before                                          | After                                                                  |
| -------------------------------------------------------------- | ----------------------------------------------- | ---------------------------------------------------------------------- |
| 2880 x 2160 JPEG, Inkling-2-Mini on a server capped at 2048 px | 400, task stuck                                 | one refusal, limit learned, refit, answer; later images fitted at once |
| Same image, Inkling on today's 4096 px lane                    | (sent)                                          | sent at full size                                                      |
| Same image, Claude Opus 5.5                                    | sent, scaled by Anthropic                       | 2576-px rule applied here, fewer bytes on the wire                     |
| JPEG named `.png`                                              | `invalid PNG signature`, every later turn fails | `image/jpeg`, unchanged bytes                                          |
| 5.29 MB PNG via read_file                                      | refused                                         | scaled to fit the 5 MB cap, sent                                       |
| Animated GIF                                                   | 400                                             | frame 0 as PNG                                                         |
| Model served without image input                               | 400 on every turn                               | one refusal, images left out of its requests (kept in the history)     |
| One of the 33 stored tasks, resumed                            | fails again                                     | MIME fixed on resume, continues                                        |
| Small text in a scaled screenshot                              | unreadable                                      | `image_region` at full resolution                                      |
| TIFF, AVIF, ICO, SVG, WebP that needs decoding                 | rejected by the provider                        | text note, the task continues                                          |
| 60-megapixel header                                            | read fully, sent                                | refused before decoding                                                |

## Tests

- `packages/core`: the moved `imageFileSize` spec, plus BMP.
- `src/core/images`: the size rule against fixed cases (edge-limited, area-limited, within limits); `fitImage` directly
  on images generated with Jimp in the test (scaled PNG, GIF to PNG, BMP to PNG, noisy PNG over the cap to JPEG,
  region crop at full resolution); `fitImageForModel` with the pool mocked to run `fitImage` inline (vitest's
  `__dirname` is the source folder, as `countTokens.workerpool-real.spec.ts` shows): mislabelled JPEG byte-identical
  with `image/jpeg`, no limits means no scaling, a 20000 x 20000 header and random bytes refused before the worker,
  a worker failure refused.
- Build: the build-options spec (both builds list `fitImage`), and `pnpm vsix`.
- Refusal: both learned kinds with the real error texts from the evidence (wrapped `OpenAI completion error: 400 ...`
  and unwrapped), each learns the right limit and retries with a request rebuilt from the rewritten history; the
  fourth attempt takes the normal path; `imageRetries` is independent of `retryAttempt`; expiry after 7 days; a 400
  with other text, or a request without images, is untouched; "no images" makes `maybeRemoveImageBlocks` drop images
  while the history keeps them.
- Call sites: read_file and mentions (large file scaled, notice with both sizes, mislabelled file as `image/jpeg`);
  `TaskMessageLog` (all three writers store fitted images; an overwrite with a stored mislabelled image fixes it).
- `image_region`: crop at full resolution, clamping, empty region error, a JSON-string region parsed, the scaled
  notice carries a usable example.
- Limits: the rule that combines model, learned and byte limits (smallest wins, absent means no limit). The table
  values themselves are data and get no test.
- Mutation check per part. Gates before push: touched specs, the full `src`, `packages/core` and `packages/types`
  suites (sequential), `tsc`, eslint, `pnpm knip` (nothing outside `private_docs/`), `pnpm vsix`.

## Not in this branch

1. WebP and AVIF that need decoding become a note; decoding them needs Jimp's wasm codecs and `.wasm` files in `dist`.
2. SVG in read_file could be read as text (it is XML) instead of a refused image.
3. A deterministic 400 that is not about images is still retried up to 9 times.
4. `At most N image(s)` with N above 0 (too many images in one request) is not learned, nor is any refusal whose text
   does not state the cause.
5. Animated WebP and APNG pass the fast path unchanged; whether providers reject them is untested.
6. No live run against a vision model in the gates: the live-test model Qwen3.8-27B is served without image input.
