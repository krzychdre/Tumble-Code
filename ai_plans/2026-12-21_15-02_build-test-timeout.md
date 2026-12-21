# Extension build test times out on CI

**Status:** fixed on `fix/build-test-timeout`.
**Related plans:** `2026-12-16_11-20_gif-stills-in-worker.md` (added the test).
**Touched:** `packages/build/src/__tests__/extension-build-options.spec.mjs`

## Symptom

Code QA `platform-unit-test` on ubuntu-latest and windows-latest has been red on main since 2026-12-17:
`extension-build-options.spec.mjs > the extension leaves the image decoders to the fitImage worker`, timed out after
5011 to 5092 ms.

## Cause

The test bundles the whole extension with esbuild to check that the image decoders stay out of the bundle. That takes
about 2 s locally and just over 5 s on GitHub runners, and the test ran under vitest's default 5 s timeout.

## Fix

The test gets an explicit `{ timeout: 60_000 }`, like the other cold-esbuild tests (simplification round 6 gave the
registry test 120 s for the same reason).

## Tests

- With `{ timeout: 10 }` the test fails with "Test timed out in 10ms", so the option takes effect; with 60 s the file
  passes 15/15.
