import fs from "fs"
import path from "path"
import os from "os"

import { getConfigDir } from "@/lib/storage/index.js"

import { loadSettings, getSettingsPath, isSettingsFileReadableByOthers } from "@/lib/storage/settings.js"

vi.mock("@/lib/storage/index.js", () => ({
	getConfigDir: vi.fn(),
}))

const mockGetConfigDir = getConfigDir as unknown as ReturnType<typeof vi.fn>

let tempDir: string

beforeEach(() => {
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-settings-test-"))
	mockGetConfigDir.mockReturnValue(tempDir)
})

afterEach(() => {
	fs.rmSync(tempDir, { recursive: true, force: true })
})

describe("loadSettings", () => {
	it("reads settings.json of the config directory, and nothing when it is missing", async () => {
		await expect(loadSettings()).resolves.toEqual({})

		fs.writeFileSync(path.join(tempDir, "settings.json"), JSON.stringify({ mode: "architect" }))
		await expect(loadSettings()).resolves.toEqual({ mode: "architect" })
	})

	it("reports a broken file without quoting the keys in it", async () => {
		fs.writeFileSync(getSettingsPath(), '{ "apiKey": sk-ant-secret }')

		const error = String(await loadSettings().catch((error: Error) => error))

		expect(error).toContain(`${getSettingsPath()} is not valid JSON`)
		expect(error).not.toContain("sk-")
	})
})

describe.skipIf(process.platform === "win32")("isSettingsFileReadableByOthers", () => {
	it("is false when the file is missing", async () => {
		await expect(isSettingsFileReadableByOthers()).resolves.toBe(false)
	})

	it("is false for an owner-only file and true once group or others can read it", async () => {
		fs.writeFileSync(getSettingsPath(), "{}")

		fs.chmodSync(getSettingsPath(), 0o600)
		await expect(isSettingsFileReadableByOthers()).resolves.toBe(false)

		fs.chmodSync(getSettingsPath(), 0o644)
		await expect(isSettingsFileReadableByOthers()).resolves.toBe(true)
	})
})
