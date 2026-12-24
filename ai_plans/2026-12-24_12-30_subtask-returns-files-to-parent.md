# Read-only subtask returns files to its parent - 2026-12-24

**Status:** implemented on `fix/subtask-returns-files-to-parent`.
**Touched:** `src/core/prompts/sections/{subtask,mode-tool-limits,modes}.ts`, `sections/compact/tail.ts`, `system.ts`,
`tools/native-tools/{new_task,run_parallel_tasks}.ts`

## Symptom

An orchestrator started two `ask` subagents and told them to save research reports under a path. Both finished the
research, then asked the user to switch to Code. The user agreed (three times in one of them), `write_to_file` was
still rejected with "not allowed in ask mode", and one subagent returned a summary instead of the report.

A `new_task` child does the same in another form: `code-reviewer` children started a `code` task whose only job was to
copy the finished report into a file.

## Cause

- The parent could not know: neither the MODES list nor the delegation tools said which modes cannot edit files.
- The SUBTASK section did not say that the mode is fixed. `ask_followup_question` advertises a `mode` per suggestion,
  and the subagent transcript sends only the answer text, so the subagent keeps its mode.
- TOOLS IN THIS MODE told a `new_task` child to delegate file work with `new_task`, and a subagent only to "say that
  this mode cannot do it".

## Change

- SUBTASK: the mode stays as the parent chose it; do not ask for a switch.
- TOOLS IN THIS MODE, for a subtask whose mode has `read` but no `edit`: put the complete text and the path in the
  result, the parent saves it. The orchestrator (no `read`) still delegates edits. Commands are handled as before.
- MODES: a mode without `edit` or `command` is listed as `(ask; cannot edit files or run commands)`.
- `new_task` and `run_parallel_tasks`: pick a mode that can edit when the subtask must save a file.

## Rejected

Letting a read-only subagent write a report. It works in its own worktree that nobody merges, so the file would still
have to be collected, and `ask` would stop being read-only.
