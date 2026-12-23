# web_fetch reads PDF and XML links through crawl4ai

**Status**: implemented on `feat/web-fetch-pdf`
**Related plans**: `archive/2026-11/2026-11-29_11-45_web-fetch-crawl4ai-reader.md`
**Touched**: `src/services/web/WebFetchService.ts`, its spec, `apps/cli/README.md`

## Symptom

With crawl4ai as the page reader, every link ending in `.pdf` failed with HTTP 502, also after a retry.

## Cause

`web_fetch` posted every URL to `/md`, which opens it in headless Chromium. The server runs with `text_mode: true`, and
crawl4ai then aborts requests by extension (`browser_manager.py`, `static_extensions`). The browser cancels its own
navigation (`net::ERR_FAILED`) and crawl4ai reports that as 502.

## Measured on crawl4ai 0.9.5

| Link                                                          | `/md`                              | `/crawl`                                |
| ------------------------------------------------------------- | ---------------------------------- | --------------------------------------- |
| `.pdf`                                                        | 502                                | text, with `PDFContentScrapingStrategy` |
| `.xml`                                                        | 502                                | text, with `text_mode: false`           |
| `.svg`                                                        | 502                                | text with `text_mode: false`, but 30 s  |
| `.docx`                                                       | 502                                | fails, the browser starts a download    |
| `.xlsx`, `.xls`, `.pptx`, `.png`                              | 502                                | not tried                               |
| `.odt`, EPUB, ZIP                                             | 502, the browser starts a download | not tried                               |
| `.txt`, `.md`, `.json`, `.csv`, `.py`, `.toml`, `.js`, `.css` | text                               | not needed                              |
| PDF without the extension (`arxiv.org/pdf/1706.03762`)        | 502                                | text, with `PDFContentScrapingStrategy` |

## Fix

`CRAWL4AI_FILE_OPTIONS` maps `.pdf` and `.xml` to the `/crawl` options that read them; every other URL still goes to
`/md`. The extension comes from the URL path, so a query string and upper case do not matter. `/crawl` answers HTTP 200
with `success: false` when it cannot read the file; the tool error then carries crawl4ai's reason and asks for a direct
link (a GitHub `/blob/` link to a PDF is an HTML page).

## Tests

Request body per file type, both error-text shapes, a reply without results. Checked by mutation: `text_mode`, strategy
name, lower-casing, the `success` check and the `Error:` pattern each turn a test red. Also run against the live server.

## Not covered

- PDF links without the `.pdf` extension.
- Office files, archives and images.
- PDFs with the `direct` reader, which accepts only HTML and text.
