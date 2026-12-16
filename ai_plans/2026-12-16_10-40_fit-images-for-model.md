# Images reach the model in a size and format it accepts

Status: done, pending review (plan v3 with the owner decisions of 2026-12-16 and two independent reviews applied)

Branch: `fix/fit-images-for-model` from `origin/main`, in a `/tmp` worktree (another agent works in the live tree).
One commit per part below; part 3 came from `fix/fit-images-provider-limits`.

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

`readImageForModel` (`src/core/tools/helpers/imageHelpers.ts`) took the format of a file read by read_file or an
`@path` mention from its leading bytes, refused a raster-named file that holds no image, and sent an animated GIF as
its first and last frames (`gifStills`, omggif decode and fast-png encode on the main thread, capped at 25 million
pixels per picture and 200 million drawn). This branch keeps the GIF handling unchanged (it moved to
`src/core/images/gifStills.ts`) and replaces the byte sniffing by the header reader of part 1. The open review nits of
#1462 are closed here: the total image size counts the images sent, not the files on disk, and an animated GIF in the
history (a pasted one, or one from a mention) gets a text note naming its frames.

## What was happening in our code

1. Images that do not come from a file read (pasted into the chat, MCP results, feedback) kept the MIME type they
   arrived with, and nothing checked the images already stored in a task's history.
2. The only limit was the file size in bytes (`validateImageForProcessing`, 5 MB by default), shared by read_file and
   `resolveImageMentions.ts`. Pixels were never checked; a 5.29 MB file was refused instead of scaled. The notice
   appended `MB` to a value `prettyBytes` already formatted.
3. BMP, TIFF, ICO, AVIF and SVG went out under their extension's MIME type, which providers reject.
4. Images from other sources became blocks in `formatImagesIntoBlocks` (`src/core/prompts/responses.ts`) with no check.
5. A provider's refusal of an image was an ordinary API error: auto-retry resent the same request unchanged.

## Design

Three sources of a limit:

1. **The model's documented limit**: the optional `ModelInfo` fields `maxImageSide` (px, longest side),
   `maxImagePixels` (px, area) and `imagePatchSize` (px), filled in the static model tables of every provider whose
   documentation states one.
2. **A limit learned from a refusal**, per server and model (part 4). This is the source for local models.
3. **The byte limit**, the `maxImageFileSize` setting (default 5 MB), which means "the largest image sent to the
   model": a larger image is scaled down until it fits. Its description says so in the 18 webview locales. It is
   counted as base64, as providers count it (Bedrock's 5 MB is the base64 string): `fitsByteLimit` in
   `imageFitRules.ts` compares `Math.ceil(n / 3) * 4`, in the fast path and in the worker alike.

`imageLimitsForModel(info, apiConfiguration, maxImageFileSizeMb)` (`src/core/images/imageLimits.ts`) turns them into
one `ImageLimits`: `maxImageSide`, `maxImagePixels` (plain area: the smaller of a documented area without a patch
size and the learned area), `maxImagePatches` (`{ size, count }`, from a documented area with a patch size) and
`maxImageBytes`. Absent means no limit of that kind. With no known limit an image keeps its size; only its MIME type
and format are corrected. The first refusal teaches the limit. A model that takes no images gets no limits at all.

### The size rule (`fitSize`, `src/core/images/imageFitRules.ts`)

The largest aspect-preserving size within every limit, never larger than the image, by Anthropic's reference
algorithm (platform.claude.com, vision coordinates): a binary search for the longest side that fits, the short side
rounded half to even. A side fits when it is within `maxImageSide`, the area within `maxImagePixels`, and, with a patch
size P, `ceil(w / P) * ceil(h / P) <= count`. Patch counting matters: OpenAI rejects (does not scale) an image over
its patch budget, and scaling by plain area overshoots it (8000 x 5000 into 30,000 patches of 32 px: plain area gives
7010 x 4381 = 30,140 patches; the rule gives 6976 x 4360 = 29,866). Claude's A4 reference (1075 x 1520 with 1568 px
and 1568 patches of 28 px) gives 924 x 1307, as documented.

### Part 1: one header reader (`packages/core`)

`imageFileSize` moved from `apps/cli/src/ui/graphics/imageEncoding.ts` to `packages/core/src/utils/imageHeader.ts`,
exported through `utils/index.ts` from `index.ts`, `cli.ts` and `browser.ts`; the CLI imports it from
`@tumble-code/core/cli`. It reads BMP too (width and height at offsets 18 and 22, a negative height meaning rows
top-down). The CLI draws images through resvg, which cannot draw BMP, so `InlineImage.tsx` shows its text fallback
for one. The byte sniffing of #1462 is gone: one header reader serves both.

### Part 2: `scaleImage` (worker) and `fitImageForModel` (main thread)

`fitImageForModel(base64, limits, region?)` (`src/core/images/fitImageForModel.ts`) returns
`{ images, source, region?, animatedFrames? }` or `{ refused: reason }`. Base64 in and out: the form an image block
holds, and a string survives the worker's structured clone unchanged.

1. The header gives the real format and size; the MIME type always comes from it (fixes `invalid PNG signature`).
2. No readable header (TIFF, AVIF, ICO, SVG, damaged data) is refused, naming the formats that can be sent. A header
   announcing more than 50 megapixels is refused without decoding. A region with no pixels inside the image is refused,
   naming the image size; one reaching past the image is clamped.
3. An animated GIF goes through `gifStills` unchanged (one or two PNG stills); both stills then continue here in
   parallel. A still GIF stays a GIF.
4. Fast path on the main thread: PNG, JPEG, GIF or WebP within the limits and the byte limit, no region, is returned
   unchanged with its header's MIME type. A WebP is never decoded: over a size limit it goes out unchanged (a
   documented size limit is where the provider scales down itself, and on main a 1920 x 1080 WebP reached Claude
   Sonnet 4.5 this way); over the byte limit or with a region it is refused.
5. Everything else (BMP always, anything over a limit, any region) goes to the worker: Jimp 1.7 decodes it, crops the
   region, scales it with `fitSize` and encodes it. A JPEG source stays JPEG (quality 85), anything else becomes PNG;
   a PNG over the byte limit is encoded as JPEG on white (JPEG has no alpha, and its encoder would keep the mostly
   black colour under transparent pixels), and a JPEG still over it is made smaller until it fits. A limit not even a
   1 x 1 image fits in fails.
6. A failure of the worker (a crash, its termination, no memory) is thrown, because it says nothing about the image:
   read_file turns it into a note naming the cause, and the history keeps the image as it was (part 5). Only causes
   in the image itself are refusals: no readable header, over 50 megapixels, an empty region, a WebP over the byte
   limit or with a region, an animated GIF too large to compose. There is no inline fallback, because decoding on the
   main thread freezes the extension host (measured: 2.5 s for the 2880 x 2160 JPEG, 1.5 s for a 2891 x 2062 PNG).

The worker is `src/workers/fitImage.ts` (`scaleImage` from `src/core/images/scaleImage.ts`), a second `workerpool`
entry like `workers/countTokens.ts`, at most 2 workers (`src/core/images/fitImagePool.ts`). No extension-host module
imports a value from `scaleImage.ts` (esbuild would pull Jimp into `extension.js`); what both sides share lives in
`imageFitRules.ts`. The entry is in `src/esbuild.mjs` and `apps/vscode-nightly/esbuild.mjs`, and
`packages/build/src/__tests__/extension-build-options.spec.mjs` asserts that both lists match. The CLI needs nothing:
`apps/cli/scripts/build.sh` copies the whole `src/dist`. Jimp because the VSIX is one universal package built with
`--no-dependencies`, so native `sharp` would need per-platform packages.

### Part 3: documented limits in the model tables (`packages/types/src/providers/*`)

Claude (Anthropic, Bedrock, Vertex: 4.7 and later 2576 px and 4784 patches of 28 px, older 1568 px and 1568 patches),
OpenAI (patch budgets of 32 px, and the tiled models' 2048 px), Nova, Mistral, Z.ai, Qwen and DeepSeek carry
`maxImageSide` / `maxImagePixels`, and `imagePatchSize` where the vendor counts the area in patches (28 on Claude,
32 on OpenAI's patch-budget models and Qwen), each with its documentation page in a comment per provider file. A
provider that does not state a limit has none. Dynamic model lists map a limit only where the fetched data carries
one.

### Part 4: learning from a refusal

Only refusals whose text states the cause are learned; a generic "anything mentioning image" rule was rejected in
review, because it also matches refusals that shrinking cannot fix (`At most 2 image(s)`, `animated GIF`, "does not
support image input") and would store a wrong, shrinking limit.

| Refusal (HTTP 400, substring of `error.message`, with or without the `<Provider> completion error:` prefix) | Learned                                                           | Then                                                     |
| ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | -------------------------------------------------------- |
| `N embedding tokens, which exceeds the pre-allocated encoder cache size M` (vLLM)                           | `maxImagePixels` = pixels of the largest image sent x M / N x 0.9 | the history is refitted, the request sent again at once  |
| `At most 0 image(s)`                                                                                        | the model takes no images                                         | sent again at once; the request no longer carries images |

`learnFromImageRefusal(error, sent, apiConfiguration)` runs in the first-chunk catch of
`TaskApiLoop.attemptApiRequest`, where the request just sent (`cleanConversationHistory`) is known: it, not the raw
history, answers "did the request carry images" and "which was the largest". It learns nothing from a request without
images or a status other than 400. On a learned limit the loop calls `overwriteApiConversationHistory` (which refits,
part 5) and re-enters `attemptApiRequest` with the same `retryAttempt` and `imageRetries + 1`; it runs before the
context-window, fail-fast and capped-retry checks of `RetryHandler.handleApiRequestError`. At most 3 such retries per
request (`MAX_IMAGE_RETRIES`); the count travels into the normal path's retries, so a fourth refusal takes the normal
path for good. These 400s always arrive in the first chunk: `create()` runs inside the first `next()`.

vLLM's N belongs to the item that failed, which need not be the largest image; the estimate may then be too generous
and cost one more refusal, and a second learned value only ever lowers the first. `invalid PNG signature` and
`animated GIF` are not learned: the MIME type and the format are fixed on every write to the history (part 5).

**"No images" is not a history rewrite.** `modelSeesImages(info, apiConfiguration)` answers "does the model take
images": the model info's `supportsImages` and no learned "no images". `maybeRemoveImageBlocks` takes its answer as
a boolean (`ApiRequestBuilder.buildRequestMessages`), and read_file (its image reading and its final image check),
the read_file schema (`build-tools.ts`) and mentions (`resolveIncomingImages` in `context.ts`) ask it, so images stay
in the history and come back after a switch to a vision mode, and read_file gives its "cannot see images" notice
instead of reading an image that would be dropped. The condense request (`summarize.ts`) keeps the model info's
`supportsImages`: its handler may run another profile, whose learned limits are not known there.

**The store.** `image-limits.json` in the cache folder (`getCacheDirectoryPath(globalStoragePath)`, like
`modelCache.ts` and `modelEndpointCache.ts`; it works in the CLI through the shim). `loadLearnedImageLimits` reads it
once on activation into one in-memory map per extension host, so parallel subagents share it and every reader is
synchronous; an unreadable file is logged and ignored. Each learned limit is written at once with
`writeFileAtomic`; a failed write is only logged, so the limit holds in memory and the retry still runs. Key: `apiProvider`, the profile's base
URL (`providerBaseUrlFields`) and `getModelId(apiConfiguration)`. Entries expire after 7 days, because nothing ever
raises a learned limit and a server's limit changes with its configuration (Inkling's lane raised it on 2026-11-24).

### Part 5: where images are fitted

1. **Reading a file as an image** (read_file and `@image` mentions share `readImageForModel(filePath, limits,
region?)` in `imageHelpers.ts`): the model check through `modelSeesImages` (read_file's notice names the modes
   that can see images, as before), a 50 MB guard on the file, read, fit with the current model's limits, then
   `maxTotalImageSize` sums the sizes of the images sent. `imageNotice` says what the model got, e.g.
   `Image file (4.51 MB, 2880x2160). Scaled from 2880x2160 to 2236x1677 to fit the model's image limits.`; a refusal
   is a note naming the reason (`The image was not sent to the model: ...`), not a tool error. Mentions skip a refused
   image. Without a current task the model is unknown, so a mention gets the byte limit only; the task fits it again
   when it enters the history.
2. **Every write to the history**, all three in `TaskMessageLog`: `addToApiConversationHistory` (role `user`),
   `flushPendingToolResultsToHistory` (delegation and manual condense) and `overwriteApiConversationHistory` (resume,
   the parent's return from delegation, condense and truncation in `TaskContextManager`, message edits, and the refit
   after a refusal). Each passes the content through `fitImageBlocks` (`src/core/images/fitImageBlocks.ts`), which
   fits the blocks in parallel (the pool queues them to its two workers) and replaces each top-level image block by
   its fitted version, by two stills after a note for an animated GIF, or by a text block with the reason; after a
   worker failure the block stays as it was, for a later fit. A message without images costs nothing; a fitted image takes the fast path, one header
   read. Images never sit inside `tool_result` content (`toolCallbacks.ts` lifts them; every other `tool_result` is a
   string). This covers pasted images, MCP results, feedback, the empty-response path, retries, and repairs the 33
   tasks of 2026-12-15 on resume. Fitting runs even when the current model cannot see images (only MIME and format are
   fixed then, no limits), because the history outlives a mode switch.
3. **When the limits change.** `TaskMessageLog` keeps the limits (as JSON) the history was last fitted to. When
   `addToApiConversationHistory` or `flushPendingToolResultsToHistory` computes other limits (a mode switch, a learned
   limit), it fits the whole history, not only the new message. Example: a 1440 x 12000 MCP screenshot stored under a
   model with no limits, then a Claude mode; Anthropic rejects a side over 8000 px with a 400 that is not learned, so
   the refit must come before the request.
4. **In place.** `overwriteApiConversationHistory` installs the given array at once, because others hold it
   (concurrent pushes, `PendingEditOperations`), then replaces the content of each message with images inside that
   array, then saves. The refit of point 3 works the same way on the current array.

The read_file notices in `src/i18n/locales/*/tools.json` take a formatted size: `imageTooLarge` no longer appends
`MB` to it, and `imageWithSize` carries the file size and the pixel size.

### Part 6: `image_region` in read_file

When an image was scaled, the model may need a detail at full resolution. read_file has an optional parameter
`image_region` `{ x, y, width, height }` in the pixels of the original image, ignored for other files. The region is
cropped from the original and fitted like any image, so a small region arrives at full resolution. The note of a
scaled image tells the model how, with a call it can copy (read_file's own path and a region as large as the image
sent, which arrives unscaled):
`Small details may be unreadable at this size. To read part of the image at full resolution, call read_file again on
this path with image_region, a rectangle in the pixels of the original 2880x2160 image (x and y are its top-left
corner). A rectangle of up to 2236x1677 pixels arrives unscaled. Example for the top-left part:
{"path":"shot.png","image_region":{"x":0,"y":0,"width":2236,"height":1677}}`
The compact profile does not get this hint: its toolset has no `image_region`.

Footprint: the schema in `native-tools/read_file.ts` (an object with integer `x`, `y`, `width`, `height`, all
required inside it, `additionalProperties: false` so the `strictTools` conversion works), offered only when
`modelSeesImages` (the example call is only in the scaled-image note); `parseReadFileArgs` (`toolArgParsers.ts`) reads it, coerces
numeric strings and accepts a JSON-string form, because weak models stringify nested objects; all four 0 means no
region, because a strict schema makes the model fill every parameter. `ReadFileParams` and `ImageRegionParams`
(`tool-params.ts`), `toolParamNames` (`tool.ts`). `getReadFileSupportsNote` names PNG, JPG, JPEG, GIF and BMP only.
Not changed: the compact descriptors (they drop optional parameters for small models on purpose), the chat and CLI
tool rows, the legacy `files` shape.

## Failure surface (before / after)

| Scenario                                                       | Before                                          | After                                                                  |
| -------------------------------------------------------------- | ----------------------------------------------- | ---------------------------------------------------------------------- |
| 2880 x 2160 JPEG, Inkling-2-Mini on a server capped at 2048 px | 400, task stuck                                 | one refusal, limit learned, refit, answer; later images fitted at once |
| Same image, Inkling on today's 4096 px lane                    | (sent)                                          | sent at full size                                                      |
| Same image, Claude Opus 5.5                                    | sent, scaled by Anthropic                       | 2576-px and patch rule applied here, fewer bytes on the wire           |
| Large image, OpenAI patch-budget model                         | rejected over the patch budget                  | scaled to the largest size within the budget                           |
| JPEG named `.png`                                              | `invalid PNG signature`, every later turn fails | `image/jpeg`, unchanged bytes                                          |
| 5.29 MB PNG via read_file                                      | refused                                         | scaled to fit the 5 MB limit, sent                                     |
| Animated GIF                                                   | 400                                             | first and last frames as PNG, with a note                              |
| Model served without image input                               | 400 on every turn                               | one refusal, images left out of its requests (kept in the history)     |
| One of the 33 stored tasks, resumed                            | fails again                                     | MIME fixed on resume, continues                                        |
| Small text in a scaled screenshot                              | unreadable                                      | `image_region` at full resolution                                      |
| TIFF, AVIF, ICO, WebP over the byte limit                      | rejected by the provider                        | text note, the task continues                                          |
| WebP over a size limit                                         | sent, scaled by the provider                    | sent unchanged, scaled by the provider                                 |
| MCP screenshot of 1440 x 12000, then a switch to a Claude mode | (sent; 400 over 8000 px)                        | history refitted at the first write under the new limits               |
| The fitImage worker crashes                                    | (no worker)                                     | the image stays in the history; read_file notes the error              |
| 60-megapixel header                                            | read fully, sent                                | refused before decoding                                                |

## Touched

- `packages/core/src/utils/imageHeader.ts` (new, from the CLI), `utils/index.ts`; spec `utils/__tests__/imageHeader.spec.ts`.
- `apps/cli/src/ui/graphics/imageEncoding.ts`, `InlineImage.tsx` and their tests.
- `src/core/images/` (new): `imageFitRules.ts`, `scaleImage.ts`, `fitImagePool.ts`, `fitImageForModel.ts`,
  `gifStills.ts` (moved), `fitImageBlocks.ts`, `imageLimits.ts`, with specs.
- `src/workers/fitImage.ts` (new), `src/esbuild.mjs`, `apps/vscode-nightly/esbuild.mjs`,
  `packages/build/src/__tests__/extension-build-options.spec.mjs`, `src/package.json` (`jimp` ^1.7), `pnpm-lock.yaml`.
- `src/extension.ts` (load the learned limits), `src/core/task/TaskApiLoop.ts`, `TaskMessageLog.ts`,
  `ApiRequestBuilder.ts`, `build-tools.ts`, `src/core/condense/summarize.ts`, `src/api/transform/image-cleaning.ts`.
- `src/core/tools/helpers/imageHelpers.ts`, `ReadFileTool.ts`, `toolArgParsers.ts`,
  `src/core/prompts/tools/native-tools/read_file.ts`, `src/core/mentions/resolveImageMentions.ts`,
  `src/core/webview/messageHandlers/context.ts`.
- `packages/types/src/model.ts`, `tool-params.ts`, `tool.ts`, `providers/*` (part 3).
- `src/i18n/locales/*/tools.json`, `webview-ui/src/i18n/locales/*/settings.json` (18 each).
- `docs/architecture.md` (section "Images on their way to a model"), `docs/02-extension-host.md`,
  `.changeset/fit-images-for-model.md`.

## Tests

- `packages/core`: `imageHeader.spec.ts` (PNG, GIF, BMP top-down, JPEG after other segments, WebP, other bytes).
- `src/core/images`: `fitSize` against fixed cases (side, area, both, one pixel, Claude's A4 reference, OpenAI's
  patch budget where plain area overshoots); `scaleImage` on images made with Jimp in the test (PNG scaled, JPEG stays
  JPEG, GIF and BMP to PNG, noisy PNG over the byte limit to a smaller JPEG, a byte limit no pixel fits, region crop at
  full resolution); `fitImageForModel` with the pool mocked to run `scaleImage` inline (vitest's `__dirname` is the
  source folder): JPEG byte-identical with `image/jpeg`, no limits means no scaling, scaling over a side and over the
  byte limit, BMP to PNG, region clamping, random bytes and a 20000 x 20000 header refused before the worker, an empty
  region refused naming the size, the byte limit counted as base64, a WebP sent unchanged over a size limit and
  refused over the byte limit or with a region, a worker failure thrown. `scaleImage` also puts a transparent PNG on
  white when it becomes a JPEG.
- `imageLimits.spec.ts`: both refusal texts, wrapped and unwrapped, learn the right value and persist it; a second
  value only lowers it; documented, learned and byte limits combine (a patch budget stays a patch budget beside a
  learned plain area); "no images" for one server leaves another server with the same model id alone; a 400 with
  other text, another status, or a request without images teaches nothing; a restart reads the file back; expiry
  after 7 days; a failed write of the store still learns and asks for the retry.
- `TaskApiLoop.image-refusal.spec.ts`: the encoder-cache refusal refits and retries at once without backoff, the retry
  built from the rewritten history; "no images" leaves the images out of the retry and in the history; a fourth
  refusal takes the normal path with `retryAttempt` 0.
- `image-cleaning.spec.ts` (boolean input), `TaskMessageLog.image-fit.spec.ts` (all three writers store fitted images,
  a resumed history's mislabelled image is fixed and an unsendable one becomes a note, an animated GIF becomes a note
  and two stills, a model without images gets the format fixed but no scaling, a switch to smaller limits refits the
  stored images, an overwrite installs the given array at once and fits it in place, an image the worker failed on
  stays, the images of a message are fitted in parallel).
- Call sites: `imageHelpers.spec.ts` (bytes unchanged for JPEG named `.png`, WebP, still and unparsable GIF; a large
  image scaled with both sizes in the notice; refusals for HTML, SVG, a 65535 x 65535 GIF, an animated GIF too large
  to compose, a 51 MB file with its size written once, a worker failure as a note; GIF frames and their notice), `readFileTool.spec.ts` (scaled
  image and notice, mislabelled file as `image/jpeg`, a refusal note, the scaled notice's example call read back as
  given returns the region at full resolution, a region outside the image names its size, total limit),
  `resolveImageMentions.spec.ts`, `InlineImage.test.tsx` (BMP falls back to text).
- `image_region`: `toolArgParsers.spec.ts` (object, numeric strings, JSON string; all-zero, incomplete and non-JSON
  give none), `read_file.spec.ts` (offered with an example only to a model that takes images; the supports note lists
  no SVG, WebP, ICO or AVIF).
- Build: the build-options spec (both builds list both workers).

Mutation checks (each line broken on purpose, a test went red, the line restored):

| Part | Broken line                                               | Red test                                           |
| ---- | --------------------------------------------------------- | -------------------------------------------------- |
| 1    | BMP height read at offset 26 instead of 22                | `imageHeader.spec.ts` BMP                          |
| 1    | CLI draws BMP (exclusion removed)                         | `InlineImage.test.tsx` fallback                    |
| 2    | BMP takes the fast path                                   | `fitImageForModel.spec.ts` BMP to PNG              |
| 2    | no PNG to JPEG switch over the byte limit                 | `scaleImage.spec.ts` byte limit                    |
| 2    | nightly build without the fitImage worker                 | build-options spec (2 tests)                       |
| 3    | patches counted without rounding up                       | `imageFitRules.spec.ts` (2 tests)                  |
| 3    | a documented patch-counted area also used as a plain area | `imageLimits.spec.ts` combine                      |
| 4    | no cap on image retries                                   | `TaskApiLoop.image-refusal.spec.ts` fourth refusal |
| 4    | learning from a request without images                    | `imageLimits.spec.ts` request without images       |
| 5    | `overwriteApiConversationHistory` without fitting         | `TaskMessageLog.image-fit.spec.ts` overwrite       |
| 5    | a refused image kept instead of a note                    | `TaskMessageLog.image-fit.spec.ts` overwrite       |
| 5    | `imageTooLarge` with `{{size}} MB` again                  | `imageHelpers.spec.ts` 51 MB file                  |
| 6    | all-zero region not treated as none                       | `toolArgParsers.spec.ts`                           |
| 6    | `image_region` not passed from the parameters             | `readFileTool.spec.ts` (2 tests)                   |
| 6    | example region as wide as the original                    | `readFileTool.spec.ts` example call                |
| 5    | only the new message fitted after a change of limits      | `TaskMessageLog.image-fit.spec.ts` switch          |
| 5    | overwrite installs a copy of the array                    | `TaskMessageLog.image-fit.spec.ts` overwrite       |
| 5    | a worker failure becomes a note in the history            | `TaskMessageLog.image-fit.spec.ts` worker failure  |
| 5    | blocks fitted one after another                           | `TaskMessageLog.image-fit.spec.ts` parallel        |
| 2    | WebP over a size limit refused                            | `fitImageForModel.spec.ts` WebP                    |
| 2    | byte limit compared with the raw size                     | `fitImageForModel.spec.ts` (2 tests)               |
| 2    | JPEG of a transparent PNG without the white background    | `scaleImage.spec.ts` transparency                  |
| 4    | a failed store write thrown                               | `imageLimits.spec.ts` store write                  |

Real images (the incident's 2880 x 2160 JPEG, 4.31 MB, and a 2891 x 2062 PNG, 4.37 MB, through the built
`dist/workers/fitImage.js`):

| Limits                                   | JPEG 2880 x 2160                                     | PNG 2891 x 2062                                |
| ---------------------------------------- | ---------------------------------------------------- | ---------------------------------------------- |
| `maxImageSide` 4096                      | unchanged, header read only (< 1 ms)                 | unchanged, header read only (< 1 ms)           |
| `maxImageSide` 4096 and 5 MB (as base64) | JPEG 2880 x 2160 (5.75 MB as base64), 1.55 MB, 4.1 s | to JPEG 2891 x 2062, 1.42 MB, 5.7 s            |
| `maxImagePixels` 2704 x 1600 x 0.9       | JPEG 2278 x 1708, 1.26 MB, 4.3 s                     | PNG 2336 x 1666, 3.51 MB, 2.2 s                |
| Claude 2576 px, 4784 patches of 28 px    | JPEG 2212 x 1659 (4740 patches), 1.21 MB, 3.4 s      | PNG 2277 x 1624 (4756 patches), 3.35 MB, 1.8 s |

Times include the worker's start on the first call; the extension host stays free meanwhile.

Gates: src 672 files, 10300 tests passed (36 skipped); `packages/core` 578, `packages/build` 25, `apps/cli` 1619,
`packages/types` 801 passed; `pnpm check-types` and `pnpm lint` clean; `pnpm knip` no findings; no test-only exports;
no unused i18n keys; `check-changesets` passes. The production bundle has `dist/workers/fitImage.js` (1.06 MB) and no
Jimp in `dist/extension.js`. The tool snapshots (`compact-off-golden`, `strict-schema-characterization`,
`NativeToolCallParser.args-snapshot`, `compact-tools/sizes`) carry the new parameter: a full toolset grows by 493
characters, the compact toolsets are unchanged.

## Not in this branch

1. WebP and AVIF are never decoded (a WebP over the byte limit or with a region, and any AVIF, become a note);
   decoding them needs Jimp's wasm codecs and `.wasm` files in `dist`.
2. SVG in read_file is read as text (it is XML); an SVG image pasted or returned by a tool becomes a note.
3. A deterministic 400 that is not about images is still retried up to 9 times.
4. `At most N image(s)` with N above 0 (too many images in one request) is not learned, nor is any refusal whose text
   does not state the cause.
5. Animated WebP and APNG pass the fast path unchanged; whether providers reject them is untested.
6. `gifStills` stays on the main thread, bounded by the caps of #1462 (25 million pixels per picture, 200 million
   drawn).
7. No live run against a vision model in the gates: the live-test model Qwen3.8-27B is served without image input.
8. An image the worker failed on stays unfitted in the history until the next change of limits refits it.
