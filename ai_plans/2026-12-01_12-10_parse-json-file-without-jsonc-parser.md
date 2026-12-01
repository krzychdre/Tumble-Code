# parseJsonFile without jsonc-parser: bundled builds crashed on load

**Status:** fixed on `fix/json-error-without-jsonc`.
**Related plans:** `2026-12-01_10-40_review-profile-key-fixes.md` (item 2.7, which introduced the helper in #1418).
**Touched:** `packages/core/src/fs/parseJsonFile.ts`, its spec, `packages/core/package.json`, `pnpm-lock.yaml`,
`src/core/config/__tests__/ProviderSettingsManager.spec.ts`.

## Symptom

The full test run on `main` after #1416-#1420 failed in `packages/agent-interchange`
(`handoffs.spec.ts`, two cases): the worker the test bundles with esbuild exited with
`Cannot find module './impl/format'`, from `jsonc-parser/lib/umd/main.js`.

## What was happening

#1418 added `parseJsonFile` to `@tumble-code/core/fs` and made it use `jsonc-parser` for the error position.
`packages/core/src/index.ts` re-exports `./fs`, so every bundle that imports `@tumble-code/core` loads
`jsonc-parser`. Its `main` is a UMD build that calls `require("./impl/format")` through a `require` passed in as a
parameter; esbuild does not see those calls, so the bundle leaves them out and throws at module load. Neither
`src/esbuild.mjs` nor `apps/cli/tsup.config.ts` sets `mainFields`, so the VSIX and the CLI built from `main` at
461ba407a..2a3774e6a would crash on start. Reproduced with a one-file esbuild bundle of `parseJsonFile`
(`--platform=node`): it threw at load. The package's ESM build is no way out: its imports have no file extension
and the package has no `"type": "module"`.

## Fix

No dependency. `parseJsonFile` still parses with `JSON.parse`; on failure a small scanner of the JSON grammar
(RFC 8259: objects, arrays, strings with escapes, numbers, `true`/`false`/`null`) finds the offset of the first
character the grammar does not allow, and the message is
`<file> is not valid JSON: unexpected character|unexpected end at line L column C`. No V8 message format is
relied on, and nothing of the text is quoted. `jsonc-parser` is gone from `packages/core/package.json`.

## Tests

`parseJsonFile.spec.ts`: a parsed value with every token kind, and one parametrized case per error kind
(unquoted value, trailing comma, missing comma, bad escape, raw line break, text after the value, cut file), each
asserting the exact line/column and that no `sk-` reaches the message. Mutation: `skipSpace` not skipping `\n`
turned 3 cases red. The esbuild bundle of the helper runs and prints the position. `handoffs.spec.ts` (the test
that caught it, because it bundles a worker) passes again.
