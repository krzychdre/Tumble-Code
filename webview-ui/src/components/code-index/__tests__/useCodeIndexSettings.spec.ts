import { act, renderHook } from "@/utils/test-utils"

import { SECRET_PLACEHOLDER } from "../codeIndexSettings"
import { useCodeIndexSettings } from "../useCodeIndexSettings"

vi.mock("@src/utils/vscode", () => ({
	vscode: { postMessage: vi.fn() },
}))

const t = (key: string) => key

const baseConfig = {
	codebaseIndexEnabled: true,
	codebaseIndexQdrantUrl: "http://localhost:6333",
	codebaseIndexEmbedderProvider: "ollama" as const,
	codebaseIndexEmbedderBaseUrl: "http://localhost:11434",
	codebaseIndexEmbedderModelId: "nomic-embed-text",
	codebaseIndexEmbedderModelDimension: 768,
}

const dispatch = (data: unknown) =>
	act(() => {
		window.dispatchEvent(new MessageEvent("message", { data }))
	})

describe("useCodeIndexSettings", () => {
	afterEach(() => {
		vi.useRealTimers()
	})

	it("snapshots submitted settings so concurrent edits remain unsaved and shows saved briefly", () => {
		vi.useFakeTimers()
		const { result } = renderHook(() => useCodeIndexSettings(baseConfig, t))

		act(() => {
			result.current.updateSetting("codebaseIndexEmbedderModelId", "model-v1")
		})
		expect(result.current.hasUnsavedChanges).toBe(true)

		act(() => {
			result.current.handleSaveSettings()
		})
		expect(result.current.saveStatus).toBe("saving")

		// Edit concurrently while save is in flight
		act(() => {
			result.current.updateSetting("codebaseIndexEmbedderModelId", "model-v2")
		})

		dispatch({ type: "codeIndexSettingsSaved", success: true })

		// Concurrent edit must NOT be overwritten or marked saved
		expect(result.current.currentSettings.codebaseIndexEmbedderModelId).toBe("model-v2")
		expect(result.current.hasUnsavedChanges).toBe(true)
		expect(result.current.saveStatus).toBe("saved")

		act(() => {
			vi.advanceTimersByTime(2500)
		})
		expect(result.current.saveStatus).toBe("idle")
	})

	it("ignores codeIndexSecretStatus without values and keeps user-cleared secrets empty", () => {
		const { result } = renderHook(() => useCodeIndexSettings(baseConfig, t))

		dispatch({ type: "codeIndexSecretStatus" })
		expect(result.current.currentSettings.codeIndexQdrantApiKey).toBe("")

		dispatch({ type: "codeIndexSecretStatus", values: { hasQdrantApiKey: true } })
		expect(result.current.currentSettings.codeIndexQdrantApiKey).toBe(SECRET_PLACEHOLDER)

		act(() => {
			result.current.updateSetting("codeIndexQdrantApiKey", "")
		})
		dispatch({ type: "codeIndexSecretStatus", values: { hasQdrantApiKey: true } })
		expect(result.current.currentSettings.codeIndexQdrantApiKey).toBe("")
	})

	it("applies a synchronous codeIndexSecretStatus right after codeIndexSettingsSaved", () => {
		const { result } = renderHook(() => useCodeIndexSettings(baseConfig, t))

		act(() => {
			result.current.updateSetting("codebaseIndexEmbedderModelId", "model-v2")
		})
		act(() => {
			result.current.handleSaveSettings()
		})

		// Dispatch both messages synchronously in the same act before React commits.
		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", { data: { type: "codeIndexSettingsSaved", success: true } }),
			)
			window.dispatchEvent(
				new MessageEvent("message", {
					data: { type: "codeIndexSecretStatus", values: { hasQdrantApiKey: true } },
				}),
			)
		})

		expect(result.current.saveStatus).toBe("saved")
		expect(result.current.currentSettings.codeIndexQdrantApiKey).toBe(SECRET_PLACEHOLDER)
	})
})
