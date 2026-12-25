// cd src && ./node_modules/.bin/vitest run core/message-manager/__tests__/index.spec.ts

import { describe, it, expect, vi } from "vitest"

import { MessageManager } from "../index"
import type { ApiMessage } from "../../task-persistence/apiMessages"
import type { ClineMessage } from "@tumble-code/types"

describe("MessageManager.truncateApiHistoryWithCleanup", () => {
	it("skips summary and truncation marker messages when finding firstUserMsgIndexToRemove", async () => {
		const clineMessages: ClineMessage[] = [
			{ ts: 100, type: "say", say: "text", text: "first" },
			{ ts: 250, type: "say", say: "user_feedback", text: "rewind here" },
		]

		const apiConversationHistory: ApiMessage[] = [
			{ role: "user", content: "first", ts: 100 },
			{ role: "assistant", content: "reply", ts: 200 },
			{ role: "user", content: "summary", ts: 260, isSummary: true, condenseId: "c1" },
			{ role: "user", content: "marker", ts: 270, isTruncationMarker: true, truncationId: "t1" },
			{ role: "user", content: "real user message", ts: 300 },
			{ role: "assistant", content: "after", ts: 400 },
		]

		const overwriteApiConversationHistory = vi.fn().mockResolvedValue(undefined)
		const task = {
			taskId: "t1",
			globalStoragePath: "",
			clineMessages,
			apiConversationHistory,
			overwriteClineMessages: vi.fn().mockResolvedValue(undefined),
			overwriteApiConversationHistory,
		}

		const manager = new MessageManager(task as any)
		await manager.rewindToTimestamp(250, { includeTargetMessage: false, skipCleanup: true })

		expect(overwriteApiConversationHistory).toHaveBeenCalledTimes(1)
		const kept = overwriteApiConversationHistory.mock.calls[0][0] as ApiMessage[]
		// Summary (ts=260) and truncation marker (ts=270) must be kept because cutoff
		// snaps to the first non-summary, non-marker user message (ts=300).
		expect(kept.map((m) => m.ts)).toEqual([100, 200, 260, 270])
	})
})
