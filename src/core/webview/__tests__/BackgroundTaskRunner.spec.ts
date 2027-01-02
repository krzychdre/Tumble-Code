import { EventEmitter } from "events"
import * as path from "path"

import { beforeEach, describe, expect, it, vi } from "vitest"

import {
	TumbleCodeEventName,
	type HistoryItem,
	type OrganizationAllowList,
	type ProviderSettings,
} from "@tumble-code/types"

import { Task } from "../../task/Task"
import { OrganizationAllowListViolationError } from "../../../utils/errors"
import { logger } from "../../../utils/logging"
import { BackgroundTaskRunner, type BackgroundTaskHost } from "../BackgroundTaskRunner"
import type { SideQuery } from "../../memory"

/**
 * CORE-R6 (d): the headless background-task runner (parallel subagents) and
 * the memory writers' one-shot query as its own class. These tests pin the
 * memory query's profile choice and fallback, and the start / complete /
 * cancel / dispose ordering of a background task. A user cancel must never wait on or trigger a memory
 * writer (see ai_plans/archive/2026-07/2026-07-11_fix-stop-button-memory-writers-on-cancel.md).
 */

// Pins that a completed subagent's task directory (its history item) is kept.
const rm = vi.hoisted(() => vi.fn(async () => {}))
vi.mock("fs/promises", () => ({ default: { rm }, rm }))

const showInformationMessage = vi.hoisted(() => vi.fn())
vi.mock("vscode", () => ({ window: { showInformationMessage } }))

const buildApiHandler = vi.hoisted(() => vi.fn())
vi.mock("../../../api", () => ({ buildApiHandler }))

const makeSideQuery = vi.hoisted(() => vi.fn())
vi.mock("../../memory/memoryTaskIntegration", () => ({ makeSideQuery }))

const executeAutoDream = vi.hoisted(() => vi.fn(async () => {}))
vi.mock("../../memory", () => ({ executeAutoDream }))

vi.mock("../../../i18n", () => ({
	t: vi.fn((key: string, opts?: { count?: number }) => `${key} ${opts?.count}`),
}))

type FakeTask = EventEmitter & {
	taskId: string
	instanceId: string
	cwd: string
	options: Record<string, any>
	clineMessages: Array<{ type: string; say?: string; text?: string; partial?: boolean }>
	abortReason?: string
	apiFailureMessage?: string
	stopMessage?: string
	start: ReturnType<typeof vi.fn>
	setTaskApiConfigName: ReturnType<typeof vi.fn>
	abortTask: ReturnType<typeof vi.fn>
	fileContextTracker: { getAndClearCheckpointPossibleFile: ReturnType<typeof vi.fn> }
}

/** Every call into the fakes lands here, so tests can assert on the order. */
let events: string[] = []
let taskCounter = 0

vi.mock("../../task/Task", () => ({ Task: vi.fn() }))

function installTaskFake() {
	vi.mocked(Task).mockImplementation(function (options: Record<string, any>) {
		const emitter = new EventEmitter()
		const taskId = `bg-${++taskCounter}`
		const task = Object.assign(emitter, {
			taskId,
			instanceId: "1",
			cwd: options.workspacePath ?? "/work",
			options,
			clineMessages: [] as FakeTask["clineMessages"],
			abortReason: undefined as string | undefined,
			start: vi.fn(() => events.push(`start:${taskId}`)),
			setTaskApiConfigName: vi.fn(),
			api: { getModel: () => MODEL },
			abortTask: vi.fn(async (isAbandoned?: boolean) => {
				events.push(`abortTask:${taskId}:${isAbandoned === true}`)
			}),
			fileContextTracker: {
				getAndClearCheckpointPossibleFile: vi.fn(() => {
					events.push(`collectWrittenPaths:${taskId}`)
					return ["notes/a.md", "/abs/b.md"]
				}),
			},
		})
		return task
	} as never)
}

// A max-output slider model: the subagent profile's modelMaxTokens sets its output reservation.
const MODEL = {
	id: "glm",
	info: { contextWindow: 200_000, maxTokens: 32_000, supportsMaxTokens: true, supportsPromptCache: true },
}

const SUBAGENT_INFO = {
	parentTaskId: "parent",
	rootTaskId: "root",
	workspace: "/project",
	runId: "run1",
	index: 2,
	description: "part two",
}

const ALLOW_ALL: OrganizationAllowList = { allowAll: true, providers: {} }
const ACTIVE: ProviderSettings = { apiProvider: "anthropic", apiModelId: "claude", consecutiveMistakeLimit: 3 }

function makeHost(overrides: Partial<BackgroundTaskHost> = {}) {
	const register = vi.fn((summary: { taskId: string }) => events.push(`register:${summary.taskId}`))
	const update = vi.fn()
	const postMessageToWebview = vi.fn(async () => {})
	const loggerWarnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
	loggerWarnSpy.mockClear()
	const provider = { name: "provider" }
	const onCreated = vi.fn()
	const host: BackgroundTaskHost = {
		provider: provider as never,
		subagentRegistry: { register, update },
		taskCreationCallback: onCreated,
		getState: vi.fn(async () => ({
			apiConfiguration: ACTIVE,
			currentApiConfigName: "active",
			organizationAllowList: ALLOW_ALL,
			mode: "code",
		})),
		getApiConfigurationForMode: vi.fn(async () => undefined),
		getMemoryWriterApiConfigId: vi.fn(() => undefined),
		getProfile: vi.fn(),
		getAutoDreamConfig: vi.fn(() => ({ enabled: true, minHours: 24, minSessions: 5 })),
		getTaskHistory: vi.fn(async () => []),
		postMessageToWebview,
		...overrides,
	}
	return { host, register, update, postMessageToWebview, loggerWarnSpy, provider, onCreated }
}

function lastTask(): FakeTask {
	const results = vi.mocked(Task).mock.results
	return results[results.length - 1].value as FakeTask
}

beforeEach(() => {
	vi.mocked(Task).mockReset()
	installTaskFake()
	events = []
	rm.mockClear()
	showInformationMessage.mockClear()
})

describe("BackgroundTaskRunner.createBackgroundTask", () => {
	it("builds a headless task and registers it before starting it", async () => {
		const { host, provider, onCreated, register } = makeHost()
		const runner = new BackgroundTaskRunner(host)

		const task = (await runner.createBackgroundTask("extract", {
			taskMode: "code",
			workspacePath: "/mem",
		})) as unknown as FakeTask

		expect(task.options).toMatchObject({
			provider,
			apiConfiguration: ACTIVE,
			consecutiveMistakeLimit: 3,
			enableCheckpoints: false,
			task: "extract",
			taskMode: "code",
			workspacePath: "/mem",
			isBackground: true,
			startTask: false,
			onCreated,
		})
		expect(runner.getBackgroundTask(task.taskId)).toBe(task)
		// A background task without subagentInfo stays invisible in the panel
		// and out of the task history.
		expect(register).not.toHaveBeenCalled()
		expect(task.options.historyLineage).toBeUndefined()
		expect(task.options.taskNumber).toBeUndefined()
		expect(task.setTaskApiConfigName).not.toHaveBeenCalled()
		expect(task.start).toHaveBeenCalledTimes(1)
	})

	it("registers a subagent in the panel before start(), with the mode-pinned profile and its model", async () => {
		const pinned: ProviderSettings = { apiProvider: "anthropic", apiModelId: "pinned", modelMaxTokens: 12_000 }
		const { host, register } = makeHost({
			getApiConfigurationForMode: vi.fn(async () => ({ apiConfiguration: pinned, name: "pinned-profile" })),
		})
		const runner = new BackgroundTaskRunner(host)

		const task = (await runner.createBackgroundTask("work", {
			taskMode: "ask",
			subagentInfo: SUBAGENT_INFO,
		})) as unknown as FakeTask

		expect(events).toEqual([`register:${task.taskId}`, `start:${task.taskId}`])
		expect(register).toHaveBeenCalledWith(
			expect.objectContaining({
				taskId: task.taskId,
				parentTaskId: "parent",
				runId: "run1",
				index: 2,
				mode: "ask",
				description: "part two",
				status: "running",
				apiConfigName: "pinned-profile",
				contextWindow: 200_000,
				maxOutputTokens: 12_000,
			}),
		)
		expect(task.options.apiConfiguration).toBe(pinned)
	})

	it("keeps the subagent's row activity up to date from its messages", async () => {
		const { host, update } = makeHost()
		const runner = new BackgroundTaskRunner(host)
		const task = (await runner.createBackgroundTask("work", { subagentInfo: SUBAGENT_INFO })) as unknown as FakeTask

		task.emit(TumbleCodeEventName.Message, {
			action: "created",
			message: { ts: 1, type: "ask", ask: "command", text: "npm test\nmore" },
		})
		task.emit(TumbleCodeEventName.Message, { action: "created", message: { ts: 2, type: "say", say: "text" } })

		expect(update).toHaveBeenCalledTimes(1)
		expect(update).toHaveBeenCalledWith(task.taskId, { activity: "$ npm test" })
	})

	// The subagent's history item is a subtask of the fan-out parent, shown in
	// the parent's workspace, numbered 1 and carrying the profile it ran on.
	// The live task gets no parentTask (that would enter new_task delegation
	// and run in the parent's workspace instead of the worktree).
	it("gives a subagent a history lineage, task number 1 and its profile name", async () => {
		const pinned: ProviderSettings = { apiProvider: "anthropic", apiModelId: "pinned" }
		const { host } = makeHost({
			getApiConfigurationForMode: vi.fn(async () => ({ apiConfiguration: pinned, name: "pinned-profile" })),
		})
		const runner = new BackgroundTaskRunner(host)

		const task = (await runner.createBackgroundTask("work", {
			taskMode: "ask",
			workspacePath: "/worktrees/child",
			subagentInfo: SUBAGENT_INFO,
		})) as unknown as FakeTask

		expect(task.options).toMatchObject({
			workspacePath: "/worktrees/child",
			isBackground: true,
			taskNumber: 1,
			historyLineage: { parentTaskId: "parent", rootTaskId: "root", workspace: "/project" },
		})
		expect(task.options.parentTask).toBeUndefined()
		expect(task.setTaskApiConfigName).toHaveBeenCalledWith("pinned-profile")
		expect(task.setTaskApiConfigName.mock.invocationCallOrder[0]).toBeLessThan(
			task.start.mock.invocationCallOrder[0],
		)
	})

	it("keeps the task directory of a completed subagent", async () => {
		const runner = new BackgroundTaskRunner(makeHost().host)
		const task = (await runner.createBackgroundTask("work", { subagentInfo: SUBAGENT_INFO })) as unknown as FakeTask
		const pending = runner.awaitTaskCompletion(task as never)

		task.emit(TumbleCodeEventName.TaskCompleted)

		await expect(pending).resolves.toMatchObject({ completed: true })
		await vi.waitFor(() => expect(task.abortTask).toHaveBeenCalledWith(true))
		await new Promise((resolve) => setTimeout(resolve, 0))
		expect(rm).not.toHaveBeenCalled()
	})

	// Telemetry links a subagent's events to its parent through this, also
	// after the child left the live map.
	it("remembers a subagent's parent after the subagent finished", async () => {
		const runner = new BackgroundTaskRunner(makeHost().host)
		const subagent = (await runner.createBackgroundTask("work", {
			subagentInfo: { ...SUBAGENT_INFO, index: 0, description: "part one" },
		})) as unknown as FakeTask
		const writer = (await runner.createBackgroundTask("memory")) as unknown as FakeTask

		const pending = runner.awaitTaskCompletion(subagent as never)
		subagent.emit(TumbleCodeEventName.TaskCompleted)
		await pending

		expect(runner.getBackgroundTask(subagent.taskId)).toBeUndefined()
		expect(runner.subagentParentOf(subagent.taskId)).toBe("parent")
		expect(runner.subagentParentOf(writer.taskId)).toBeUndefined()
	})

	// The history rows show live subagents as running, and deleting a
	// subagent's history aborts it.
	it("lists only live subagents and aborts the given live background tasks", async () => {
		const runner = new BackgroundTaskRunner(makeHost().host)
		const subagent = (await runner.createBackgroundTask("work", {
			subagentInfo: {
				parentTaskId: "parent",
				rootTaskId: "parent",
				workspace: "/repo",
				runId: "run1",
				index: 0,
				description: "part one",
			},
		})) as unknown as FakeTask
		const writer = (await runner.createBackgroundTask("memory")) as unknown as FakeTask

		expect(runner.liveSubagents()).toEqual([subagent])

		await runner.abortTasks([subagent.taskId, "unknown"])

		expect(subagent.abortTask).toHaveBeenCalledWith()
		expect(writer.abortTask).not.toHaveBeenCalled()
	})

	it("skips the mode binding for an explicit profile and for tasks without subagentInfo", async () => {
		const { host } = makeHost()
		const runner = new BackgroundTaskRunner(host)
		const explicit: ProviderSettings = { apiProvider: "ollama" }

		await runner.createBackgroundTask("a", { taskMode: "code", apiConfiguration: explicit })
		expect(lastTask().options.apiConfiguration).toBe(explicit)
		await runner.createBackgroundTask("b", { taskMode: "code" })
		expect(lastTask().options.apiConfiguration).toBe(ACTIVE)
		expect(host.getApiConfigurationForMode).not.toHaveBeenCalled()
	})

	// The allow list is checked against the profile the task really runs on (DEF-C6).
	const DISALLOWED: ProviderSettings = { apiProvider: "openrouter" }
	it.each<[string, ProviderSettings, ProviderSettings | undefined, Record<string, unknown>]>([
		["the active profile of a subagent", DISALLOWED, undefined, { subagentInfo: SUBAGENT_INFO }],
		[
			"the profile pinned to a subagent's mode",
			ACTIVE,
			DISALLOWED,
			{ taskMode: "code", subagentInfo: SUBAGENT_INFO },
		],
		["an explicit profile (the memory writer path)", ACTIVE, undefined, { apiConfiguration: DISALLOWED }],
	])(
		"refuses %s outside the organization allow list before creating anything",
		async (_name, active, pinned, options) => {
			const { host, register } = makeHost({
				getState: vi.fn(async () => ({
					apiConfiguration: active,
					currentApiConfigName: "active",
					organizationAllowList: { allowAll: false, providers: { anthropic: { allowAll: true } } },
					mode: "code",
				})),
				getApiConfigurationForMode: vi.fn(async () => pinned && { apiConfiguration: pinned, name: "pinned" }),
			})
			const runner = new BackgroundTaskRunner(host)

			await expect(runner.createBackgroundTask("x", options)).rejects.toBeInstanceOf(
				OrganizationAllowListViolationError,
			)
			expect(Task).not.toHaveBeenCalled()
			expect(register).not.toHaveBeenCalled()
		},
	)

	it("takes the consecutive-mistake limit from the profile pinned to the subagent's mode", async () => {
		const pinned: ProviderSettings = { ...ACTIVE, consecutiveMistakeLimit: 11 }
		const { host } = makeHost({
			getApiConfigurationForMode: vi.fn(async () => ({ apiConfiguration: pinned, name: "pinned" })),
		})

		await new BackgroundTaskRunner(host).createBackgroundTask("x", {
			taskMode: "code",
			subagentInfo: SUBAGENT_INFO,
		})

		expect(lastTask().options.consecutiveMistakeLimit).toBe(11)
	})
})

describe("BackgroundTaskRunner.awaitTaskCompletion ordering", () => {
	async function started(runner: BackgroundTaskRunner) {
		return (await runner.createBackgroundTask("work", { workspacePath: "/work" })) as unknown as FakeTask
	}

	it("complete: collects written paths, de-registers and disposes", async () => {
		const runner = new BackgroundTaskRunner(makeHost().host)
		const task = await started(runner)
		task.clineMessages.push(
			{ type: "say", say: "completion_result", text: "first" },
			{ type: "say", say: "user_feedback", text: "stop for today" },
			{ type: "say", say: "completion_result", text: "saved 2" },
		)
		const pending = runner.awaitTaskCompletion(task as never)

		task.emit(TumbleCodeEventName.TaskCompleted)

		await expect(pending).resolves.toEqual({
			completed: true,
			lastMessage: "saved 2",
			writtenPaths: [path.resolve("/work", "notes/a.md"), "/abs/b.md"],
			notes: expect.stringContaining("<user_message>\nstop for today\n</user_message>"),
		})
		expect(runner.getBackgroundTask(task.taskId)).toBeUndefined()
		expect(events).toEqual([
			`start:${task.taskId}`,
			`collectWrittenPaths:${task.taskId}`,
			`abortTask:${task.taskId}:true`,
		])
	})

	it("abort: reports the abort reason, keeps the directory and does not dispose again", async () => {
		const runner = new BackgroundTaskRunner(makeHost().host)
		const task = await started(runner)
		const pending = runner.awaitTaskCompletion(task as never)

		task.abortReason = "streaming_failed"
		task.emit(TumbleCodeEventName.TaskAborted)

		await expect(pending).resolves.toMatchObject({ completed: false, abortReason: "streaming_failed" })
		expect(runner.getBackgroundTask(task.taskId)).toBeUndefined()
		await new Promise((resolve) => setTimeout(resolve, 0))
		expect(task.abortTask).not.toHaveBeenCalled()
		expect(rm).not.toHaveBeenCalled()
	})

	it.each([
		["a 401", 'API error 401 (invalid or missing API key) from provider "anthropic".'],
		["exhausted retries", 'API error 500 from provider "anthropic" after 7 attempts.'],
	])("abort after %s: reports the task's failure message", async (_label, failureMessage) => {
		const runner = new BackgroundTaskRunner(makeHost().host)
		const task = await started(runner)
		const pending = runner.awaitTaskCompletion(task as never)

		task.abortReason = "streaming_failed"
		task.apiFailureMessage = failureMessage
		task.emit(TumbleCodeEventName.TaskAborted)

		await expect(pending).resolves.toMatchObject({
			completed: false,
			abortReason: "streaming_failed",
			failureMessage,
		})
	})

	it("abort as stuck: reports what it kept doing and its last finished text", async () => {
		const runner = new BackgroundTaskRunner(makeHost().host)
		const task = await started(runner)
		const pending = runner.awaitTaskCompletion(task as never)

		task.clineMessages.push(
			{ type: "say", say: "text", text: "Ladder solver done, wiring player.js next." },
			{ type: "say", say: "reasoning", text: "thinking" },
			{ type: "say", say: "text", text: "half a sent", partial: true },
		)
		task.abortReason = "stuck"
		task.stopMessage = "It made 6 mistakes in a row, even after a hint to change course."
		task.emit(TumbleCodeEventName.TaskAborted)

		await expect(pending).resolves.toMatchObject({
			completed: false,
			abortReason: "stuck",
			failureMessage: "It made 6 mistakes in a row, even after a hint to change course.",
			lastMessage: "Ladder solver done, wiring player.js next.",
		})
	})

	it("cancel: the signal aborts the task (not abandoned) and the first terminal event wins", async () => {
		const runner = new BackgroundTaskRunner(makeHost().host)
		const task = await started(runner)
		const controller = new AbortController()
		const pending = runner.awaitTaskCompletion(task as never, { signal: controller.signal })

		controller.abort()
		expect(task.abortTask).toHaveBeenCalledWith()
		task.abortReason = "user_cancelled"
		task.emit(TumbleCodeEventName.TaskAborted)
		task.emit(TumbleCodeEventName.TaskCompleted)

		await expect(pending).resolves.toMatchObject({ completed: false, abortReason: "user_cancelled" })
		expect(task.abortTask).toHaveBeenCalledTimes(1)
		expect(task.listenerCount(TumbleCodeEventName.TaskCompleted)).toBe(0)
		expect(task.listenerCount(TumbleCodeEventName.TaskAborted)).toBe(0)
	})

	it("an already aborted signal aborts the task at once", async () => {
		const runner = new BackgroundTaskRunner(makeHost().host)
		const task = await started(runner)
		const controller = new AbortController()
		controller.abort()

		void runner.awaitTaskCompletion(task as never, { signal: controller.signal })

		expect(task.abortTask).toHaveBeenCalledTimes(1)
	})
})

describe("BackgroundTaskRunner.memoryWriterQuery", () => {
	const WRITER: ProviderSettings = { apiProvider: "ollama", apiModelId: "small" }

	/**
	 * Every handler built for a query answers through `answerFor(config)`;
	 * returns the configs the calls ran on, in order.
	 */
	function queryWith(opts: {
		writerProfile?: ProviderSettings
		answerFor: (config: ProviderSettings) => Promise<string>
		noSingleCompletion?: boolean
	}) {
		const { host, postMessageToWebview, loggerWarnSpy } = makeHost({
			getMemoryWriterApiConfigId: vi.fn(() => (opts.writerProfile ? "writer" : undefined)),
			getProfile: vi.fn(async () => ({ name: "writer", ...opts.writerProfile! })),
		})
		const configs: ProviderSettings[] = []
		const disposed: ProviderSettings[] = []
		buildApiHandler.mockImplementation((config: ProviderSettings) => ({
			config,
			dispose: () => disposed.push(config),
		}))
		makeSideQuery.mockImplementation((handler: { config: ProviderSettings }) =>
			opts.noSingleCompletion
				? undefined
				: async () => {
						configs.push(handler.config)
						return opts.answerFor(handler.config)
					},
		)
		const runner = new BackgroundTaskRunner(host)
		return {
			query: runner.memoryWriterQuery(ACTIVE, "task-1"),
			runner,
			configs,
			disposed,
			postMessageToWebview,
			loggerWarnSpy,
		}
	}

	it("asks one completion on the writer profile and never creates a Task", async () => {
		const { query, configs, disposed } = queryWith({ writerProfile: WRITER, answerFor: async () => "NONE" })
		await expect(query("S", "U", new AbortController().signal)).resolves.toBe("NONE")
		expect(configs).toEqual([WRITER])
		expect(disposed).toEqual([WRITER])
		expect(Task).not.toHaveBeenCalled()
	})

	it("without a writer profile, asks on the finishing task's profile", async () => {
		const { query, configs } = queryWith({ answerFor: async () => "NONE" })
		await query("S", "U", new AbortController().signal)
		expect(configs).toEqual([ACTIVE])
	})

	it("a failing writer profile is retried once on the foreground profile, and logged", async () => {
		const { query, configs, loggerWarnSpy } = queryWith({
			writerProfile: WRITER,
			answerFor: async (config) => {
				if (config.apiModelId === WRITER.apiModelId) throw new Error("connection refused")
				return "KEEP"
			},
		})
		await expect(query("S", "U", new AbortController().signal)).resolves.toBe("KEEP")
		expect(configs).toEqual([WRITER, ACTIVE])
		expect(loggerWarnSpy).toHaveBeenCalledWith(
			"[memoryWriterQuery] memory writer profile failed, retrying on foreground: connection refused",
		)
	})

	it("a cancelled call is never retried", async () => {
		const controller = new AbortController()
		const { query, configs } = queryWith({
			writerProfile: WRITER,
			answerFor: async () => {
				controller.abort()
				throw new Error("aborted")
			},
		})
		await expect(query("S", "U", controller.signal)).rejects.toThrow("aborted")
		expect(configs).toEqual([WRITER])
	})

	it("a provider without single completions fails the call instead of hanging", async () => {
		const { query } = queryWith({ answerFor: async () => "", noSingleCompletion: true })
		await expect(query("S", "U", new AbortController().signal)).rejects.toThrow("no single-completion support")
	})

	it("opens and closes the write-activity window around the call, even when it throws", async () => {
		const { query, runner, postMessageToWebview } = queryWith({
			answerFor: async () => {
				throw new Error("boom")
			},
		})
		await expect(query("S", "U", new AbortController().signal)).rejects.toThrow("boom")
		expect(postMessageToWebview.mock.calls).toEqual([
			[{ type: "memoryActivity", memoryActivity: { recall: 0, write: 1 } }],
			[{ type: "memoryActivity", memoryActivity: { recall: 0, write: 0 } }],
		])
		expect(runner.memoryActivity).toEqual({ recall: 0, write: 0 })
	})

	it("a stale writer profile falls back to the foreground profile and logs why", async () => {
		const { host, loggerWarnSpy } = makeHost({
			getMemoryWriterApiConfigId: vi.fn(() => "stale"),
			getProfile: vi.fn(async () => {
				throw new Error("not found")
			}),
		})
		const configs: ProviderSettings[] = []
		buildApiHandler.mockImplementation((config: ProviderSettings) => ({ config }))
		makeSideQuery.mockImplementation((handler: { config: ProviderSettings }) => async () => {
			configs.push(handler.config)
			return "NONE"
		})
		await new BackgroundTaskRunner(host).memoryWriterQuery(ACTIVE)("S", "U", new AbortController().signal)
		expect(configs).toEqual([ACTIVE])
		expect(loggerWarnSpy).toHaveBeenCalledWith(
			"[memoryWriterQuery] failed to load writer profile stale, falling back to foreground: not found",
		)
	})
})

describe("BackgroundTaskRunner memory activity and outcome toasts", () => {
	it("counts overlapping windows and never goes below zero", () => {
		const { host, postMessageToWebview } = makeHost()
		const runner = new BackgroundTaskRunner(host)

		runner.setMemoryActivity("recall", true)
		runner.setMemoryActivity("recall", true)
		runner.setMemoryActivity("write", false)
		runner.setMemoryActivity("recall", false)

		expect(runner.memoryActivity).toEqual({ recall: 1, write: 0 })
		expect(postMessageToWebview).toHaveBeenLastCalledWith({
			type: "memoryActivity",
			memoryActivity: { recall: 1, write: 0 },
		})
	})

	it("shows background outcomes as an information toast", () => {
		const runner = new BackgroundTaskRunner(makeHost().host)
		runner.notifyBackgroundOutcome("saved 2 memories")
		expect(showInformationMessage).toHaveBeenCalledWith("saved 2 memories")
	})
})

describe("BackgroundTaskRunner.startAutoDream", () => {
	const item = (id: string, ts: number, isSubagent?: boolean) =>
		({ id, ts, task: id, number: 1, tokensIn: 0, tokensOut: 0, totalCost: 0, isSubagent }) as HistoryItem

	it("hands the dream its settings, the task history and this task's id", async () => {
		const history = [item("a", 1234), item("child", 5678, true)]
		const { host } = makeHost({
			getTaskHistory: vi.fn(async () => history),
		})

		await new BackgroundTaskRunner(host).startAutoDream({
			cwd: "/project",
			isMainAgent: true,
			foreground: () => ACTIVE,
			taskId: "task-1",
		})

		const [context] = executeAutoDream.mock.calls[0] as unknown as [Record<string, unknown>]
		expect(context).toMatchObject({
			cwd: "/project",
			isMainAgent: true,
			config: { enabled: true, minHours: 24, minSessions: 5 },
			currentTaskId: "task-1",
		})
		expect(context.taskHistory).toBe(history)
	})

	it("asks on the profile current at question time and reports an improvement", async () => {
		const { host } = makeHost()
		let foreground: ProviderSettings = { apiProvider: "anthropic" }
		buildApiHandler.mockImplementation((config: ProviderSettings) => ({ config }))
		makeSideQuery.mockImplementation(
			(handler: { config: ProviderSettings }) => async () => handler.config.apiProvider,
		)

		await new BackgroundTaskRunner(host).startAutoDream({
			cwd: "/project",
			isMainAgent: true,
			foreground: () => foreground,
		})
		const [context] = executeAutoDream.mock.calls.at(-1) as unknown as [
			{ query: SideQuery; onImproved: (count: number) => void },
		]
		foreground = { apiProvider: "openai" }

		expect(await context.query("S", "U", new AbortController().signal)).toBe("openai")
		context.onImproved(3)
		expect(showInformationMessage).toHaveBeenCalledWith("common:info.memory_consolidated 3")
	})
})

describe("BackgroundTaskRunner.dispose", () => {
	it("aborts all live background tasks and clears subagent parent lookups", async () => {
		const { host } = makeHost()
		const runner = new BackgroundTaskRunner(host)
		const task = await runner.createBackgroundTask("work", {
			subagentInfo: {
				parentTaskId: "parent",
				rootTaskId: "parent",
				workspace: "/work",
				runId: "r1",
				index: 0,
				description: "child",
			},
		})
		expect(runner.liveSubagents()).toHaveLength(1)
		expect(runner.subagentParentOf(task.taskId)).toBe("parent")

		await runner.dispose()

		expect(task.abortTask).toHaveBeenCalledTimes(1)
		expect(runner.liveSubagents()).toHaveLength(0)
		expect(runner.subagentParentOf(task.taskId)).toBeUndefined()
	})
})
