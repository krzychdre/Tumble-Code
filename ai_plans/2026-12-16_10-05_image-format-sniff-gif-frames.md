# Images typed by their bytes; animated GIFs sent as first and last frames

Status: done

Follows [2026-12-16_09-05_cloud-stuck-aborted-subagents.md](2026-12-16_09-05_cloud-stuck-aborted-subagents.md), whose
subagents failed on these images.

## Problem

On 2026-12-15 31 subagents reading `~/.cache/reddit-summaries/images` failed every request with
`400 invalid PNG: Invalid PNG signature.` (28 tasks) or `400 animated GIF is not supported; provide a still image`
(3 tasks). `readImageAsDataUrlWithBuffer` (`src/core/tools/helpers/imageHelpers.ts`) took the MIME type from the file
extension only. In that folder 43 of the 302 `.png` files are JPEGs (leading bytes `ff d8 ff`), and 10 `.gif` files
are animated. Both callers, `read_file` and `@path` mentions, went through that one function.

## Fix

`readImageForModel(filePath)` replaces it and returns `{ dataUrls, animatedFrames? }`:

- The format comes from the leading bytes (PNG, JPEG, GIF, WebP). A file named `.png`/`.jpg`/`.jpeg`/`.gif`/`.webp`
  whose bytes match none of them is refused with an error naming the file; `read_file` shows it, a mention skips it.
  Other image extensions (svg, bmp, ico, tiff, avif) keep the extension's type as before.
- A GIF with more than one frame goes out as two PNGs, its first and last frames. Every frame is drawn over the
  previous ones (`omggif` `decodeAndBlitFrameRGBA`) and disposed as it asks (2 clears its rectangle, 3 restores the
  picture from before it), so the last frame is the picture a viewer shows, not just the last patch. `read_file`'s
  notice says which image is which frame. Both frames, because the first shows the start and the last the result.
- Decoding runs synchronously on the extension host at about 180 million pixels a second, and a GIF's declared sizes
  do not depend on its file size (a 170-byte GIF declaring ten 8000 x 8000 frames took 10.6 s). A picture or first
  frame over 25 million pixels is refused; when composing the last frame would draw over 200 million pixels (about
  a second), only the first frame goes out and the notice says so.
- A GIF omggif cannot parse (it rejects some valid ones, e.g. with a plain text extension) goes out unchanged, as
  before.
- New dependencies, pure JavaScript (bundled into the extension and so into the CLI): `omggif` (GIF decode),
  `fast-png` (PNG encode), `@types/omggif`.

## Measured on the incident folder

473 files: 259 `.png` stay PNG, 161 `.jpeg` stay JPEG, 43 `.png` go out as JPEG, 10 animated GIFs become two PNGs
of 48 KB to 1 MB each. Every GIF within the 5 MB per-file limit gets both frames, in at most about 1.4 s; the two
larger ones (32 MB, 37 MB) never reach the decoder because the size limit refuses them first, and would get their
first frame only, in under a second.

## Tests

- `imageHelpers.spec.ts` on real temp files: a JPEG or WebP named `.png`, an SVG, a still GIF and a GIF omggif cannot
  parse go out unchanged under their real type; an HTML file named `.png` and a GIF declaring a 65535 x 65535 picture
  are refused; a three-frame GIF yields the first frame and the composed last frame for disposal 1, 2 and 3 (pixels
  checked); a GIF whose second frame declares 65535 x 65535 yields its first frame only. The huge sizes are written
  into the headers of a tiny GIF (`gifFixture.ts`).
- `readFileTool.spec.ts`: an animated GIF reaches the tool result as two PNG images, or one, with the matching notice.
- `resolveImageMentions.spec.ts`: a mention attaches both frames.
- Mutation check: removing the sniffing (WebP included), the refusal, the parse fallback, either disposal, a too
  wide clear, the composition, the notice, or the wiring in either caller turns a test red; removing either size cap
  makes the huge-GIF tests run for minutes.
