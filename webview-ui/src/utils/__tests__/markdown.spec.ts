import { describe, expect, it } from "vitest"

import {
	ALERT_TYPES,
	countMarkdownHeadings,
	hasComplexMarkdown,
	isLocalImageSrc,
	isSafeRasterDataImageUri,
	markdownUrlTransform,
	normalizeMathDelimiters,
	remarkGithubAlerts,
} from "../markdown"

// Minimal mdast builders so we can exercise the plugin without a full parser.
const text = (value: string) => ({ type: "text", value })
const paragraph = (...children: any[]) => ({ type: "paragraph", children })
const blockquote = (...children: any[]) => ({ type: "blockquote", children })
const root = (...children: any[]) => ({ type: "root", children })

const transform = (tree: any) => {
	remarkGithubAlerts()(tree)
	return tree
}

describe("markdown heading helpers", () => {
	it("returns 0 for empty or undefined", () => {
		expect(countMarkdownHeadings(undefined)).toBe(0)
		expect(countMarkdownHeadings("")).toBe(0)
	})

	it("counts single and multiple headings", () => {
		expect(countMarkdownHeadings("# One")).toBe(1)
		expect(countMarkdownHeadings("# One\nContent")).toBe(1)
		expect(countMarkdownHeadings("# One\n## Two")).toBe(2)
		expect(countMarkdownHeadings("# One\n## Two\n### Three")).toBe(3)
	})

	it("handles all heading levels", () => {
		const md = `# h1\n## h2\n### h3\n#### h4\n##### h5\n###### h6`
		expect(countMarkdownHeadings(md)).toBe(6)
	})

	it("ignores headings inside code fences", () => {
		const md = "# real\n```\n# not a heading\n```\n## real"
		expect(countMarkdownHeadings(md)).toBe(2)
	})

	it("hasComplexMarkdown requires at least two headings", () => {
		expect(hasComplexMarkdown("# One")).toBe(false)
		expect(hasComplexMarkdown("# One\n## Two")).toBe(true)
	})
})

describe("remarkGithubAlerts", () => {
	it.each(ALERT_TYPES)("annotates a [!%s] alert blockquote", (type) => {
		const upper = type.toUpperCase()
		const tree = root(blockquote(paragraph(text(`[!${upper}]\nBody text`))))

		transform(tree)

		const bq = tree.children[0]
		expect(bq.data.hProperties["data-alert-type"]).toBe(type)
		expect(bq.data.hProperties.className).toBe(`markdown-alert markdown-alert-${type}`)

		// Marker is stripped from the rendered content.
		expect(bq.children[0].children[0].value).toBe("Body text")
	})

	it("recognizes markers case-insensitively", () => {
		const tree = root(blockquote(paragraph(text("[!Note]\nhi"))))

		transform(tree)

		expect(tree.children[0].data.hProperties["data-alert-type"]).toBe("note")
		expect(tree.children[0].children[0].children[0].value).toBe("hi")
	})

	it("removes the marker paragraph when it has no following inline content", () => {
		// `> [!NOTE]` on its own line followed by a separate paragraph.
		const tree = root(blockquote(paragraph(text("[!NOTE]\n")), paragraph(text("Body on next line"))))

		transform(tree)

		const bq = tree.children[0]
		expect(bq.data.hProperties["data-alert-type"]).toBe("note")
		// The emptied marker paragraph is dropped; body paragraph remains.
		expect(bq.children).toHaveLength(1)
		expect(bq.children[0].children[0].value).toBe("Body on next line")
	})

	it("leaves a normal blockquote untouched", () => {
		const tree = root(blockquote(paragraph(text("Just a quote, not an alert."))))

		transform(tree)

		const bq = tree.children[0]
		expect(bq.data).toBeUndefined()
		expect(bq.children[0].children[0].value).toBe("Just a quote, not an alert.")
	})

	it("ignores unsupported markers and renders them as normal blockquotes", () => {
		const tree = root(blockquote(paragraph(text("[!INFO]\nNot a real alert type"))))

		transform(tree)

		const bq = tree.children[0]
		expect(bq.data).toBeUndefined()
		expect(bq.children[0].children[0].value).toBe("[!INFO]\nNot a real alert type")
	})

	it("does not treat a marker in the middle of text as an alert", () => {
		const tree = root(blockquote(paragraph(text("Some text [!NOTE] still a quote"))))

		transform(tree)

		expect(tree.children[0].data).toBeUndefined()
	})

	it("annotates nested alert blockquotes", () => {
		const tree = root(blockquote(blockquote(paragraph(text("[!TIP]\nnested")))))

		transform(tree)

		const inner = tree.children[0].children[0]
		expect(inner.data.hProperties["data-alert-type"]).toBe("tip")
	})
})

describe("normalizeMathDelimiters", () => {
	it.each([
		["\\(x^2\\)", "$x^2$"],
		["a \\( 3x^3 \\) b", "a $3x^3$ b"],
		["\\[\\frac{1}{2}\\]", "$$\\frac{1}{2}$$"],
		["\\[\n\\int f\n\\]", "$$\n\\int f\n$$"],
		["  - \\[a = b\\]", "  - $$a = b$$"],
	])("rewrites %j", (input, output) => {
		expect(normalizeMathDelimiters(input)).toBe(output)
	})

	it.each([
		// Escaped brackets and parentheses that are not TeX stay literal.
		"See \\[1\\] and \\(this\\).",
		// A TeX line break with spacing inside existing display math.
		"$$\na \\\\[2pt] b\n$$",
		// Code spans and fenced code blocks, closed or still streaming.
		"Use `\\(x^2\\)` here",
		"```tex\n\\[x^2\\]\n```",
		"~~~\n\\(x^2\\)",
		// "\(...\)" does not cross a blank line.
		"\\(a +\n\nb\\)",
		// "$...$" cannot hold a "$".
		"\\(\\text{$x$} + 1\\)",
	])("leaves %j alone", (input) => {
		expect(normalizeMathDelimiters(input)).toBe(input)
	})

	it("rewrites around code", () => {
		expect(normalizeMathDelimiters("\\(a^2\\) `\\(b^2\\)` \\(c^2\\)\n```\n\\(d^2\\)\n```\n\\(e^2\\)")).toBe(
			"$a^2$ `\\(b^2\\)` $c^2$\n```\n\\(d^2\\)\n```\n$e^2$",
		)
	})
})

describe("image and url helpers", () => {
	it.each([
		["data:image/png;base64,iVBORw0KGgo=", true],
		["data:image/jpeg;base64,/9j/4AAQ=", true],
		["data:image/jpg;base64,/9j/4AAQ=", true],
		["data:image/gif;base64,R0lGODlh", true],
		["data:image/webp;base64,UklGR", true],
		["data:image/bmp;base64,Qk0=", true],
		["data:image/PNG;base64,AAAA\nBBBB", true],
		["data:image/svg+xml;base64,PHN2Zz4=", false],
		["data:text/html,<h1>hi</h1>", false],
		["data:image/png,notbase64", false],
		["javascript:alert(1)", false],
		["https://example.com/a.png", false],
	])("isSafeRasterDataImageUri(%j) === %s", (url, expected) => {
		expect(isSafeRasterDataImageUri(url)).toBe(expected)
	})

	it.each([
		["obrazy/smerfetka-3.png", true],
		["./shot.png", true],
		["../shot.png", true],
		["/tmp/shot.png", true],
		["~/sig-modbus/pv_chart.png", true],
		["file:///tmp/shot.png", true],
		["FILE:///C:/shots/a.png", true],
		["C:/shots/a.png", true],
		["C:\\shots\\a.png", true],
		["C:%5Cshots%5Ca.png", true],
		["\\\\server\\share\\a.png", true],
		["", false],
		["#anchor", false],
		["//cdn.example.com/a.png", false],
		["https://example.com/a.png", false],
		["http://example.com/a.png", false],
		["data:image/png;base64,AAAA", false],
		["javascript:alert(1)", false],
	])("isLocalImageSrc(%j) === %s", (src, expected) => {
		expect(isLocalImageSrc(src)).toBe(expected)
	})

	it("transforms src and href appropriately", () => {
		// src allows raster data URIs, file:, and Windows absolute paths
		expect(markdownUrlTransform("data:image/png;base64,AAAA", "src")).toBe("data:image/png;base64,AAAA")
		expect(markdownUrlTransform("file:///tmp/a.png", "src")).toBe("file:///tmp/a.png")
		expect(markdownUrlTransform("C:/shots/a.png", "src")).toBe("C:/shots/a.png")
		expect(markdownUrlTransform("C:%5Cshots%5Ca.png", "src")).toBe("C:%5Cshots%5Ca.png")
		expect(markdownUrlTransform("obrazy/a.png", "src")).toBe("obrazy/a.png")
		expect(markdownUrlTransform("https://example.com/a.png", "src")).toBe("https://example.com/a.png")

		// src rejects SVG data URIs, text/html data URIs, javascript:, vbscript:
		expect(markdownUrlTransform("data:image/svg+xml;base64,PHN2Zz4=", "src")).toBe("")
		expect(markdownUrlTransform("data:text/html,x", "src")).toBe("")
		expect(markdownUrlTransform("javascript:alert(1)", "src")).toBe("")
		expect(markdownUrlTransform("vbscript:msgbox(1)", "src")).toBe("")

		// href keeps data: URIs blocked while allowing file links
		expect(markdownUrlTransform("data:text/html,x", "href")).toBe("")
		expect(markdownUrlTransform("data:image/png;base64,AAAA", "href")).toBe("")
		expect(markdownUrlTransform("javascript:alert(1)", "href")).toBe("")
		expect(markdownUrlTransform("file:///tmp/a.ts", "href")).toBe("file:///tmp/a.ts")
		expect(markdownUrlTransform("README.md:6", "href")).toBe("README.md:6")
		expect(markdownUrlTransform("C:/Users/a.ts", "href")).toBe("C:/Users/a.ts")
	})
})
