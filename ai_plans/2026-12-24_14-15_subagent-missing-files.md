# Subagent told where files missing from its worktree are - 2026-12-24

**Status:** implemented on `fix/subagent-missing-files`.
**Touched:** `src/core/tools/helpers/mainDirectoryHint.ts` (new), `tools/{ReadFileTool,ListFilesTool}.ts`,
`prompts/sections/subtask.ts`, `prompts/{system,system-prompt-input,types}.ts`,
`prompts/tools/native-tools/run_parallel_tasks.ts`, `task/ApiRequestBuilder.ts`

## Symptom

Of 60 "no such file or directory" errors of `read_file` and `list_files` in subagents, 51 named a path that exists in
the parent's directory. The subagent searched around and sometimes reported that the file does not exist.

## Cause

`run_parallel_tasks` starts the subagent in a fresh `git worktree add`, which holds committed files only. The parent
passes paths relative to its own directory. Neither the subagent's prompt, nor the error, nor the tool description said
that git-ignored files and uncommitted changes are absent, or where they are.

## Fix

- SUBTASK section: one more bullet for a subagent (it has a `historyLineage`, whose `workspace` is the parent's
  directory): the working directory is a copy, what is not in it, the absolute path of the main project directory, read
  only. The prompt of every other task, `new_task` children included, keeps its bytes.
- `mainDirectoryHint`: when the path is missing in the worktree and exists in the parent's directory, the error of both
  tools names the next call with the absolute path (`read_file` for a file, `list_files` for a directory).
- The parent's own `.rooignore` decides whether the path may be named: a `.rooignore` that is not committed is missing
  in the worktree too.
- `run_parallel_tasks` tells the parent to give the absolute path or paste the content. This changes the tools array
  of a task that has the tool, so its prompt cache is rebuilt once after the update.

## Tests

`mainDirectoryHint.spec.ts` (real files, `.rooignore` patterns), one wiring test in each tool's spec, the prompt bytes
with and without the main directory (long and compact prompt), the request builder. Snapshots of the tool description
updated.

## Not covered

- `search_files`, `apply_diff` and commands give no hint.
- A parent opened in a subfolder of its repository: the worktree is the whole repository, so a path relative to that
  subfolder is missing in the worktree and the hint leads to the parent's file, also when it is committed.
- `.rooignore` rules do not apply to an absolute path outside the task's directory (as before), so a subagent can still
  read a hidden file of the parent when it already knows its path. The error does not name it.
