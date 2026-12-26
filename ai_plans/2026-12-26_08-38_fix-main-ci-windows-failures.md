# Main CI: three failures on the Windows runners — investigation & fix

**Status:** implemented on `fix/main-ci-green` (PR #1507).
**Touched:** `src/services/code-index/vector-store/__tests__/qdrant-client.spec.ts`,
`apps/cli/src/commands/cli/run.ts`, `apps/cli/src/commands/cli/__tests__/run.test.ts`,
`.changeset/cli-print-prompt-waits-no-stdin.md`, `packages/agent-interchange/src/__tests__/antigravity.spec.ts`

## Symptom

CI run 51862739983 on `fix/main-ci-green` showed three failing checks:

1. `platform-unit-test (windows-latest)`: `qdrant-client.spec.ts`, "deletes points of several files with one
   should-filter after checking the collection" — the expected `filePath` values differed.
2. `platform-unit-test (windows-latest)`: 41 of 55 tests in `apps/cli/src/commands/cli/__tests__/run.test.ts` timed out
   after 120 s.
3. One of the last five Windows runs: `antigravity.spec.ts`, "strips Antigravity wrapper tags in linear time on
   adversarial unmatched opens" — `expected 302 to be less than 100`.

## What was happening

### 1. Qdrant delete test

`QdrantVectorStore.deletePointsByMultipleFilePaths` (`qdrant-client.ts:621`) sends the relative path through
`path.normalize`, which yields `src\a.ts` on Windows. The test compared it with the POSIX literals `"src/a.ts"` and
`"lib/b.ts"`. The production code is right; the expectation was platform-dependent.

### 2. CLI `run` tests

Commit e51d98b423 made `readPromptAndSession` async and added a stdin read (`run.ts:223`) that runs for every `--print`
run whose stdin is not a TTY. `readPipedStdin` resolves on `end`, `close`, `error`, or on the idle timeout, and the idle
timeout was passed only when `fs.fstatSync(0).isSocket()` was true. On a handle that is not a socket and never emits
`end` or `close`, nothing ends the read and `run()` never settles. The 14 tests that passed are those that stop before
this read (they exit on a start problem). That fd 0 in the vitest worker on the Windows runner is such a handle is a
hypothesis: nobody can inspect the runner.

### 3. Antigravity timing test

The test asserted that `readAntigravitySession` on a 430 KB adversarial input finishes in under 100 ms. The reader takes
about 3 ms for that input on a developer machine, and 302 ms on the Windows runner during one run. The bound measured
the machine, not the algorithm.

## Fix

### 1. Qdrant delete test

The two expectations are built with `path.join("src", "a.ts")` and `path.join("lib", "b.ts")`, the way the test builds
its input paths. No production change.

### 2. CLI `run`

`readPromptAndSession` passes the idle timeout (50 ms) only when a prompt argument is present and fd 0 is neither a
FIFO nor a regular file (`isStdinPipeOrFile`, `run.ts`). What a `--print` run does with stdin, per kind of fd 0:

| fd 0                                                           | Prompt argument | No prompt argument |
| -------------------------------------------------------------- | --------------- | ------------------ |
| Terminal                                                       | Not read        | Not read           |
| FIFO (a pipe)                                                  | Read to EOF     | Read to EOF        |
| Regular file                                                   | Read to EOF     | Read to EOF        |
| Socket                                                         | Idle timeout    | Read to EOF        |
| Other kind (a Windows handle of a process runner, for example) | Idle timeout    | Read to EOF        |

A pipe or a redirection is fed until EOF, so `slow-command | tumble --print "prompt"` gets all of stdin. Only the last
row differs from the behaviour before commit 531b13ab18. `.changeset/cli-print-prompt-waits-no-stdin.md` describes it.

### 3. Antigravity timing test

The test asserted that `readAntigravitySession` on a 430 KB adversarial input finishes in under 100 ms. The reader takes
about 3 ms for that input on a developer machine, and 302 ms on the Windows runner during one run. The bound measured
the machine, not the algorithm.

## Fix

### 1. Qdrant delete test

The two expectations are built with `path.join("src", "a.ts")` and `path.join("lib", "b.ts")`, the way the test builds
its input paths. No production change.

### 2. CLI `run`

The idle timeout (50 ms) is passed whenever a prompt argument is present (`run.ts`). `isStdinSocket` is removed; nothing
else used it. A prompt on the command line is now enough to start, whatever kind of handle fd 0 is.

Behaviour change for users: a run with `--print` and a prompt argument no longer waits for stdin when the first bytes
arrive later than 50 ms. Before, a real pipe was read to EOF. Input that is already there when the run starts is still
combined with the prompt. `.changeset/cli-print-prompt-waits-no-stdin.md` describes the fix.

### 3. Antigravity timing test

The absolute bound is replaced by a comparison the test computes itself. It reads the adversarial input three times and
keeps the fastest time, then times the two regexes the reader used before `stripOneTag`
(`/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g` and the `USER_SETTINGS_CHANGE` one) on the same input, and
asserts that the fastest read takes less than half of that time. The regexes scan to the end of the input once per
unmatched open tag, so their time is the quadratic reference. The input is 2500 repetitions per tag (107 KB) instead of
10000, which keeps the reference near 100 ms.

## Tests

- `cd src && npx vitest run services/code-index/vector-store/__tests__/qdrant-client.spec.ts`: 58 passed.
- `cd apps/cli && npx vitest run src/commands/cli/__tests__/run.test.ts`: 57 passed. The block "with a stdin that
  nothing ever ends" replaces `process.stdin` with a `PassThrough` that nothing ever ends and stubs `fs.fstatSync` for
  fd 0.
    - "starts on the prompt argument without waiting for a stdin of an unknown kind": with a handle of neither FIFO nor
      file kind, `run()` settles.
    - "keeps waiting for EOF on a FIFO even with a prompt argument": with a FIFO, `run()` is still pending after 300 ms;
      the test then ends the stream.
    - Mutation checks, each reverted: with the timeout passed for every handle when a prompt is present, the FIFO test
      fails (`expected true to be false`); with no timeout ever passed, the unknown-kind test times out.
- `cd packages/agent-interchange && npx vitest run src/__tests__/antigravity.spec.ts`: 6 passed.
    - Red with the quadratic regexes put back in `cleanUserInput`, confirmed: `expected 101 to be less than 53.8`.
    - With the fix the fastest read is about 1.3 ms against a reference of about 100 ms.
- `eslint` and `tsc --noEmit` in `apps/cli` and `packages/agent-interchange`: clean.

## Caveats

- A run with `--print` and no prompt argument still waits for EOF on a stdin that never closes. Not solved here.
- The Windows runner was not observed directly. Whether the CLI change ends the 41 timeouts, which requires fd 0 in
  the Windows vitest worker to be neither a FIFO nor a regular file, and whether the reference comparison survives the
  runner's jitter, is confirmed only by the next CI run.
