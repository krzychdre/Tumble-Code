// cd src && ./node_modules/.bin/vitest run core/assistant-message/__tests__/presentAssistantMessage-partial-state.spec.ts

// CORE-R7 step 3: presentAssistantMessage runs once per streamed tool-argument
// chunk. The settings it reads for a partial block (custom modes for the tool
// description) cannot change what a partial block does, so they are read once
// per block while it streams; the complete block always reads them fresh, since
// validation and execution depend on them.

import { describe, it, expect, vi, beforeEach } from "vitest"

import { presentAssistantMessage } from "../presentAssistantMessage"
import { makePresentTask } from "./presentTask"
import { validateToolUse } from "../../tools/validateToolUse"

const handle = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))

vi.mock("../../tools/ExecuteCommandTool", () => ({ executeCommandTool: { handle } }))
vi.mock("../../task/Task")
vi.mock("../../tools/validateToolUse", () => ({
	validateToolUse: vi.fn(),
	isValidToolName: vi.fn(() => true),
}))
vi.mock("@tumble-code/telemetry", () => ({
	TelemetryService: {
		instance: {
			capture: vi.fn(),
			captureException: vi.fn(),
			captureEvent: vi.fn(),
		},
	},
}))

function makeTask() {
	let version = 0
	const getState = vi.fn(async () => {
		version++
		return { mode: "code", customModes: [{ slug: `modes-v${version}` }] }
	})

	const task = makePresentTask({
		apiConfiguration: { apiProvider: "openai" },
		providerRef: { deref: () => ({ getState }) },
		pushToolResultToUserContent: vi.fn().mockReturnValue(true),
		ensureToolResultSpill: vi.fn().mockResolvedValue(undefined),
	}) as any

	/** Streams one chunk of the block with `id` (partial) or finishes it. */
	const present = async (id: string, command: string, partial: boolean) => {
		const index = task.assistantMessageContent.findIndex((block: any) => block.id === id)
		const block = {
			type: "tool_use",
			id,
			name: "execute_command",
			params: { command },
			nativeArgs: partial ? undefined : { command },
			partial,
		}
		if (index === -1) {
			task.assistantMessageContent.push(block)
		} else {
			task.assistantMessageContent[index] = block
		}
		await presentAssistantMessage(task)
	}

	return { task, getState, present }
}

describe("presentAssistantMessage settings reads while a tool call streams (CORE-R7 step 3)", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("reads the settings once for the streaming chunks of a block and again for the complete block", async () => {
		const { getState, present, task } = makeTask()

		for (const command of ["l", "ls", "ls -", "ls -l", "ls -la"]) {
			await present("call_1", command, true)
		}
		expect(handle).toHaveBeenCalledTimes(5)
		expect(getState).toHaveBeenCalledTimes(1)

		await present("call_1", "ls -la", false)

		expect(getState).toHaveBeenCalledTimes(2)
		// Validation of the complete block sees the fresh settings, not the streaming copy.
		expect(vi.mocked(validateToolUse)).toHaveBeenCalledTimes(1)
		expect(vi.mocked(validateToolUse).mock.calls[0][2]).toEqual([{ slug: "modes-v2" }])
		// The spill policy is prepared for the complete block only.
		expect(task.ensureToolResultSpill).toHaveBeenCalledTimes(1)
	})

	it("does not carry one block's streaming settings over to the next block", async () => {
		const { getState, present } = makeTask()

		await present("call_1", "ls", true)
		await present("call_1", "ls", false)
		await present("call_2", "pw", true)
		await present("call_2", "pwd", true)

		// call_1 partial, call_1 complete, call_2 partial (read once for both chunks).
		expect(getState).toHaveBeenCalledTimes(3)
	})
})

describe("presentAssistantMessage spill budget", () => {
	it.each([
		["follows the model's context window when the setting is unset", undefined, 200_000],
		["takes an explicit setting over the window", 8192, 8192],
	])("%s, read again after a model switch", async (_label, configured, expectedFirst) => {
		const getState = vi.fn(async () => ({ mode: "code", customModes: [], maxInlineToolResultBytes: configured }))
		const modelWith = (contextWindow: number) => ({ getModel: () => ({ id: "m", info: { contextWindow } }) })
		const task = makePresentTask({
			apiConfiguration: { apiProvider: "openai" },
			api: modelWith(1_000_000),
			providerRef: { deref: () => ({ getState }) },
			ensureToolResultSpill: vi.fn().mockResolvedValue(undefined),
		})
		const run = async (id: string) => {
			task.assistantMessageContent.push({
				type: "tool_use",
				id,
				name: "execute_command",
				params: { command: "ls" },
				nativeArgs: { command: "ls" },
				partial: false,
			})
			await presentAssistantMessage(task)
		}

		await run("call_1")
		task.api = modelWith(128_000)
		await run("call_2")

		expect(task.ensureToolResultSpill.mock.calls).toEqual([[expectedFirst], [configured ?? 25_600]])
	})
})
