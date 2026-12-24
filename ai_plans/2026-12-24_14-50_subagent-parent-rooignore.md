# A parallel subagent follows its parent's .rooignore

**Status:** done on branch `fix/rooignore-main-directory`.

**Touched:** `src/core/ignore/RooIgnoreController.ts`, `src/core/task/Task.ts`,
`src/core/tools/helpers/mainDirectoryHint.ts`, their specs, `docs/03-task-agent-loop.md`.

## Symptom

A subagent of `run_parallel_tasks` could read files its parent's `.rooignore` hides: in the parent's directory by
absolute path, and in its own worktree when the `.rooignore` is not committed.

## Cause

- `RooIgnoreController.validateAccess` allows every path outside the task's cwd. The cwd of a subagent is its git
  worktree, so the parent's directory was not covered, although the subagent's prompt sends it there for missing files.
- `git worktree add` checks out committed files only. Without a `.rooignore` in the worktree no rules were loaded.

## Fix

- `Task` passes the main directory (`historyLineage.workspace`) to the controller.
- The controller holds one `RooIgnoreFile` (patterns and watcher) per directory and a list of covered directories: the
  worktree with both files, the main directory with the parent's file. The first directory that holds a path decides, so
  a parent rule that matches the worktree's own location does not hide the whole worktree.
- With a main directory, both directories are covered by the path given and by their real path.
- The prompt section quotes the patterns of both files, once when they are the same.
- `mainDirectoryHint` asks the task's controller instead of building its own.

## Tests

`RooIgnoreController.main-directory.spec.ts` (real files): paths, `..`, new files, commands, directory readers, both
files together, reload and dispose, symlinks, a task without a main directory. The lineage case of
`Task.completion-memory-writers.spec.ts` checks what `Task` passes.

## Not covered

- When the parent works in a subdirectory of the repository, the worktree still starts at the repository root, so its
  relative paths differ from the parent's and the parent's patterns with a path do not match there.
- An ordinary task whose workspace is opened through a symlink: its `.rooignore` still does not match, as before.
- `grep -r` over a symlink that leads to an ignored directory is not noticed, as before.
