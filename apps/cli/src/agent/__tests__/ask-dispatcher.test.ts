import type { ClineMessage, WebviewMessage } from "@tumble-code/types"

import { AskDispatcher } from "../ask-dispatcher.js"
import type { OutputManager } from "../output-manager.js"
import type { PromptManager } from "../prompt-manager.js"

function createDispatcher({ approve }: { approve: boolean }) {
	const output: string[] = []
	const sent: WebviewMessage[] = []

	const outputManager = {
		output: (line: string) => output.push(line),
	} as unknown as OutputManager

	const promptManager = {
		promptForYesNo: async () => approve,
	} as unknown as PromptManager

	const dispatcher = new AskDispatcher({
		outputManager,
		promptManager,
		sendMessage: (message) => sent.push(message),
		nonInteractive: false,
	})

	return { dispatcher, output, sent }
}

function mcpAsk(text: Record<string, unknown>): ClineMessage {
	return { ts: 1, type: "ask", ask: "use_mcp_server", text: JSON.stringify(text), partial: false }
}

describe("AskDispatcher MCP approval (print mode with --require-approval)", () => {
	it("names the server, the tool and the arguments the core sends", async () => {
		const { dispatcher, output, sent } = createDispatcher({ approve: true })

		await dispatcher.handleAsk(
			mcpAsk({
				type: "use_mcp_tool",
				serverName: "searxNcrawl",
				toolName: "search",
				arguments: JSON.stringify({ query: "tumble" }),
			}),
		)

		expect(output).toContain("  Server: searxNcrawl")
		expect(output).toContain("  Tool: search")
		expect(output).toContain('      "query": "tumble"')
		expect(sent).toEqual([{ type: "askResponse", askResponse: "yesButtonClicked" }])
	})

	it("names the resource URI", async () => {
		const { dispatcher, output, sent } = createDispatcher({ approve: false })

		await dispatcher.handleAsk(mcpAsk({ type: "access_mcp_resource", serverName: "docs", uri: "docs://readme" }))

		expect(output).toContain("  Server: docs")
		expect(output).toContain("  Resource: docs://readme")
		expect(sent).toEqual([{ type: "askResponse", askResponse: "noButtonClicked" }])
	})
})

describe("AskDispatcher follow-up questions (print mode)", () => {
	// DEF-C28: the timeout default was suggestions[0].answer, so a blank first
	// suggestion sent an empty reply although "Yes" was offered.
	it("defaults to the first suggestion with a usable answer when the prompt times out", async () => {
		const sent: WebviewMessage[] = []
		const promptManager = {
			promptWithTimeout: async (_prompt: string, _timeoutMs: number, defaultValue: string) => ({
				value: defaultValue,
				timedOut: true,
				cancelled: false,
			}),
		} as unknown as PromptManager
		const dispatcher = new AskDispatcher({
			outputManager: { output: () => {} } as unknown as OutputManager,
			promptManager,
			sendMessage: (message) => sent.push(message),
			nonInteractive: true,
		})

		await dispatcher.handleAsk({
			ts: 1,
			type: "ask",
			ask: "followup",
			text: JSON.stringify({ question: "Proceed?", suggest: [{ answer: " " }, { answer: "Yes" }] }),
			partial: false,
		})

		expect(sent).toEqual([{ type: "askResponse", askResponse: "messageResponse", text: "Yes" }])
	})
})

describe("AskDispatcher follow-up answers match the shared rule (CLI-5)", () => {
	function followupDispatcher(options: { nonInteractive: boolean; typed?: string }) {
		const output: string[] = []
		const sent: WebviewMessage[] = []
		const promptManager = {
			promptForInput: async () => options.typed ?? "",
			promptWithTimeout: async (_prompt: string, _timeoutMs: number, defaultValue: string) => ({
				value: options.typed ?? defaultValue,
				timedOut: options.typed === undefined,
				cancelled: false,
			}),
		} as unknown as PromptManager
		const dispatcher = new AskDispatcher({
			outputManager: {
				output: (...parts: unknown[]) => output.push(parts.map((part) => String(part)).join(" ")),
			} as unknown as OutputManager,
			promptManager,
			sendMessage: (message) => sent.push(message),
			nonInteractive: options.nonInteractive,
		})

		return { dispatcher, output, sent }
	}

	const followup = (data: unknown): ClineMessage => ({
		ts: 1,
		type: "ask",
		ask: "followup",
		text: JSON.stringify(data),
		partial: false,
	})

	// The webview switches to a suggestion's mode when the user picks it; the
	// CLI printed "(mode: code)" and never switched.
	it("switches to the mode of the suggestion the user picks by number", async () => {
		const { dispatcher, sent } = followupDispatcher({ nonInteractive: false, typed: "2" })

		await dispatcher.handleAsk(
			followup({ question: "Next?", suggest: [{ answer: "Plan more" }, { answer: "Build it", mode: "code" }] }),
		)

		expect(sent).toEqual([
			{ type: "mode", text: "code" },
			{ type: "askResponse", askResponse: "messageResponse", text: "Build it" },
		])
	})

	it("switches mode for the default answer when actions are auto-approved", async () => {
		const { dispatcher, sent } = followupDispatcher({ nonInteractive: true })

		await dispatcher.handleAsk(followup({ question: "Next?", suggest: [{ answer: "Build it", mode: "code" }] }))

		expect(sent).toEqual([
			{ type: "mode", text: "code" },
			{ type: "askResponse", askResponse: "messageResponse", text: "Build it" },
		])
	})

	it("does not switch mode for a typed answer", async () => {
		const { dispatcher, sent } = followupDispatcher({ nonInteractive: false, typed: "something else" })

		await dispatcher.handleAsk(followup({ question: "Next?", suggest: [{ answer: "Build it", mode: "code" }] }))

		expect(sent).toEqual([{ type: "askResponse", askResponse: "messageResponse", text: "something else" }])
	})

	// Model output is unvalidated: a non-string question or mode must not be
	// printed as "[object Object]" or sent as a mode slug.
	it("ignores a question or a mode that is not a string", async () => {
		const data = { question: { text: "Next?" }, suggest: [{ answer: "Build it", mode: 7 }] }
		const { dispatcher, output, sent } = followupDispatcher({ nonInteractive: false, typed: "1" })

		await dispatcher.handleAsk(followup(data))

		expect(output.join("\n")).not.toContain("[object Object]")
		expect(output.join("\n")).not.toContain("(mode: 7)")
		expect(sent).toEqual([{ type: "askResponse", askResponse: "messageResponse", text: "Build it" }])
	})
})

describe("AskDispatcher api_req_failed in non-interactive print mode", () => {
	// Non-interactive print mode always runs with auto-approval on (permission
	// mode "allow"), where the core retries every transient error itself and
	// asks api_req_failed only for errors a retry cannot fix (401, 403, 404).
	// The dispatcher used to print "[retrying api request]" and send nothing,
	// so the task waited on the ask forever.
	it("declines the retry and says why, instead of leaving the ask unanswered", async () => {
		const output: string[] = []
		const sent: WebviewMessage[] = []
		const promptForYesNo = vi.fn()
		const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never)
		const dispatcher = new AskDispatcher({
			outputManager: {
				output: (...parts: string[]) => output.push(parts.join(" ")),
			} as unknown as OutputManager,
			promptManager: { promptForYesNo } as unknown as PromptManager,
			sendMessage: (message) => sent.push(message),
			nonInteractive: true,
		})

		await dispatcher.handleAsk({
			ts: 7,
			type: "ask",
			ask: "api_req_failed",
			text: "OpenAI completion error: 401 Incorrect API key provided",
			partial: false,
		})

		expect(sent).toEqual([{ type: "askResponse", askResponse: "noButtonClicked" }])
		expect(promptForYesNo).not.toHaveBeenCalled()
		expect(output.join("\n")).toContain("401 Incorrect API key provided")
		expect(output.join("\n")).not.toContain("[retrying api request]")
		expect(output.join("\n")).toContain("not retrying")
		// The exit itself belongs to the host (run.ts shuts down cleanly with code 1).
		expect(exit).not.toHaveBeenCalled()
		exit.mockRestore()
	})
})

describe("AskDispatcher handler failures", () => {
	// A swallowed handler error leaves the ask unanswered, and the host gets
	// no new waitingForInput to retry with, so the run hangs; the dispatcher
	// must reject and let the host fail the run.
	it("rejects instead of vanishing, and does not mark the ask as handled", async () => {
		const sent: WebviewMessage[] = []
		const dispatcher = new AskDispatcher({
			outputManager: {
				output: () => {
					throw new Error("output broken")
				},
			} as unknown as OutputManager,
			promptManager: { promptForYesNo: vi.fn() } as unknown as PromptManager,
			sendMessage: (message) => sent.push(message),
			nonInteractive: false,
		})
		const ask: ClineMessage = { ts: 7, type: "ask", ask: "command", text: "ls", partial: false }

		await expect(dispatcher.handleAsk(ask)).rejects.toThrow("output broken")
		// The failed ask is not stuck as handled: it fails again, not silently.
		await expect(dispatcher.handleAsk(ask)).rejects.toThrow("output broken")
		expect(sent).toEqual([])
	})
})

describe("AskDispatcher api_req_failed with --exit-on-error", () => {
	it("leaves the ask to the host: no prompt, no answer, no exit of its own", async () => {
		const sent: WebviewMessage[] = []
		const promptForYesNo = vi.fn()
		const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never)
		const dispatcher = new AskDispatcher({
			outputManager: { output: () => {} } as unknown as OutputManager,
			promptManager: { promptForYesNo } as unknown as PromptManager,
			sendMessage: (message) => sent.push(message),
			nonInteractive: false,
			exitOnError: true,
		})

		await dispatcher.handleAsk({ ts: 7, type: "ask", ask: "api_req_failed", text: "500", partial: false })

		expect(sent).toEqual([])
		expect(promptForYesNo).not.toHaveBeenCalled()
		expect(exit).not.toHaveBeenCalled()
		exit.mockRestore()
	})
})

describe("AskDispatcher non-interactive un-auto-approved asks (R4-C2)", () => {
	it.each<[string, ClineMessage]>([
		[
			"reviewPlan tool ask",
			{
				ts: 10,
				type: "ask",
				ask: "tool",
				text: JSON.stringify({ tool: "reviewPlan", path: "plan.md" }),
				partial: false,
			},
		],
		["command ask", { ts: 11, type: "ask", ask: "command", text: "rm -rf /tmp/x", partial: false }],
		[
			"mcp ask",
			{
				ts: 12,
				type: "ask",
				ask: "use_mcp_server",
				text: JSON.stringify({ type: "use_mcp_tool", serverName: "s", toolName: "t" }),
				partial: false,
			},
		],
	])("declines %s cleanly instead of hanging", async (_label, message) => {
		const sent: WebviewMessage[] = []
		const dispatcher = new AskDispatcher({
			outputManager: { output: () => {} } as unknown as OutputManager,
			promptManager: { promptForYesNo: vi.fn() } as unknown as PromptManager,
			sendMessage: (msg) => sent.push(msg),
			nonInteractive: true,
		})

		await dispatcher.handleAsk(message)

		expect(sent).toEqual([{ type: "askResponse", askResponse: "noButtonClicked" }])
	})

	it("handles non-object JSON in tool approval without throwing", async () => {
		const sent: WebviewMessage[] = []
		const dispatcher = new AskDispatcher({
			outputManager: { output: () => {} } as unknown as OutputManager,
			promptManager: { promptForYesNo: vi.fn() } as unknown as PromptManager,
			sendMessage: (msg) => sent.push(msg),
			nonInteractive: true,
		})

		await dispatcher.handleAsk({ ts: 13, type: "ask", ask: "tool", text: "null", partial: false })

		expect(sent).toEqual([{ type: "askResponse", askResponse: "noButtonClicked" }])
	})

	it("does not treat '1. use X' as numeric suggestion selection", async () => {
		const sent: WebviewMessage[] = []
		const dispatcher = new AskDispatcher({
			outputManager: { output: () => {} } as unknown as OutputManager,
			promptManager: { promptForInput: async () => "1. use X" } as unknown as PromptManager,
			sendMessage: (msg) => sent.push(msg),
			nonInteractive: false,
		})

		await dispatcher.handleAsk({
			ts: 14,
			type: "ask",
			ask: "followup",
			text: JSON.stringify({ question: "Pick?", suggest: [{ answer: "Option A", mode: "code" }] }),
			partial: false,
		})

		expect(sent).toEqual([{ type: "askResponse", askResponse: "messageResponse", text: "1. use X" }])
	})
})
