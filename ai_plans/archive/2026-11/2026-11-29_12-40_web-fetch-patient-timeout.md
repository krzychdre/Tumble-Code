# web_fetch waits 90 s for a page

**Status:** done on `fix/web-fetch-timeout`
**Related plans:** `2026-11-29_12-05_web-fetch-full-pages.md`, `2026-11-29_11-45_web-fetch-crawl4ai-reader.md`
**Touched:** `packages/types/src/web-tools.ts`, `src/services/web/WebFetchService.ts`,
`src/services/web/WebSearchService.ts`, `src/services/web/__tests__/WebFetchService.spec.ts`

## Problem

`web_fetch` and `web_search` shared one 10 s timeout (`WEB_TOOLS_DEFAULTS.REQUEST_TIMEOUT_MS`). Ten seconds often
does not load a whole page, and the tool should wait the way a person waits for a slow page. Through crawl4ai it
was worse: the server itself allows a page 60 s (`page_timeout=60000`, also the cap the Docker server applies to
a request), so our abort cut the request before the server could answer with its own error.

## Fix

- `FETCH_TIMEOUT_MS` (90 s) for `web_fetch`, both readers: above crawl4ai's 60 s, so a page that never loads reaches
  the model as the server's `Timeout 60000ms exceeded`, with time left for the server's markdown step.
- `SEARCH_TIMEOUT_MS` keeps 10 s for `web_search`: a SearXNG query loads no page.
- The HTML-to-markdown conversion has no limit and needs none: it runs after the download, and the abort signal
  cannot stop synchronous work.

## Tests

The body-drip test in `WebFetchService.spec.ts` now proves the limit: still pending at 89 s, timed out after 90 s.
Setting the constant back to 10 s turned three tests red; the `web_search` timeout test still expects 10 s.
