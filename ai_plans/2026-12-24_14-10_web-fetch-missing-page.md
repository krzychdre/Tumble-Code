# web_fetch: a missing page behind crawl4ai - 2026-12-24

**Status:** done, branch `fix/web-fetch-missing-page`.
**Related plans:** `ai_plans/2026-12-23_19-25_web-fetch-documents.md`.
**Touched:** `src/services/web/WebFetchService.ts`, `src/services/web/__tests__/WebFetchService.spec.ts`,
`.changeset/web-fetch-missing-page.md`.

## Symptom

With the crawl4ai backend a missing raw file is reported as "Blocked by anti-bot protection: Structural: minimal_text
on small page (165 bytes, 14 chars visible)". The model looks for a way around a block instead of correcting the
address.

## Cause

crawl4ai takes a page with very little visible text for a block page and answers HTTP 502. The 14 characters are the
body `404: Not Found`. `fetchDocumentAfter` already asked the target itself after such an error, but rethrew
crawl4ai's message for every answer that was not a PDF, Word or Excel file, so the real status was lost.

Checked against a crawl4ai server on 2026-12-24 with small public files:

- plain text files that exist (12 and 19 visible characters) get the same 502, so the text was lost too;
- small JSON (18 bytes, `application/json`) is read normally.

## Fix

The method is now `fetchDirectAfter` and uses the answer it already has, without another request:

- 404 or 410: the direct backend's message, `web_fetch got HTTP 404 for <url>; check the URL or ...`;
- OK with a text type other than HTML, or a document: read here, through the direct backend's `readResponse`;
- anything else (HTML, 401, 403, 429, 5xx, network error): crawl4ai's message, as before.

## Tests

404 and 410 report the real status with exactly two requests; a short plain text file is read; a 403 answer, an
ordinary HTML page and an unreachable target keep crawl4ai's message.

## Not covered

A missing `.xml` file goes through `/crawl`, not `/md`, and still shows the anti-bot reason. That reply carries the
target's `status_code` (404), so it could be reported without another request.
