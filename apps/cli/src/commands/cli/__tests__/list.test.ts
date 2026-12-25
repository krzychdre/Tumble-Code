import { loadSettings } from "@/lib/storage/index.js"
import { readWorkspaceTaskSessions } from "@/lib/task-history/index.js"

import { listProfiles, listSessions, parseFormat } from "../list.js"

vi.mock("@/lib/storage/index.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/storage/index.js")>()
	return {
		...actual,
		loadSettings: vi.fn(),
	}
})

vi.mock("@/lib/task-history/index.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/task-history/index.js")>()
	return {
		...actual,
		readWorkspaceTaskSessions: vi.fn(),
	}
})

describe("parseFormat", () => {
	it("defaults to json when undefined", () => {
		expect(parseFormat(undefined)).toBe("json")
	})

	it("returns json for 'json'", () => {
		expect(parseFormat("json")).toBe("json")
	})

	it("returns text for 'text'", () => {
		expect(parseFormat("text")).toBe("text")
	})

	it("is case-insensitive", () => {
		expect(parseFormat("JSON")).toBe("json")
		expect(parseFormat("Text")).toBe("text")
		expect(parseFormat("TEXT")).toBe("text")
	})

	it("throws on invalid format", () => {
		expect(() => parseFormat("xml")).toThrow('Invalid format: xml. Must be "json" or "text".')
	})

	it("throws on empty string", () => {
		expect(() => parseFormat("")).toThrow("Invalid format")
	})
})

describe("listSessions", () => {
	const workspacePath = process.cwd()

	beforeEach(() => {
		vi.clearAllMocks()
	})

	const captureStdout = async (fn: () => Promise<void>): Promise<string> => {
		const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true)

		try {
			await fn()
			return stdoutSpy.mock.calls.map(([chunk]) => String(chunk)).join("")
		} finally {
			stdoutSpy.mockRestore()
		}
	}

	it("uses the CLI runtime storage path and prints JSON output", async () => {
		vi.mocked(readWorkspaceTaskSessions).mockResolvedValue([
			{ id: "s1", task: "Task 1", ts: 1_700_000_000_000, mode: "code" },
		])

		const output = await captureStdout(() => listSessions({ format: "json", workspace: workspacePath }))

		expect(readWorkspaceTaskSessions).toHaveBeenCalledWith(workspacePath)
		expect(JSON.parse(output)).toEqual({
			workspace: workspacePath,
			sessions: [{ id: "s1", task: "Task 1", ts: 1_700_000_000_000, mode: "code" }],
		})
	})

	it("prints tab-delimited text output with local ISO timestamps and formatted titles", async () => {
		const savedTz = process.env.TZ
		process.env.TZ = "Europe/Warsaw"
		onTestFinished(() => {
			if (savedTz === undefined) delete process.env.TZ
			else process.env.TZ = savedTz
		})
		vi.mocked(readWorkspaceTaskSessions).mockResolvedValue([
			{ id: "s1", task: "Task 1", ts: Date.UTC(2024, 0, 1, 0, 0, 0) },
			{ id: "s2", task: "   ", ts: Date.UTC(2024, 0, 1, 1, 0, 0) },
		])

		const output = await captureStdout(() => listSessions({ format: "text", workspace: workspacePath }))
		const lines = output.trim().split("\n")

		expect(lines).toEqual(["s1\t2024-01-01T01:00:00+01:00\tTask 1", "s2\t2024-01-01T02:00:00+01:00\t(untitled)"])
	})
})

describe("listProfiles", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	const captureStdout = async (fn: () => Promise<void>): Promise<string> => {
		const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true)

		try {
			await fn()
			return stdoutSpy.mock.calls.map(([chunk]) => String(chunk)).join("")
		} finally {
			stdoutSpy.mockRestore()
		}
	}

	it("lists profiles and mode bindings in JSON while strictly omitting secrets and headers", async () => {
		vi.mocked(loadSettings).mockResolvedValue({
			profiles: {
				current: "main",
				modes: { ask: "local", architect: "main" },
				list: {
					main: {
						apiProvider: "anthropic",
						apiKey: "sk-ant-SECRET",
						apiModelId: "claude-sonnet-4",
					},
					local: {
						apiProvider: "openai",
						openAiApiKey: "sk-openai-SECRET",
						openAiModelId: "llama-3",
						openAiBaseUrl: "http://localhost:8000/v1",
						openAiHeaders: { Authorization: "Bearer HEADER-SECRET" },
					},
				},
			},
		} as never)

		const output = await captureStdout(() => listProfiles({ format: "json" }))

		expect(output).not.toContain("sk-ant-SECRET")
		expect(output).not.toContain("sk-openai-SECRET")
		expect(output).not.toContain("HEADER-SECRET")
		expect(output).not.toContain("openAiHeaders")
		expect(output).not.toContain("apiKey")

		expect(JSON.parse(output)).toEqual({
			current: "main",
			modes: { ask: "local", architect: "main" },
			profiles: [
				{ name: "main", provider: "anthropic", model: "claude-sonnet-4", active: true, modes: ["architect"] },
				{ name: "local", provider: "openai", model: "llama-3", active: false, modes: ["ask"] },
			],
		})
	})

	it("prints text output with active/mode markers and no secrets", async () => {
		vi.mocked(loadSettings).mockResolvedValue({
			profiles: {
				current: "main",
				modes: { ask: "local" },
				list: {
					main: {
						apiProvider: "openrouter",
						openRouterApiKey: "sk-or-SECRET",
						openRouterModelId: "x/main",
					},
					local: {
						apiProvider: "ollama",
						ollamaModelId: "qwen3",
					},
				},
			},
		} as never)

		const output = await captureStdout(() => listProfiles({ format: "text" }))

		expect(output).not.toContain("sk-or-SECRET")
		expect(output.trim().split("\n")).toEqual(["* main\topenrouter x/main", "  local\tollama qwen3\t[ask]"])
	})
})
