# web_fetch review fixes: linear HTML conversion, one target guard for both readers, cut result without a store

**Status:** done on `fix/review-web-fetch`
**Related plans:** `2026-11-30_16-30_review-recent-changes.md` (section 3), `2026-11-29_11-45_web-fetch-crawl4ai-reader.md`,
`2026-11-29_12-05_web-fetch-full-pages.md`, `2026-11-29_12-40_web-fetch-patient-timeout.md`
**Touched:** `src/package.json`, `pnpm-lock.yaml`, `src/services/web/WebFetchService.ts`, `src/services/web/addressGuard.ts`,
`src/core/artifacts/spillPolicy.ts`, `src/core/task/Task.ts`, their specs, `.changeset/web-fetch-review-fixes.md`

Owner decisions kept: whole pages (no size cut before the spill policy), 90 s fetch timeout, crawl4ai stays an optional
backend with `direct` as the default, plain http to the crawl4ai server stays allowed.

## 3.2 A 10 MB HTML page blocked the extension host for minutes

**Problem.** `htmlToMarkdown` (`src/services/web/WebFetchService.ts:119`) runs turndown synchronously after the
download, so the 90 s abort cannot stop it. A CPU profile (`node --cpu-prof`, 1 MB of repeated `div/span/a` blocks,
our turndown options) put 2108 of about 2900 samples in turndown 7.2.4's `trimTrailingNewlines`, called from `join`:
`process` folds every child node into one growing string, and `join` trims and re-concatenates that whole string per
child. Reading its end and taking a substring flattens the rope each time, so a parent with k children costs
O(k x output). Neither our `remove` filter nor our options were involved.

**Fix.** turndown 7.2.5 (2026-11-04) rewrote `process`/`join` to push pieces into an array and trim only the last
piece. `src/package.json` now asks for `^7.2.5`; the lockfile changes only the turndown entry. Entry points (`main`,
`module`, `browser`) are unchanged, so the esbuild VSIX bundle and the tsup CLI bundle pick it up as before. No worker
thread and no input cut.

**Measurements** (same generator, our options):

| HTML    | turndown 7.2.4               | turndown 7.2.5 |
| ------- | ---------------------------- | -------------- |
| 0.25 MB | 0.32 s                       | 0.13 s         |
| 0.5 MB  | 0.88 s                       | 0.21 s         |
| 1 MB    | 2.87 s                       | 0.35 s         |
| 2 MB    | 11.6 s                       | 0.68 s         |
| 4 MB    | not run                      | 1.41 s         |
| 10 MB   | about 4-5 min (extrapolated) | 3.50 s         |

The converted markdown of a sample document is byte-identical between the two versions.

**Test.** `WebFetchService.spec.ts` "converts a whole big page in time linear in its size": after a warm-up, the
ratio of the 2 MB to the 0.5 MB conversion time must stay under 8 (linear gives about 3.4, quadratic about 13), and
both outputs must end with the page's last line. Runs in about 1 s.

**Mutation proof.** Installing turndown 7.2.4 again: the test failed with ratio 12.7; reinstalling 7.2.5 turned it green.

## 3.1 crawl4ai path checked only the URL's name, not what it resolves to

**Problem.** `fetch` validated the target with `assertPublicHttpUrl` in `parseUrl` only; the DNS check
(`assertAllowedTarget`) ran only on the direct path. A public-looking name that resolves to a LAN address went to the
crawl4ai server unchecked. The guard also missed NAT64 and 6to4 forms of a private IPv4 address and the `.lan` and
`.corp` suffixes.

**Fix.**

- One target check for both readers: `fetchWithCrawl4ai` (`WebFetchService.ts:338`) calls `assertAllowedTarget`
  (`:480`) before contacting the server, the same function the direct path runs per redirect hop (`:516`).
  `parseUrl` (`:452`) now checks only syntax and scheme; the name check it duplicated lives in `assertAllowedTarget`.
- `addressGuard.ts`: `.lan` and `.corp` join `BLOCKED_HOST_SUFFIXES` (`:21`); `embeddedIPv4` (`:163`) extracts the
  IPv4 address from IPv4-mapped, IPv4-compatible, NAT64 `64:ff9b::/96` and 6to4 `2002::/16` addresses and the IPv4
  rules judge it. A 6to4 or NAT64 address of a public IPv4 host stays allowed.

**Final URL after redirects.** The `/md` reply does not carry one. Checked on the owner's server (crawl4ai 0.9.5,
`192.168.50.194:11235`): `openapi.json` declares the 200 reply of `/md` as an untyped schema, and `POST /md` for
`http://github.com/` (which answers 301 to `https://github.com/`) returned
`{"url": "http://github.com/", "filter": "fit", "query": null, "cache": "0", "markdown": ..., "success": true}`, so
`url` echoes the request. Redirects stay the server's job, as the review concludes. `/crawl` does report
`redirected_url` (`https://github.com/` with `status_code` 307 for the same URL); switching to it is an owner decision
(its reply also carries the raw HTML and several markdown variants, which pressures the 8 MB reply cap).

**Tests.** `WebFetchService.spec.ts`: a name resolving to `192.168.50.194` is refused before the crawl4ai server is
contacted; the request test now expects the page's name to be resolved; the crawl4ai specs run on the stub DNS
instead of the system resolver. `addressGuard.spec.ts`: `searx.lan`, `wiki.corp`, `[64:ff9b::127.0.0.1]`,
`[64:ff9b::a9fe:a9fe]`, `[2002:c0a8:3262::1]`, `[2002:7f00:1::]` are refused; `64:ff9b::5db8:d70e` and
`2002:5db8:d70e::1` (both 93.184.215.14) are allowed.

**Mutation proof.** Dropping the `assertAllowedTarget` call in `fetchWithCrawl4ai`: 4 tests red (including "still
refuses a local target", which proves the name check is no longer duplicated in `parseUrl`). Dropping `.lan`/`.corp`,
the NAT64 branch, or the 6to4 branch: 2 tests red each.

## 3.3 The whole result went inline when the artifact store failed

**Problem.** `ensureToolResultSpill` (`src/core/task/Task.ts:763`) set the spill context only when
`getArtifactStore()` returned a store, and `applyToolResultSpill` (`src/core/artifacts/spillPolicy.ts:219`) returned
the text unchanged for an undefined context, and again when `store.save` threw. A 10 MB page then went whole into
`tool_result`. The 24 KB in plan `2026-11-29_12-05` is the inline budget, never a cut.

**Fix.**

- `ToolResultSpillContext.store` may be undefined. `ensureToolResultSpill` always records the budget, and while the
  store is missing it asks `getArtifactStore()` again on the next dispatch (as before).
- `applyToolResultSpill`: where a spill would happen but nothing can be saved (no store, or the write failed), the
  result becomes the same head/tail preview the spill builds (`:250`), under a note that the full output could not
  be saved and how to get less. The note does not mention `read_artifact` and does not start with the spill prefix,
  so no later pass mistakes it for a spilled result. Results under the budget, or not worth spilling, stay whole as
  before.
- `spillToolResultInBackground` swaps the block whenever the policy changed the text (`Task.ts:859`), and deletes an
  orphaned artifact by the path `store.save` returned (`SpillOutcome.artifactPath`) instead of rebuilding it.

**Tests.** `spillPolicy.spec.ts`: one parametrized case for a failed write and for a missing store checks the note,
head and tail, and size. `Task.spec.ts`: a failed write is cut; a store that cannot be opened (the
`getTaskDirectoryPath` boundary rejects) gives a cut result, and the next dispatch spills to a real artifact; a block
that left the turn before its write settled gets its artifact deleted (this branch had no test).

**Mutation proof.** Returning the whole text without a store, or after a failed write: 1 test red each. Not retrying
the store (`if (this.toolResultSpill)`): 1 red. The old swap condition (`!spilled.artifactId`): 2 red. No orphan path:
1 red.

## Not done

- Review 3.4 (token over plain http, unauthenticated crawl4ai server, DNS rebinding with VS Code's `fetch`, the 8 MB
  crawl4ai reply cap): owner decisions, unchanged.
- Rebinding between our DNS check and the crawl4ai server's own lookup, and redirects inside the server's browser,
  remain the server's job (see 3.1).
- The local-use NAT64 prefix `64:ff9b:1::/48` (RFC 8215) and Teredo `2001::/32` are not decoded; the review did not
  list them.
