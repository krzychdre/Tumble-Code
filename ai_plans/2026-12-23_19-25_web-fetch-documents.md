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

- `.docx` and `.xlsx` are ZIP archives. The 50 MB cap covers the download, not the unpacked size.
- A scanned PDF has no text layer and returns empty text.
- The old binary formats `.doc`, `.xls` and `.ppt`, and `.pptx`, are not supported by the extractors.
