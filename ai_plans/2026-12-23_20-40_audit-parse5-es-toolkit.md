# Dependency audit red on main - 2026-12-23

**Status:** fixed on `chore/audit-parse5-es-toolkit`.
**Related plans:** `2026-12-21_15-02_dependency-audit-2026-12-21.md`
**Touched:** `pnpm-workspace.yaml` (overrides), `pnpm-lock.yaml`

## Symptom

`node scripts/audit-gate.mjs` failed on two new high advisories:

- GHSA-wp8c-jm64-5g84 in parse5 >= 7.0.0 < 8.1.1 (via webview-ui > rehype-katex > hast-util-from-html);
- GHSA-mc5p-3gj7-h877 in es-toolkit < 1.53.1 (via mermaid and ink), code injection through `template` options.

## Exposure

Neither was reachable in the webview: its trial production build holds no parse5 (`hast-util-from-html-isomorphic` uses
the browser's own parser there) and no es-toolkit `template`. ink imports only `throttle` from es-toolkit; mermaid
imports `clone`, `isEmpty`, `memoize` and `merge`.

## Fix

Overrides within each package's major line:

- `es-toolkit@^1` to `^1.53.1` (resolves to 1.54.0);
- `hast-util-from-html@^2` to `^2.1.0`, the first release on parse5 8, so parse5 7 leaves the lockfile;
- `parse5@^8` to `^8.1.1`, which also moves jsdom (tests only).

## Tests

Audit gate green (2 accepted advisories), registry signatures verified, webview 3460 tests, apps/cli 1620, type checks of
both, knip clean, trial webview production build.
