import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import * as vscode from "vscode"

import {
	expandHomePath,
	normalizeMarkdownImagePath,
	resolveLocalImageForWebview,
	rewriteMarkdownLocalImagesForPreview,
} from "../resolve-local-image"

vi.mock("vscode", () => ({
	Uri: {
		file: vi.fn((fsPath: string) => {
			const normalized = fsPath.replace(/\\/g, "/")
			const withLeadingSlash = normalized.startsWith("/") ? normalized : `/${normalized}`
			return {
				fsPath,
				toString: () => `file://${encodeURI(withLeadingSlash)}`,
			}
		}),
	},
}))

/** Minimal valid PNG header (signature + IHDR for 1x1 image). */
function makePngBytes(width = 1, height = 1): Buffer {
	const buf = Buffer.alloc(24)
	buf.writeUInt32BE(0x89504e47, 0)
	buf.writeUInt32BE(0x0d0a1a0a, 4)
	buf.writeUInt32BE(13, 8) // IHDR length
	buf.write("IHDR", 12, "ascii")
	buf.writeUInt32BE(width, 16)
	buf.writeUInt32BE(height, 20)
	return buf
}

/** Valid JPEG header with an APP1 padding segment pushing SOF0 past 64 bytes. */
function makeJpegWithExifBytes(width = 4, height = 3, app1PayloadLength = 80): Buffer {
	const app1Length = app1PayloadLength + 2
	const buf = Buffer.alloc(2 + 2 + app1Length + 11)
	let offset = 0
	buf.writeUInt16BE(0xffd8, offset) // SOI
	offset += 2
	buf.writeUInt16BE(0xffe1, offset) // APP1
	offset += 2
	buf.writeUInt16BE(app1Length, offset)
	offset += 2 + app1PayloadLength
	buf.writeUInt16BE(0xffc0, offset) // SOF0
	buf.writeUInt16BE(9, offset + 2)
	buf[offset + 4] = 8 // precision
	buf.writeUInt16BE(height, offset + 5)
	buf.writeUInt16BE(width, offset + 7)
	return buf
}

describe("expandHomePath", () => {
	it("expands ~, ~/, and ~\\ using os.homedir()", () => {
		const home = os.homedir()

		expect(expandHomePath("~")).toBe(home)
		expect(expandHomePath("~/docs/pic.png")).toBe(path.join(home, "docs/pic.png"))
		expect(expandHomePath("~\\docs\\pic.png")).toBe(path.join(home, "docs\\pic.png"))
		expect(expandHomePath("~other/pic.png")).toBe("~other/pic.png")
		expect(expandHomePath("assets/pic.png")).toBe("assets/pic.png")
	})
})

describe("normalizeMarkdownImagePath", () => {
	let tempRoot: string
	let cwd: string

	beforeEach(() => {
		tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "resolve-local-img-norm-"))
		cwd = path.join(tempRoot, "workspace")
		fs.mkdirSync(cwd)
	})

	afterEach(() => {
		fs.rmSync(tempRoot, { recursive: true, force: true })
		vi.restoreAllMocks()
	})

	it("resolves relative, ./, and URI-encoded paths against cwd", () => {
		expect(normalizeMarkdownImagePath("assets/chart.png", cwd)).toBe(path.resolve(cwd, "assets/chart.png"))
		expect(normalizeMarkdownImagePath("./assets/chart.png", cwd)).toBe(path.resolve(cwd, "./assets/chart.png"))
		expect(normalizeMarkdownImagePath("my%20images/shot%201.png", cwd)).toBe(
			path.resolve(cwd, "my images/shot 1.png"),
		)
	})

	it("handles POSIX and Windows file:// URIs", () => {
		expect(normalizeMarkdownImagePath("file:///home/user/my%20pic.png", cwd)).toBe("/home/user/my pic.png")
		expect(normalizeMarkdownImagePath("file:///C:/Users/me/my%20pic.png", cwd)).toBe("C:/Users/me/my pic.png")
		expect(normalizeMarkdownImagePath("file:///C:\\Users\\me\\pic.png", cwd)).toBe("C:\\Users\\me\\pic.png")
	})

	it("keeps Windows drive paths as local paths", () => {
		expect(normalizeMarkdownImagePath("C:/Users/me/pic.png", cwd)).toBe("C:/Users/me/pic.png")
		expect(normalizeMarkdownImagePath("D:\\images\\pic.png", cwd)).toBe("D:\\images\\pic.png")
	})

	it("expands ~/ paths", () => {
		expect(normalizeMarkdownImagePath("~/screenshots/app.png", cwd)).toBe(
			path.join(os.homedir(), "screenshots/app.png"),
		)
	})

	it("rejects empty strings, anchors, protocol-relative URLs, data URIs, and non-file schemes", () => {
		expect(normalizeMarkdownImagePath("", cwd)).toBeUndefined()
		expect(normalizeMarkdownImagePath("   ", cwd)).toBeUndefined()
		expect(normalizeMarkdownImagePath("#section", cwd)).toBeUndefined()
		expect(normalizeMarkdownImagePath("//example.com/a.png", cwd)).toBeUndefined()
		expect(normalizeMarkdownImagePath("data:image/png;base64,AAAA", cwd)).toBeUndefined()
		expect(normalizeMarkdownImagePath("https://example.com/a.png", cwd)).toBeUndefined()
		expect(normalizeMarkdownImagePath("http://example.com/a.png", cwd)).toBeUndefined()
		expect(normalizeMarkdownImagePath("vscode-resource://x/a.png", cwd)).toBeUndefined()
		expect(normalizeMarkdownImagePath("relative.png", "")).toBeUndefined()
	})

	it("tolerates query/hash suffixes when the stripped file exists", () => {
		const imgPath = path.join(cwd, "diagram.png")
		fs.writeFileSync(imgPath, makePngBytes())

		expect(normalizeMarkdownImagePath("diagram.png?v=2#top", cwd)).toBe(imgPath)
	})
})

describe("resolveLocalImageForWebview", () => {
	let tempRoot: string
	let workspaceDir: string
	let outsideDir: string

	beforeEach(() => {
		tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "resolve-local-img-wv-"))
		workspaceDir = path.join(tempRoot, "workspace")
		outsideDir = path.join(tempRoot, "outside")
		fs.mkdirSync(workspaceDir)
		fs.mkdirSync(outsideDir)
	})

	afterEach(() => {
		fs.rmSync(tempRoot, { recursive: true, force: true })
	})

	it("returns asWebviewUri with ?t=<mtime> when file is inside localResourceRoots", async () => {
		const imgPath = path.join(workspaceDir, "chart.png")
		fs.writeFileSync(imgPath, makePngBytes(10, 20))
		const stat = fs.statSync(imgPath)

		const webview = {
			options: { localResourceRoots: [vscode.Uri.file(workspaceDir)] },
			asWebviewUri: vi.fn((uri: vscode.Uri) => ({
				toString: () => `https://webview.example/${path.basename(uri.fsPath)}`,
			})) as any,
		}

		const result = await resolveLocalImageForWebview({
			rawSrc: "./chart.png",
			cwd: workspaceDir,
			webview,
		})

		expect(result.error).toBeUndefined()
		expect(result.filePath).toBe(fs.realpathSync.native(imgPath))
		expect(result.uri).toBe(`https://webview.example/chart.png?t=${Math.floor(stat.mtimeMs)}`)
	})

	it("appends &t=<mtime> when asWebviewUri already has a query string", async () => {
		const imgPath = path.join(workspaceDir, "chart.png")
		fs.writeFileSync(imgPath, makePngBytes())
		const stat = fs.statSync(imgPath)

		const webview = {
			options: { localResourceRoots: [vscode.Uri.file(workspaceDir)] },
			asWebviewUri: vi.fn(() => ({
				toString: () => "https://webview.example/chart.png?id=1",
			})) as any,
		}

		const result = await resolveLocalImageForWebview({
			rawSrc: "chart.png",
			cwd: workspaceDir,
			webview,
		})

		expect(result.uri).toBe(`https://webview.example/chart.png?id=1&t=${Math.floor(stat.mtimeMs)}`)
	})

	it("falls back to a data: URI when the file is outside localResourceRoots", async () => {
		const imgBytes = makePngBytes(2, 2)
		const outsideImg = path.join(outsideDir, "outside.png")
		fs.writeFileSync(outsideImg, imgBytes)

		const webview = {
			options: { localResourceRoots: [vscode.Uri.file(workspaceDir)] },
			asWebviewUri: vi.fn() as any,
		}

		const result = await resolveLocalImageForWebview({
			rawSrc: outsideImg,
			cwd: workspaceDir,
			webview,
		})

		expect(webview.asWebviewUri).not.toHaveBeenCalled()
		expect(result.error).toBeUndefined()
		expect(result.filePath).toBe(fs.realpathSync.native(outsideImg))
		expect(result.uri).toBe(`data:image/png;base64,${imgBytes.toString("base64")}`)
	})

	it("falls back to a data: URI when a symlink inside localResourceRoots points outside", async () => {
		const imgBytes = makePngBytes(3, 3)
		const outsideImg = path.join(outsideDir, "linked.png")
		fs.writeFileSync(outsideImg, imgBytes)
		const linkPath = path.join(workspaceDir, "link.png")
		fs.symlinkSync(outsideImg, linkPath)

		const webview = {
			options: { localResourceRoots: [vscode.Uri.file(workspaceDir)] },
			asWebviewUri: vi.fn() as any,
		}

		const result = await resolveLocalImageForWebview({
			rawSrc: "link.png",
			cwd: workspaceDir,
			webview,
		})

		expect(webview.asWebviewUri).not.toHaveBeenCalled()
		expect(result.filePath).toBe(fs.realpathSync.native(outsideImg))
		expect(result.uri).toBe(`data:image/png;base64,${imgBytes.toString("base64")}`)
	})

	it("accepts JPEGs whose SOF0 marker is past the first 64 bytes", async () => {
		const jpegBytes = makeJpegWithExifBytes(4, 3, 80)
		const imgPath = path.join(outsideDir, "photo.jpg")
		fs.writeFileSync(imgPath, jpegBytes)

		const result = await resolveLocalImageForWebview({
			rawSrc: imgPath,
			cwd: workspaceDir,
		})

		expect(result.error).toBeUndefined()
		expect(result.uri).toBe(`data:image/jpeg;base64,${jpegBytes.toString("base64")}`)
	})

	it("rejects missing files, SVG files, empty files, and text files disguised as PNG", async () => {
		const svgPath = path.join(workspaceDir, "icon.svg")
		fs.writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>')

		const fakePngPath = path.join(workspaceDir, "fake.png")
		fs.writeFileSync(fakePngPath, "not actually a png image")

		const emptyPngPath = path.join(workspaceDir, "empty.png")
		fs.writeFileSync(emptyPngPath, Buffer.alloc(0))

		const missingResult = await resolveLocalImageForWebview({
			rawSrc: "missing.png",
			cwd: workspaceDir,
		})
		expect(missingResult.uri).toBeNull()
		expect(missingResult.error).toBeTruthy()

		const svgResult = await resolveLocalImageForWebview({
			rawSrc: "icon.svg",
			cwd: workspaceDir,
		})
		expect(svgResult.uri).toBeNull()
		expect(svgResult.error).toBe("Unsupported or invalid image format")

		const fakeResult = await resolveLocalImageForWebview({
			rawSrc: "fake.png",
			cwd: workspaceDir,
		})
		expect(fakeResult.uri).toBeNull()
		expect(fakeResult.error).toBe("Unsupported or invalid image format")

		const emptyResult = await resolveLocalImageForWebview({
			rawSrc: "empty.png",
			cwd: workspaceDir,
		})
		expect(emptyResult.uri).toBeNull()
		expect(emptyResult.error).toBe("Image file is empty")
	})
})

describe("rewriteMarkdownLocalImagesForPreview", () => {
	let tempRoot: string
	let cwd: string

	beforeEach(() => {
		tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "resolve-local-img-md-"))
		cwd = path.join(tempRoot, "workspace")
		fs.mkdirSync(path.join(cwd, "img dir"), { recursive: true })
	})

	afterEach(() => {
		fs.rmSync(tempRoot, { recursive: true, force: true })
	})

	it("rewrites existing raster images to file:// URIs while ignoring fenced code blocks", () => {
		const simplePng = path.join(cwd, "chart.png")
		const parenPng = path.join(cwd, "img dir", "shot(1).png")
		const fakePng = path.join(cwd, "fake.png")
		fs.writeFileSync(simplePng, makePngBytes())
		fs.writeFileSync(parenPng, makePngBytes())
		fs.writeFileSync(fakePng, "plain text")

		const input = [
			'![chart](./chart.png "Title")',
			"![shot](<img dir/shot(1).png>)",
			"![missing](./missing.png)",
			"![fake](./fake.png)",
			"```markdown",
			"![in code](./chart.png)",
			"```",
			"~~~md",
			"![in tilde](./chart.png)",
			"~~~",
			"![after](./chart.png)",
		].join("\n")

		const output = rewriteMarkdownLocalImagesForPreview(input, cwd)
		const simpleUri = vscode.Uri.file(simplePng).toString()
		const parenUri = vscode.Uri.file(parenPng).toString()

		expect(output).toBe(
			[
				`![chart](${simpleUri} "Title")`,
				`![shot](<${parenUri}>)`,
				"![missing](./missing.png)",
				"![fake](./fake.png)",
				"```markdown",
				"![in code](./chart.png)",
				"```",
				"~~~md",
				"![in tilde](./chart.png)",
				"~~~",
				`![after](${simpleUri})`,
			].join("\n"),
		)
	})
})
