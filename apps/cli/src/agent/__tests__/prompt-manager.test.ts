import { PassThrough } from "stream"

import { PromptManager } from "../prompt-manager.js"

describe("PromptManager (R4-C3)", () => {
	it("calls onAfterPrompt only once and rejects cleanly on EOF in promptForInput", async () => {
		const stdin = new PassThrough()
		const stdout = new PassThrough()
		const onBeforePrompt = vi.fn()
		const onAfterPrompt = vi.fn()

		const manager = new PromptManager({
			stdin: stdin as unknown as NodeJS.ReadStream,
			stdout: stdout as unknown as NodeJS.WriteStream,
			onBeforePrompt,
			onAfterPrompt,
		})

		const pending = manager.promptForInput("Question? ")
		stdin.end()

		await expect(pending).rejects.toThrow("Input stream closed")
		expect(onBeforePrompt).toHaveBeenCalledTimes(1)
		expect(onAfterPrompt).toHaveBeenCalledTimes(1)
	})

	it("calls onAfterPrompt only once when promptForInput resolves normally", async () => {
		const stdin = new PassThrough()
		const stdout = new PassThrough()
		const onAfterPrompt = vi.fn()

		const manager = new PromptManager({
			stdin: stdin as unknown as NodeJS.ReadStream,
			stdout: stdout as unknown as NodeJS.WriteStream,
			onAfterPrompt,
		})

		const pending = manager.promptForInput("Question? ")
		stdin.write("hello\n")

		await expect(pending).resolves.toBe("hello")
		expect(onAfterPrompt).toHaveBeenCalledTimes(1)
	})

	it("handles pasted multi-byte chunks containing newline in promptWithTimeout", async () => {
		const stdin = new PassThrough()
		const stdout = new PassThrough()
		const onAfterPrompt = vi.fn()

		const manager = new PromptManager({
			stdin: stdin as unknown as NodeJS.ReadStream,
			stdout: stdout as unknown as NodeJS.WriteStream,
			onAfterPrompt,
		})

		const pending = manager.promptWithTimeout("Answer? ", 5000, "default")
		stdin.write(Buffer.from("héllo 🎉\n", "utf8"))

		await expect(pending).resolves.toEqual({
			value: "héllo 🎉",
			timedOut: false,
			cancelled: false,
		})
		expect(onAfterPrompt).toHaveBeenCalledTimes(1)
	})

	it("settles as cancelled on EOF in promptWithTimeout", async () => {
		const stdin = new PassThrough()
		const stdout = new PassThrough()
		const onAfterPrompt = vi.fn()

		const manager = new PromptManager({
			stdin: stdin as unknown as NodeJS.ReadStream,
			stdout: stdout as unknown as NodeJS.WriteStream,
			onAfterPrompt,
		})

		const pending = manager.promptWithTimeout("Answer? ", 5000, "fallback")
		stdin.end()

		await expect(pending).resolves.toEqual({
			value: "fallback",
			timedOut: false,
			cancelled: true,
		})
		expect(onAfterPrompt).toHaveBeenCalledTimes(1)
	})
})
