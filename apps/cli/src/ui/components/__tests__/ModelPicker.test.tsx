import { render } from "ink-testing-library"

import type { ProfilesState } from "@/lib/utils/model-command.js"

import { figures } from "../../figures.js"
import ModelPicker, { type ModelPickerProps } from "../ModelPicker.js"

const { bullet } = figures

/** Longer than ink's 20 ms wait before it reports a lone ESC byte as Escape. */
function settle(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 60))
}

/** Wait until `assertion` holds; a selection change re-renders in a task React schedules. */
function until(assertion: () => void): Promise<void> {
	return vi.waitFor(assertion, { timeout: 10_000, interval: 5 })
}

const DOWN = "\x1b[B"
const UP = "\x1b[A"
const ENTER = "\r"

const PROFILES: ProfilesState = {
	currentApiConfigName: "qwen",
	listApiConfigMeta: [
		{ id: "1", name: "glm", apiProvider: "openai", modelId: "GLM-5.3-NVFP4" },
		{ id: "2", name: "qwen", apiProvider: "openai", modelId: "Qwen3.8-27B" },
		{ id: "3", name: "claude", apiProvider: "anthropic" },
	],
}

function renderPicker(overrides: Partial<ModelPickerProps> = {}) {
	const calls = { selected: [] as string[], closed: 0 }
	const view = render(
		<ModelPicker
			mode="code"
			profiles={PROFILES}
			runningProfile="qwen"
			onSelect={(name) => calls.selected.push(name)}
			onClose={() => calls.closed++}
			{...overrides}
		/>,
	)
	return { ...view, calls }
}

/** The row of profile `name` in the frame. */
function rowOf(frame: string, name: string): string {
	return frame.split("\n").find((row) => row.includes(` ${name} `)) ?? ""
}

describe("ModelPicker", () => {
	it("names the mode and shows every profile with its provider and model, the running one marked and highlighted", () => {
		const frame = renderPicker().lastFrame() ?? ""

		expect(frame).toContain("Provider profile for code mode")
		expect(rowOf(frame, "glm")).toContain("glm (openai GLM-5.3-NVFP4)")
		expect(rowOf(frame, "claude")).toContain("claude (anthropic)")

		expect(rowOf(frame, "qwen")).toContain(`❯ ${bullet} qwen (openai Qwen3.8-27B)`)
		expect(rowOf(frame, "glm")).not.toContain(bullet)
		expect(frame).toContain("enter switch · esc close")
	})

	it("marks none under an override", () => {
		expect(renderPicker({ runningProfile: undefined }).lastFrame()).not.toContain(bullet)
	})

	it("moves with the arrows and picks the highlighted profile with Enter", async () => {
		const { stdin, lastFrame, calls } = renderPicker()

		stdin.write(DOWN)
		await until(() => expect(rowOf(lastFrame() ?? "", "claude")).toContain("❯"))

		stdin.write(UP)
		stdin.write(UP)
		await until(() => expect(rowOf(lastFrame() ?? "", "glm")).toContain("❯"))

		stdin.write(ENTER)
		await until(() => expect(calls.selected).toEqual(["glm"]))
		expect(calls.closed).toBe(0)
	})

	it("hands the running profile back on Enter right away; the caller decides that means no change", async () => {
		const { stdin, calls } = renderPicker()

		stdin.write(ENTER)
		await until(() => expect(calls.selected).toEqual(["qwen"]))
	})

	it("closes on Esc without picking", async () => {
		const { stdin, calls } = renderPicker()

		stdin.write("\x1b")
		await until(() => expect(calls.closed).toBe(1))
		expect(calls.selected).toEqual([])
	})

	it("ignores every key while inactive (a dialog came up over it)", async () => {
		const { stdin, calls } = renderPicker({ isActive: false })

		stdin.write(DOWN)
		stdin.write(ENTER)
		stdin.write("\x1b")
		await settle()

		expect(calls).toEqual({ selected: [], closed: 0 })
	})
})
