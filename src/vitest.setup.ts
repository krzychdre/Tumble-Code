import nock from "nock"

import "./utils/path" // Import to enable String.prototype.toPosix().

// Disable network requests by default for all tests.
nock.disableNetConnect()

export function allowNetConnect(host?: string | RegExp) {
	if (host) {
		nock.enableNetConnect(host)
	} else {
		nock.enableNetConnect()
	}
}

// Global mocks that many tests expect.
global.structuredClone = global.structuredClone || ((obj: any) => JSON.parse(JSON.stringify(obj)))

// Provider profiles live in ~/.roo/settings.json: every test file gets its own empty one, made with the real
// fs, os and path because a spec may mock them.
const settingsFile = vi.hoisted(() => ({ path: "" }))

vi.mock("./core/config/profilesFile", async (importOriginal) => {
	const fs = await vi.importActual<typeof import("fs")>("fs")
	const os = await vi.importActual<typeof import("os")>("os")
	const path = await vi.importActual<typeof import("path")>("path")
	settingsFile.path = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tumble-settings-")), "settings.json")
	return {
		...(await importOriginal<typeof import("./core/config/profilesFile")>()),
		SETTINGS_PATH: settingsFile.path,
	}
})

beforeEach(async () => {
	if (settingsFile.path) {
		const fs = await vi.importActual<typeof import("fs")>("fs")
		fs.rmSync(settingsFile.path, { force: true })
	}
})

afterAll(async () => {
	if (settingsFile.path) {
		const fs = await vi.importActual<typeof import("fs")>("fs")
		const path = await vi.importActual<typeof import("path")>("path")
		fs.rmSync(path.dirname(settingsFile.path), { recursive: true, force: true })
	}
})
