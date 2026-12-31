import { markdownFormattingSection } from "../markdown-formatting"

describe("markdownFormattingSection", () => {
	it("documents the inline local image exception to the filename link rule", () => {
		const section = markdownFormattingSection()

		expect(section).toContain("MARKDOWN RULES")
		expect(section).toContain("![short description](relative/path/to/image.png)")
		expect(section).toContain("exception to the filename link rule above")
		expect(section).toContain("PNG, JPEG, GIF or WebP")
		expect(section).toContain("use an absolute path only when the file lies outside the workspace")
	})
})
