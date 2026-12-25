import { Text } from "ink"
import { render } from "ink-testing-library"

import type { ModeResult } from "../../components/autocomplete/index.js"
import { useCLIStore } from "../../store.js"
import { useUIStateStore } from "../../stores/uiStateStore.js"
import { useGlobalInput } from "../useGlobalInput.js"

/** Yield to React so a written keypress is processed and the frame flushes. */
function flush(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 10))
}

/**
 * Ink holds a lone ESC byte for 20 ms, because it may be the start of an
 * escape sequence, and only then reports it as Escape. Wait for the effect
 * instead of sleeping a fixed time.
 */
function untilEscape(assertion: () => void): Promise<void> {
	return vi.waitFor(assertion, { timeout: 10_000, interval: 5 })
}

/** Ctrl+O as a terminal sends it: 'o' masked with 0x1f. */
const CTRL_O = "\x0f"

describe("useGlobalInput ctrl+o", () => {
	function Harness({ pickerIsOpen = false }: { pickerIsOpen?: boolean }) {
		useGlobalInput({
			pickerIsOpen,
			availableModes: [],
			currentMode: null,
			mode: "code",
			sendToExtension: vi.fn(),
			showInfo: vi.fn(),
			exit: vi.fn(),
			cleanup: vi.fn(async () => undefined),
			closePicker: vi.fn(),
		})
		return <Text>harness</Text>
	}

	beforeEach(() => {
		useCLIStore.getState().reset()
		useUIStateStore.setState(useUIStateStore.getInitialState())
	})

	it("expands on the first press and collapses on the second", async () => {
		const { stdin } = render(<Harness />)

		stdin.write(CTRL_O)
		await flush()
		expect(useUIStateStore.getState().verboseTranscript).toBe(true)

		stdin.write(CTRL_O)
		await flush()
		expect(useUIStateStore.getState().verboseTranscript).toBe(false)
	})

	it("reprints the transcript in BOTH directions", async () => {
		// A terminal cannot un-print a line, so collapsing is also a reprint: the
		// epoch is what remounts `<Static>` and makes ink print the transcript
		// again, this time collapsed.
		const { stdin } = render(<Harness />)

		stdin.write(CTRL_O)
		await flush()
		expect(useUIStateStore.getState().transcriptReprintEpoch).toBe(1)

		stdin.write(CTRL_O)
		await flush()
		expect(useUIStateStore.getState().transcriptReprintEpoch).toBe(2)
	})

	it("wipes the screen and its scrollback before each reprint", async () => {
		const { stdin, frames } = render(<Harness />)

		stdin.write(CTRL_O)
		await flush()

		const written = frames.join("")
		expect(written).toContain("\x1b[2J")
		expect(written).toContain(process.platform === "win32" ? "\x1b[0f" : "\x1b[3J")
	})

	it("wipes before toggling, so the reprint lands on the cleared screen", async () => {
		const order: string[] = []
		const view = render(<Harness />)
		const frames = view.frames
		frames.push = ((...args: string[]) => {
			order.push("write")
			return Array.prototype.push.apply(frames, args)
		}) as typeof frames.push
		const unsubscribe = useUIStateStore.subscribe(() => order.push("toggle"))

		view.stdin.write(CTRL_O)
		await flush()
		unsubscribe()

		expect(order.indexOf("write")).toBeLessThan(order.indexOf("toggle"))
	})
})

describe("useGlobalInput escape", () => {
	const sendToExtension = vi.fn()

	function Harness() {
		useGlobalInput({
			pickerIsOpen: false,
			availableModes: [],
			currentMode: null,
			mode: "code",
			sendToExtension,
			showInfo: vi.fn(),
			exit: vi.fn(),
			cleanup: vi.fn(async () => undefined),
			closePicker: vi.fn(),
		})
		return <Text>harness</Text>
	}

	beforeEach(() => {
		useCLIStore.getState().reset()
		useUIStateStore.setState(useUIStateStore.getInitialState())
		sendToExtension.mockClear()
		useCLIStore.getState().setLoading(true)
	})

	it("closes the MCP panel without cancelling the running task", async () => {
		useUIStateStore.getState().setShowMcpPanel(true)
		const { stdin } = render(<Harness />)

		stdin.write("\x1b")
		await untilEscape(() => expect(useUIStateStore.getState().showMcpPanel).toBe(false))

		expect(sendToExtension).not.toHaveBeenCalled()
	})

	it("leaves Escape to the open model list instead of cancelling the running task", async () => {
		useUIStateStore.getState().setShowModelPicker(true)
		const { stdin } = render(<Harness />)

		stdin.write("\x1b")
		await new Promise((resolve) => setTimeout(resolve, 60))

		expect(sendToExtension).not.toHaveBeenCalled()
		// The list closes itself (PickerSelect's Escape), not this hook.
		expect(useUIStateStore.getState().showModelPicker).toBe(true)
	})

	it("cancels the running task when no panel is open", async () => {
		const { stdin } = render(<Harness />)

		stdin.write("\x1b")
		await untilEscape(() => expect(sendToExtension).toHaveBeenCalledWith({ type: "cancelTask" }))
	})

	it("does not cancel the running task on Escape when the prompt has draft text (2-stage Escape)", async () => {
		useUIStateStore.getState().setHasInputDraft(true)
		const { stdin } = render(<Harness />)

		stdin.write("\x1b")
		await new Promise((resolve) => setTimeout(resolve, 60))

		expect(sendToExtension).not.toHaveBeenCalled()

		// Once draft is cleared, a second Escape cancels the task.
		useUIStateStore.getState().setHasInputDraft(false)
		stdin.write("\x1b")
		await untilEscape(() => expect(sendToExtension).toHaveBeenCalledWith({ type: "cancelTask" }))
	})
})

describe("useGlobalInput shift+tab", () => {
	const modes: ModeResult[] = [
		{ key: "code", slug: "code", name: "Code" },
		{ key: "architect", slug: "architect", name: "Architect" },
	]
	const sendToExtension = vi.fn()
	const showInfo = vi.fn()

	function Harness({ getModelForMode }: { getModelForMode?: (mode: string) => string | undefined }) {
		useGlobalInput({
			pickerIsOpen: false,
			availableModes: modes,
			currentMode: "code",
			mode: "code",
			sendToExtension,
			showInfo,
			getModelForMode,
			exit: vi.fn(),
			cleanup: vi.fn(async () => undefined),
			closePicker: vi.fn(),
		})
		return <Text>harness</Text>
	}

	/** Shift+Tab as a terminal sends it (backtab). */
	const SHIFT_TAB = "\x1b[Z"

	beforeEach(() => {
		useCLIStore.getState().reset()
		useUIStateStore.setState(useUIStateStore.getInitialState())
		sendToExtension.mockClear()
		showInfo.mockClear()
	})

	it("names the model the next mode runs with", async () => {
		const getModelForMode = vi.fn(() => "GLM-5.3-NVFP4")
		const { stdin } = render(<Harness getModelForMode={getModelForMode} />)

		stdin.write(SHIFT_TAB)
		await vi.waitFor(() => expect(showInfo).toHaveBeenCalled())

		expect(sendToExtension).toHaveBeenCalledWith({ type: "mode", text: "architect" })
		expect(getModelForMode).toHaveBeenCalledWith("architect")
		expect(showInfo).toHaveBeenCalledWith("Switched to Architect (GLM-5.3-NVFP4)", 2000)
	})

	it("names the mode only when the model is unknown", async () => {
		const { stdin } = render(<Harness getModelForMode={() => undefined} />)

		stdin.write(SHIFT_TAB)
		await vi.waitFor(() => expect(showInfo).toHaveBeenCalled())

		expect(showInfo).toHaveBeenCalledWith("Switched to Architect", 2000)
	})

	it("does not change the mode under the open model list, which is about the current mode", async () => {
		useUIStateStore.getState().setShowModelPicker(true)
		const { stdin } = render(<Harness />)

		stdin.write(SHIFT_TAB)
		await flush()
		await flush()

		expect(sendToExtension).not.toHaveBeenCalled()
		expect(showInfo).not.toHaveBeenCalled()
	})
})
