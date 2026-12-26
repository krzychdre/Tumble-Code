# Main CI: three failures on the Windows runners — investigation & fix

**Status:** implemented on `fix/main-ci-green` (PR #1507).
**Touched:** `src/services/code-index/vector-store/__tests__/qdrant-client.spec.ts`,
`apps/cli/src/commands/cli/run.ts`, `apps/cli/src/commands/cli/__tests__/run.test.ts`,
`apps/cli/src/ui/components/autocomplete/__tests__/AutocompleteInput.test.tsx`,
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

## 4. AutocompleteInput history recall test

CI run 51919533572 on `a97d486eb3` failed `platform-unit-test (windows-latest)` on
`apps/cli/src/ui/components/autocomplete/__tests__/AutocompleteInput.test.tsx`, "moves the cursor to the end when
recalling history with Up/Down": `expected '' to contain 'previous command'`, 10179 ms. Run 51862739983 on
`c1846c3a0571` failed the same test the same way (10110 ms); run 51917517572 on `5b8ab234aa4d` passed it. Main's
Windows jobs 160331083875 and 160324239907 passed it with the same file and dependencies. The branch changes nothing
under `apps/cli/src/ui`.

### Cause

The test slept 30 ms after the mount and then sent Up. The input asks for the history in a mount effect
(`useInputHistory.ts:38`) and stores it in a commit that React's scheduler runs afterwards. On the Windows runner that
commit had not landed when the key arrived, so `navigateUp` found no entry to recall (`useInputHistory.ts:52`) and the
prompt stayed empty. Ink trims the trailing whitespace of a frame (`ink/build/output.js:262`), so an empty prompt gives
the frame `""`: the `''` in the message is the empty prompt, not a missing frame. That the runner was descheduled for
longer than the sleep is a hypothesis; nobody can observe the runner.

Reproduced here by running the test body with every task React's scheduler queues on `setImmediate` delayed by 200 ms
and timers on time. The old body fails with the CI message. The same body also loses the `!` typed after the second
sleep: it reaches the key listener of the text input that the recall replaced, and the prompt reads `!`.

### Fix

The test waits for what the component produces instead of sleeping:

- Before Up: `frames` grows after the mount. That frame comes from the commit that stores the history; an empty prompt
  shows nothing else.
- After the recall: `useUIStateStore.getState().hasInputDraft` is `true`. The input reports it in the passive effects of
  the commit that re-mounts the text input, after the new text input has subscribed its key listener.

No component change, no changeset.

### Tests

- `cd apps/cli && npx vitest run src/ui/components/autocomplete/__tests__/AutocompleteInput.test.tsx`: 8 passed, eleven
  consecutive runs at normal load and three runs with twelve busy-loop processes (load average up to 7.2).
- The same file with the delayed scheduler tasks: 8 passed.
- `cd apps/cli && npx vitest run`: 1642 passed, 1 skipped.
- `eslint` and `tsc --noEmit` in `apps/cli`: clean.
