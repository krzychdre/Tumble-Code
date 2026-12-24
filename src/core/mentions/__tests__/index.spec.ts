// npx vitest core/mentions/__tests__/index.spec.ts

import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"

import { parseMentions } from "../index"

// Mock vscode
vi.mock("vscode", () => ({
	window: {
		showErrorMessage: vi.fn(),
	},
}))

// Mock i18n
vi.mock("../../../i18n", () => ({
	t: vi.fn((key: string) => key),
}))

describe("parseMentions - URL mention handling", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("should replace URL mentions with quoted URL reference", async () => {
		const result = await parseMentions("Check @https://example.com", "/test")

		// URL mentions are now replaced with a quoted reference (no fetching)
		expect(result.text).toContain("'https://example.com'")
	})
})

describe("parseMentions - file mentions", () => {
	it("caps the text like read_file and names the call that reads on, with the unescaped path", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "mentions-spec-"))
		await fs.mkdir(path.join(cwd, "my docs"))
		await fs.writeFile(path.join(cwd, "my docs", "a.md"), `${"a".repeat(999)}\n`.repeat(150))

		const [file, folder] = await Promise.all(
			["@/my\\ docs/a.md", "@/my\\ docs/"].map((mention) => parseMentions(`Check ${mention}`, cwd)),
		)

		for (const { contentBlocks } of [file, folder]) {
			expect(contentBlocks[0].content).toContain(
				'Status: Showing lines 1-100 of 151.\nTo read more: call read_file with {"path":"my docs/a.md","offset":101,"char_offset":1,"limit":2000}',
			)
		}
		await fs.rm(cwd, { recursive: true })
	})
})
