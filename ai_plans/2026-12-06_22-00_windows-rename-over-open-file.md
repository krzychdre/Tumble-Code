# Atomic writes survive a reader on Windows

**Status:** done, branch `fix/windows-rename-over-open-file` (PR #1443).

## Problem

`platform-unit-test (windows-latest)` failed twice on 2026-12-05 (runs 47582286594 on main and 47582412972 on PR
#1435) in `cliSettingsMirror.spec.ts` "writes now and after a settings change": the file still held 85 three seconds
after the setting changed to 90. The first write, which creates the file, had passed within one second in the same
run, and no "Failed to acquire lock" line was printed, so the second write was lost, not slow.

The second write replaces a file that the test reads every 50 ms. `replaceFileAtomically` renames the temporary file
over the target with `fs.rename`, and Windows refuses that rename while another handle holds the target open. The new
spec "replaces a file that a reader holds open for a moment", pushed alone, failed on Windows CI (run 47702115499) with
`EPERM: operation not permitted, rename '...\.data.txt.new_....tmp' -> '...\data.txt'` and passed on Ubuntu.

The failure is not limited to the test: every atomic write (settings, task history, the CLI settings mirror) is lost
when the CLI, VS Code or an antivirus scan reads the file at that moment, and the mirror does not write again until
the next change.

## Fix

`writeFileAtomic.ts`: `renameOverBusyTarget` tries the rename again on Windows when it fails with `EPERM`, `EACCES` or
`EBUSY`, after 10, 20, 40, 80, 160, 320 and 640 ms (about 1.3 s), then makes a last attempt whose error is thrown.
Other platforms and other errors fail at once, as before.

## Tests

`packages/core/src/fs/__tests__/writeFileAtomic.spec.ts`:

- A reader holds the target open for 300 ms while it is replaced (red on Windows CI without the fix).
- A rename refused twice with `EPERM` succeeds on the third attempt on `win32` and fails after one attempt elsewhere.

Mutations (each red, then restored): no platform check (1), `EPERM` not treated as busy (1), the retry path never
succeeding (10), the rename called without the wrapper (1).
