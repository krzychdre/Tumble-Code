// cd src && ./node_modules/.bin/vitest run core/tools/__tests__/applyPatchTool.audit.spec.ts

import fs from "fs/promises"
import { describe, it, expect, vi, beforeEach } from "vitest"

import { ApplyPatchTool } from "../ApplyPatchTool"
import { fileExistsAtPath } from "../../../utils/fs"
import { applyComputedEdit } from "../helpers/applyComputedEdit"

vi.mock("fs/promises", () => ({
	default: {
		readFile: vi.fn(),
		unlink: vi.fn(),
		mkdir: vi.fn(),
		writeFile: vi.fn(),
	},
}))
vi.mock("../../../utils/fs", () => ({
	fileExistsAtPath: vi.fn(),
}))
vi.mock("../helpers/applyComputedEdit", () => ({
	applyComputedEdit: vi.fn(),
}))

describe("ApplyPatchTool audit fixes", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.mocked(fileExistsAtPath).mockResolvedValue(true)
		vi.mocked(fs.readFile).mockResolvedValue("line1\n")
		vi.mocked(applyComputedEdit).mockImplementation(async (_t, relPath, _c, cb) => {
			cb.pushToolResult(`Updated ${relPath}`)
			return "saved"
		})
	})

	function makeTask(validateAccess: (p: string) => boolean) {
		return {
			cwd: "/workspace",
			consecutiveMistakeCount: 1,
			didEditFile: false,
			didToolFailInCurrentTurn: false,
			rooIgnoreController: { validateAccess },
			rooProtectedController: { isWriteProtected: vi.fn(() => false) },
			diffViewProvider: { reset: vi.fn().mockResolvedValue(undefined) },
			say: vi.fn().mockResolvedValue(undefined),
			recordToolError: vi.fn(),
			recordToolUsage: vi.fn(),
			processQueuedMessages: vi.fn(),
		} as any
	}

	it("validates rooIgnore for all hunk paths including movePath BEFORE reading any file", async () => {
		const task = makeTask((p) => p !== "secret/dest.ts")
		const pushToolResult = vi.fn()
		const patch = [
			"*** Begin Patch",
			"*** Update File: allowed.ts",
			"*** Move to: secret/dest.ts",
			"@@",
			"-line1",
			"+line2",
			"*** End Patch",
		].join("\n")

		await new ApplyPatchTool().execute({ patch }, task, {
			askApproval: vi.fn(),
			handleError: vi.fn(),
			pushToolResult,
		})

		expect(fs.readFile).not.toHaveBeenCalled()
		expect(task.say).toHaveBeenCalledWith("rooignore_error", "secret/dest.ts")
		expect(pushToolResult).toHaveBeenCalledTimes(1)
	})

	it("combines multi-file outcomes into a single pushToolResult call", async () => {
		const task = makeTask(() => true)
		const pushToolResult = vi.fn()
		const patch = [
			"*** Begin Patch",
			"*** Add File: a.ts",
			"+export const a = 1",
			"*** Add File: b.ts",
			"+export const b = 2",
			"*** End Patch",
		].join("\n")
		vi.mocked(fileExistsAtPath).mockResolvedValue(false)

		await new ApplyPatchTool().execute({ patch }, task, {
			askApproval: vi.fn(),
			handleError: vi.fn(),
			pushToolResult,
		})

		expect(pushToolResult).toHaveBeenCalledTimes(1)
		expect(pushToolResult.mock.calls[0][0]).toContain("Updated a.ts")
		expect(pushToolResult.mock.calls[0][0]).toContain("Updated b.ts")
		expect(task.recordToolUsage).not.toHaveBeenCalled()
	})

	it("aborts remaining files immediately when user rejects an earlier hunk", async () => {
		const task = makeTask(() => true)
		const pushToolResult = vi.fn()
		vi.mocked(fileExistsAtPath).mockResolvedValue(false)
		vi.mocked(applyComputedEdit).mockImplementationOnce(async (_t, _relPath, _c, cb) => {
			cb.pushToolResult("Rejected a.ts")
			return "rejected"
		})
		const patch = [
			"*** Begin Patch",
			"*** Add File: a.ts",
			"+export const a = 1",
			"*** Add File: b.ts",
			"+export const b = 2",
			"*** End Patch",
		].join("\n")

		await new ApplyPatchTool().execute({ patch }, task, {
			askApproval: vi.fn(),
			handleError: vi.fn(),
			pushToolResult,
		})

		expect(applyComputedEdit).toHaveBeenCalledTimes(1)
		expect(pushToolResult).toHaveBeenCalledTimes(1)
		expect(pushToolResult).toHaveBeenCalledWith("Rejected a.ts")
		expect(task.consecutiveMistakeCount).toBe(1)
	})

	it("does not unlink the file on a self-move", async () => {
		const pathUtils = await import("../../../utils/pathUtils")
		const outsideSpy = vi.spyOn(pathUtils, "isPathOutsideWorkspace").mockReturnValue(false)
		const task = makeTask(() => true)
		vi.mocked(applyComputedEdit).mockImplementationOnce(async (_t, _relPath, _c, _cb, options) => {
			await options.save?.({ writesDirectly: false, diagnosticsEnabled: false, writeDelayMs: 0 })
			return "saved"
		})
		const patch = [
			"*** Begin Patch",
			"*** Update File: a.ts",
			"*** Move to: ./a.ts",
			"@@",
			"-line1",
			"+line2",
			"*** End Patch",
		].join("\n")

		try {
			await new ApplyPatchTool().execute({ patch }, task, {
				askApproval: vi.fn(),
				handleError: vi.fn(),
				pushToolResult: vi.fn(),
			})

			expect(fs.writeFile).toHaveBeenCalled()
			expect(fs.unlink).not.toHaveBeenCalled()
		} finally {
			outsideSpy.mockRestore()
		}
	})
})
