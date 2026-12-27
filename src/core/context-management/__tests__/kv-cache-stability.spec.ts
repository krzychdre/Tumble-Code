import { describe, expect, it } from "vitest"

import type { ApiMessage } from "../../task-persistence/apiMessages"
import { nextMicrocompactStrippedTokens } from "../../task/TaskContextManager"
import { microcompactToolResults, applyMicrocompactCleared } from "../microcompact"
import { planContextManagementAction } from "../planContextAction"

describe("KV-cache stability & context planner invariants", () => {
	it("applies compact condense threshold ceiling and disables pruning in the pure planner", () => {
		const standard = planContextManagementAction({
			totalTokens: 28_000,
			lastMessageTokens: 1_000,
			contextWindow: 40_960,
			maxTokens: 4_096,
			autoCondenseContext: true,
			autoCondenseContextPercent: 100,
			profileThresholds: {},
			currentProfileId: "local",
			apiConfiguration: { compactProfile: false },
		})
		const compact = planContextManagementAction({
			totalTokens: 28_000,
			lastMessageTokens: 1_000,
			contextWindow: 40_960,
			maxTokens: 4_096,
			autoCondenseContext: true,
			autoCondenseContextPercent: 100,
			profileThresholds: {},
			currentProfileId: "local",
			apiConfiguration: { compactProfile: true },
		})

		expect(standard.effectiveThreshold).toBe(100)
		expect(standard.action).toBe("none")
		expect(standard.shouldRunPrune).toBe(false)

		expect(compact.effectiveThreshold).toBe(70)
		expect(compact.action).toBe("manage")
		expect(compact.shouldRunMicrocompact).toBe(true)
		expect(compact.shouldRunPrune).toBe(false)
		expect(compact.shouldAttemptCondense).toBe(true)
	})

	it("keeps the serialized prefix byte-identical across turns below pressure", () => {
		const history: ApiMessage[] = [
			{ role: "user", content: "Inspect the module." },
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "t1", name: "read_file", input: { path: "a.ts" } }],
			},
			{
				role: "user",
				content: [{ type: "tool_result", tool_use_id: "t1", content: "export const a = 1\n".repeat(120) }],
			},
		]

		const turn1 = JSON.stringify(applyMicrocompactCleared(history, new Set()))
		const nextTurn: ApiMessage[] = [
			...history,
			{ role: "assistant", content: [{ type: "text", text: "Looks good." }] },
			{ role: "user", content: "Now check b.ts." },
		]
		const turn2Prefix = JSON.stringify(applyMicrocompactCleared(nextTurn, new Set()).slice(0, history.length))

		expect(turn2Prefix).toBe(turn1)
	})

	it("prevents threshold oscillation once microcompaction engages by carrying over stripped tokens", () => {
		const messages: ApiMessage[] = Array.from({ length: 16 }, (_, i) => [
			{
				role: "assistant" as const,
				content: [{ type: "tool_use" as const, id: `t${i}`, name: "read_file", input: { path: `f${i}.ts` } }],
			},
			{
				role: "user" as const,
				content: [
					{
						type: "tool_result" as const,
						tool_use_id: `t${i}`,
						content: `line ${i} `.repeat(400),
					},
				],
			},
		]).flat()

		const firstPass = microcompactToolResults(messages, { targetChars: 3000, needChars: 1500 })
		expect(firstPass.clearedCount).toBeGreaterThan(0)

		const carried = new Set(firstPass.clearedToolUseIds)
		const serialized1 = JSON.stringify(applyMicrocompactCleared(messages, carried))

		// Second request with carried IDs and no new overflow keeps the exact same stripped prefix.
		const secondPass = microcompactToolResults(messages, {
			targetChars: 0,
			needChars: 0,
			alreadyClearedToolUseIds: carried,
		})
		expect(secondPass.clearedToolUseIds).toEqual(firstPass.clearedToolUseIds)
		expect(JSON.stringify(applyMicrocompactCleared(messages, new Set(secondPass.clearedToolUseIds)))).toBe(
			serialized1,
		)

		// Un-deflation keeps the pristine size visible to the planner on the next turn.
		const strippedTokens = nextMicrocompactStrippedTokens(
			{ microcompactTokensCleared: 4_000 },
			firstPass.clearedCount,
		)
		const withoutCarry = planContextManagementAction({
			totalTokens: 25_000,
			lastMessageTokens: 1_000,
			contextWindow: 40_960,
			maxTokens: 4_096,
			autoCondenseContext: true,
			autoCondenseContextPercent: 100,
			profileThresholds: {},
			currentProfileId: "local",
			apiConfiguration: { compactProfile: true },
		})
		const withCarry = planContextManagementAction({
			totalTokens: 25_000 + strippedTokens,
			lastMessageTokens: 1_000,
			contextWindow: 40_960,
			maxTokens: 4_096,
			autoCondenseContext: true,
			autoCondenseContextPercent: 100,
			profileThresholds: {},
			currentProfileId: "local",
			apiConfiguration: { compactProfile: true },
		})
		expect(withoutCarry.shouldRunMicrocompact).toBe(false)
		expect(withCarry.shouldRunMicrocompact).toBe(true)
	})
})
