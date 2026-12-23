# web_fetch reads PDF, Word and Excel files itself

**Status**: implemented on `feat/web-fetch-documents`
**Related plans**: `2026-12-23_19-05_web-fetch-pdf-xml.md`
**Touched**: `src/services/web/{WebFetchService,boundedBody}.ts`, `src/integrations/misc/extract-text*.ts`, the `web_fetch` tool description

## Problem

- crawl4ai cannot open `.docx` and `.xlsx`, and answers 502 for a PDF whose URL has no `.pdf` (`arxiv.org/pdf/1706.03762`).
- The `direct` reader refused every document, although `read_file` already extracts text from the same formats.

## Design

- `getDocumentTextExtractor(extension)` in `extract-text.ts` gives the in-memory variant of the `read_file` extractors,
  without line numbers.
- `documentExtractorFor` picks it from the response's content type. For a generic octet-stream (GitHub raw, S3) the
  URL's extension decides.
- `direct`: a document response is downloaded whole (50 MB cap, a cut document cannot be parsed) and extracted.
- `crawl4ai`: only when the server answers that it could not read the page, Tumble asks the target itself. A document is
  read locally; anything else rethrows the server's error. A rejected token, a timeout or an unreachable server never
  triggers the second request.
- The second request goes through `requestFollowingRedirects`, so the address guard checks every hop.

`.pdf` and `.xml` links still go to the crawl4ai server first (`/crawl`).

## Caveats

- `.docx` and `.xlsx` are ZIP archives, so a small hostile file could unpack to gigabytes. `unpacksToMoreThan` counts
  the bytes while unpacking (declared sizes can be false) and refuses a document above 200 MB, the owner's choice.
  Measured with exceljs: 105 MB unpacked peaks at 1.5 GB of memory in 11 s, 199 MB at 2.9 GB in 20 s. Files read from
  disk with `read_file` have no such limit.
- A scanned PDF has no text layer and returns empty text.
- The old binary formats `.doc`, `.xls` and `.ppt`, and `.pptx`, are not supported by the extractors.
