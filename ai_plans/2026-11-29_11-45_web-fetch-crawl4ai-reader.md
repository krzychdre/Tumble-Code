# web_fetch reads pages through a crawl4ai server

**Status:** done on `feat/web-fetch-crawl4ai`
**Related plans:** `archive/2026-08/2026-08-24_dsh-adoption-implementation-plan.md` (the native web tools)
**Touched:** `packages/types/src/web-tools.ts`, `packages/types/src/settings-defaults.ts`,
`packages/types/src/vscode-extension-host/state.ts`, `scripts/check-settings-defaults.mjs`,
`src/services/web/WebFetchService.ts`, `src/core/tools/WebFetchTool.ts`,
`webview-ui/src/components/settings/WebToolsSettings.tsx`, `webview-ui/src/components/settings/schema.ts`,
`webview-ui/src/context/extensionStateReducer.ts`, the 18 `settings.json` locales, `apps/cli/README.md`,
`.changeset/web-fetch-crawl4ai.md`, their specs

## Problem

`web_fetch` downloads the HTML itself and converts it with `turndown`. It runs no JavaScript, so a page that loads
its content with a script (most single-page apps and many documentation sites) reaches the model as an empty shell.
A browser-based MCP server does not help on a machine without a desktop (the CLI on a headless server), because
those servers drive a browser running on the same machine.

crawl4ai already runs as a server (`unclecode/crawl4ai`, 0.9.5 on the owner's machine) with a warm browser pool.
Reaching it through MCP was rejected: MCP tools duplicate `web_fetch` in the prompt (weak models then pick between
three readers), the slim toolset hides MCP by default, and MCP results skip the web tools' byte budget.

## Measured server behaviour

`POST <base>/md` with `{"url": ..., "f": "fit"}` and `Authorization: Bearer <token>`:

| case                         | answer                                                          |
| ---------------------------- | --------------------------------------------------------------- |
| page read                    | 200, `{"markdown": ..., "success": true}`                       |
| target answers 404           | 200 with the 404 page's markdown (status not reported)          |
| missing or wrong token       | 401, `{"detail": "Authentication required"}`                    |
| private or unresolvable host | 400, `{"detail": "URL blocked (SSRF protection): URL blocked"}` |
| navigation fails (PDF)       | 500, multi-line `detail`                                        |

Timing against a plain download of the HTML: example.com 0.85 s vs 0.74 s, react.dev 1.77 s vs 1.38 s,
docs.python.org asyncio 3.08 s vs 0.43 s, nodejs.org fs 3.52 s vs 0.85 s. The existing 10 s request timeout holds.

## Design

- New global settings: `webFetchBackend` (`direct` default, `crawl4ai`), `crawl4aiBaseUrl`, `crawl4aiApiToken`.
  The token is a plain setting, not a VS Code secret: global settings reach the CLI through the `vscode` section
  mirror (`src/core/config/cliSettingsMirror.ts`) with no CLI code, and the file is written with mode 0600, the same
  place provider keys are moving to.
- The tool schema and description do not change; the backend is invisible to the model.
- No fallback to the direct reader when crawl4ai fails: the model gets an error naming the crawl4ai server, so it
  never mistakes an empty shell for the page.
- Our URL check (absolute http(s), public host name) still runs before the request; DNS checks and redirects are the
  server's job, and it has its own SSRF guard (table above).

## Fix

- `WebFetchService.fetch` validates the URL once, then calls `fetchWithCrawl4ai` or `fetchDirect` (the old body,
  unchanged). Both share one abort timer and `readUpTo`, the bounded body read the direct path already had.
- `fetchWithCrawl4ai` maps 401 to "check the crawl4ai token", any other non-2xx to the status plus the first line
  of `detail`, a transport failure to "the crawl4ai server did not answer", a 200 without `markdown` (a wrong URL
  such as a SPA host answering every path) to "check the crawl4ai server URL". The reply is capped at 8 MB because
  cut JSON cannot be parsed; the markdown then goes through `truncateToBytes` like a direct read.
- `webFetchConfigError` rejects an empty or non-http(s) server URL before the approval prompt, as `web_search` does
  for SearXNG.
- Settings > Web tools gets a "Page reader" select; the server URL and the token (password field) show only for
  crawl4ai. `apps/cli/README.md` shows the `vscode.settings` keys to write by hand on a machine without VS Code.

## Tests

- `src/services/web/__tests__/WebFetchService.spec.ts`: what reaches the network boundary (`<base>/md`, POST, body
  `{url, f: "fit"}`, Authorization present or absent, trailing slash), truncation, local target refused without a
  request, each error mapping, oversized reply. Mutations that each turned one test red: dropped Authorization
  header, full `detail` instead of its first line, trailing slash kept, 401 branch removed, size check removed.
- `src/core/tools/__tests__/WebTools.spec.ts`: an empty or schemeless server URL fails before approval; a configured
  server goes through approval to `Fetched <url>`.
- `webview-ui/src/components/settings/__tests__/WebToolsSettings.spec.tsx`: the crawl4ai fields appear only for
  crawl4ai and write to `cachedState`; the token field is a password input.
- Live run against the owner's server (crawl4ai 0.9.5): react.dev 2.0 s, 48 KB; nodejs.org fs 2.7 s, 434 KB cut to
  the budget with the notice; wrong token gives the 401 text; a PDF gives HTTP 502 with the server's first detail
  line; a LAN target is refused before any request.

## Caveats

- For a navigation failure the first `detail` line names crawl4ai's internal function, not the browser error that
  follows it; the model still learns that the server could not read the page.
- A target that answers 404 comes back as a normal page, because the server does not report the status.
