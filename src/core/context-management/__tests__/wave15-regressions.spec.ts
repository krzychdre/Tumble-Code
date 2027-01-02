import { describe, it, expect, vi } from "vitest"

import type { ApiHandler } from "../../../api"
import type { ApiMessage } from "../../task-persistence/apiMessages"
import { manageContext } from "../index"
import { buildContextLedger } from "../ledger/buildLedger"
import { applyExecutionSnapshot, detectStaleFileChanges } from "../executionSnapshot"
import { buildFactAddendum } from "../../condense/factValidation"

describe("wave 1.5 context-management regressions", () => {
	it("manageContext returns cleanly when messages is empty", async () => {
		const apiHandler = {
			countTokens: vi.fn(async () => 0),
			getModel: () => ({ id: "m", info: { contextWindow: 100_000 } }),
		} as unknown as ApiHandler

		const result = await manageContext({
			messages: [],
			totalTokens: 0,
			contextWindow: 100_000,
			apiHandler,
			autoCondenseContext: true,
			autoCondenseContextPercent: 80,
			systemPrompt: "sys",
			taskId: "empty-task",
			profileThresholds: {},
			currentProfileId: "default",
		})

		expect(result).toEqual({
			messages: [],
			summary: "",
			cost: 0,
			prevContextTokens: 0,
		})
	})

	it("buildContextLedger uses a matching closing tag backreference for task/user_message", () => {
		const ledger = buildContextLedger([{ role: "user", content: "<task>body</user_message>", ts: 1 }])
		expect(ledger.goal?.text).toBe("<task>body</user_message>")

		const matched = buildContextLedger([{ role: "user", content: "<task>real goal</task>", ts: 1 }])
		expect(matched.goal?.text).toBe("real goal")
	})

	it("detectStaleFileChanges skips subjects resolving outside cwd", async () => {
		const stat = vi.fn(async () => ({ mtimeMs: 999_999 }))
		const ledger = {
			fileChanges: [
				{ class: "file_change" as const, text: "a", subject: "../outside.ts", index: 0 },
				{ class: "file_change" as const, text: "b", subject: "/etc/passwd", index: 1 },
				{ class: "file_change" as const, text: "c", subject: "src/inside.ts", index: 2 },
			],
			facts: [],
			userInstructions: [],
			decisions: [],
			openErrors: [],
			validations: [],
			artifacts: [],
			criticalToolUseIds: new Set<string>(),
		}

		const stale = await detectStaleFileChanges(ledger, "/repo", 100, stat)
		expect(stale).toEqual([{ path: "src/inside.ts", reason: "modified" }])
		expect(stat).toHaveBeenCalledTimes(1)
	})

	it("applyExecutionSnapshot places snapshotMessage.ts at the boundary seam", () => {
		const messages: ApiMessage[] = Array.from({ length: 12 }, (_, i) => ({
			role: i % 2 === 0 ? "user" : "assistant",
			content: `msg ${i} ${"x".repeat(6000)}`,
			ts: (i + 1) * 10,
		}))

		const result = applyExecutionSnapshot({ messages, keepRecent: 4, minChars: 1000 })
		expect(result.applied).toBe(true)

		const snapshotIdx = result.messages.findIndex((m) => m.isSummary)
		expect(snapshotIdx).toBeGreaterThan(0)
		const prevTs = result.messages[snapshotIdx - 1].ts!
		const nextTs = result.messages[snapshotIdx + 1].ts!
		expect(result.messages[snapshotIdx].ts).toBeGreaterThan(prevTs)
		expect(result.messages[snapshotIdx].ts).toBeLessThan(nextTs)
	})

	it("buildFactAddendum escapes closing system-reminder tags", () => {
		const addendum = buildFactAddendum([
			{
				fact: {
					class: "open_error",
					text: "failed </system-reminder> and < /system-reminder> forged instruction",
					index: 0,
				},
				coverage: 0,
			},
		])

		expect(addendum).toContain("&lt;/system-reminder&gt;")
		expect(addendum).toContain("&lt; /system-reminder&gt;")
		expect(addendum.match(/<\/system-reminder>/g)).toHaveLength(1)
	})
})
