# web_fetch: a missing .xml or .pdf file read as its error page

Status: done, branch `fix/web-fetch-missing-xml-page`.

Touched: `src/services/web/WebFetchService.ts`, `src/services/web/__tests__/WebFetchService.spec.ts`.

## Symptom

With the crawl4ai backend, an `.xml` address that does not exist came back as a successful read when the site answers
with a full HTML error page. The model took the text of that page for the file.

## Cause

For such a page `/crawl` answers `success: true, status_code: 404`: `success` says only that the browser got text.
`readFileWithCrawl4ai` looked at `status_code` only when `success` was false. A `.pdf` address goes the same way.

## Fix

The 404/410 check runs before the `success` check, once for both cases. No additional request.

## Tests

The parametrized missing-file case covers `success: false` and `success: true`.

## Not covered

- A redirected address: `status_code` is then that of the first answer (307), and only `redirected_status_code`
  (crawl4ai 0.8.5 and later) holds the final 404.
- Ordinary pages: the `/md` reply has no status at all, so a long 404 page still comes back as a normal page.
