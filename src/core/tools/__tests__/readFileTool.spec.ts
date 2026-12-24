// ReadFileTool on real files in a temporary workspace, with the real readers, binary detection,
// image helpers and response formatting. Only the task and its provider are stand-ins, plus the
// PDF/DOCX text extractor (its own spec covers the libraries behind it). The compact profile is
// pinned in readFileTool.compact.spec.ts.

import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"
import * as vscode from "vscode"

import { readFileTool } from "../ReadFileTool"
import { parseReadFileArgs } from "../toolArgParsers"
import { formatResponse } from "../../prompts/responses"
import { extractTextFromFile } from "../../../integrations/misc/extract-text"
import { hugeSecondFrameGif, threeFrameGif } from "../helpers/__tests__/gifFixture"
import { Jimp } from "jimp"

vi.mock("../../../integrations/misc/extract-text", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../integrations/misc/extract-text")>()),
	extractTextFromFile: vi.fn(),
}))

// __mocks__/fitImagePool.ts runs the worker's functions inline.
vi.mock("../../images/fitImagePool")

/** A PNG header stating 10 x 10 pixels, with no pixels: read_file sends it as it is. */
const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a0000000d494844520000000a0000000a", "hex"), Buffer.alloc(48)])
const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n")

let cwd: string

interface TaskOptions {
	compact?: boolean
	supportsImages?: boolean
	maxImageSide?: number
	allowed?: (p: string) => boolean
	state?: Record<string, unknown>
	answer?: { response: string; text?: string; images?: string[] }
	imageCapableModes?: () => Promise<Array<{ slug: string; modelId: string }>>
}

function makeTask(options: TaskOptions = {}) {
	return {
		cwd,
		taskMode: "ask",
		apiConfiguration: { compactProfile: options.compact },
		api: {
			getModel: () => ({
				info: { supportsImages: options.supportsImages ?? false, maxImageSide: options.maxImageSide },
			}),
		},
		consecutiveMistakeCount: 0,
		lastToolErrorName: undefined as string | undefined,
		didToolFailInCurrentTurn: false,
		didRejectTool: false,
		ask: vi.fn().mockResolvedValue(options.answer ?? { response: "yesButtonClicked" }),
		say: vi.fn().mockResolvedValue(undefined),
		sayAndCreateMissingParamError: vi.fn(async (_tool: string, param: string) => `missing ${param}`),
		recordToolError: vi.fn(),
		rooIgnoreController: { validateAccess: options.allowed ?? (() => true) },
		fileContextTracker: { trackFileContext: vi.fn().mockResolvedValue(undefined) },
		providerRef: {
			deref: () => ({
				getState: async () => options.state ?? {},
				findImageCapableModes: options.imageCapableModes ?? (async () => []),
			}),
		},
	}
}

type FakeTask = ReturnType<typeof makeTask>

async function read(params: Record<string, unknown>, task: FakeTask = makeTask()) {
	const pushToolResult = vi.fn()
	await readFileTool.handle(
		task as any,
		{ type: "tool_use", name: "read_file", id: "call-1", params, nativeArgs: params, partial: false } as any,
		{ askApproval: vi.fn(), handleError: vi.fn(), pushToolResult, toolCallId: "call-1" },
	)
	expect(pushToolResult).toHaveBeenCalledTimes(1)
	return { task, result: pushToolResult.mock.calls[0][0] }
}

const approvalCard = (task: FakeTask) => JSON.parse(task.ask.mock.calls[0][1])

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "read-file-spec-"))
	vi.spyOn(vscode.workspace, "workspaceFolders", "get").mockReturnValue([{ uri: { fsPath: cwd } }] as any)
	await fs.writeFile(path.join(cwd, "short.txt"), "alpha\nbeta\ngamma")
	await fs.writeFile(path.join(cwd, "long.txt"), lines(30))
	await fs.writeFile(path.join(cwd, "empty.txt"), "")
	await fs.writeFile(path.join(cwd, "pic.png"), PNG)
})

afterEach(async () => {
	vi.restoreAllMocks()
	await fs.rm(cwd, { recursive: true, force: true })
})

describe("read_file input", () => {
	it("reports a missing path", async () => {
		const { task, result } = await read({ path: "" })

		expect(result).toBe("Error: missing path")
		expect(task.recordToolError).toHaveBeenCalledWith("read_file")
	})

	it("refuses an anchor line below 1 in indentation mode and names the call to make", async () => {
		const { task, result } = await read({
			path: "short.txt",
			mode: "indentation",
			indentation: { anchor_line: 0 },
		})

		expect(result).toContain("anchor_line must be 1 or higher (got 0)")
		expect(result).toContain('call read_file with {"path":"short.txt"}')
		expect(task.ask).not.toHaveBeenCalled()
	})
})

describe("read_file text", () => {
	it.each([
		["the whole file with line numbers", { path: "short.txt" }, "File: short.txt\n1 | alpha\n2 | beta\n3 | gamma"],
		["a slice from an offset", { path: "long.txt", offset: 29 }, "File: long.txt\n29 | line 29\n30 | line 30"],
		["the empty-file note", { path: "empty.txt" }, "File: empty.txt\nNote: File is empty"],
		[
			"the note for an offset past the end",
			{ path: "short.txt", offset: 10 },
			"Note: offset 10 is past the end of the file, which has 3 lines. Use an offset from 1 to 3.",
		],
	])("returns %s", async (_, params, expected) => {
		const { result } = await read(params)

		expect(result).toContain(expected)
	})

	// Models under a strict schema fill every parameter, with 0 for what they do not need.
	it.each([
		["slice mode", { mode: "slice", offset: 0, limit: 0 }],
		["no mode", { offset: -5, limit: -1 }],
	])("reads the whole file with %s and line parameters below 1", async (_, params) => {
		const { task, result } = await read({
			path: "short.txt",
			...params,
			indentation: { anchor_line: 0, max_levels: 0, max_lines: 0, include_siblings: false, include_header: true },
		})

		expect(result).toBe("File: short.txt\n1 | alpha\n2 | beta\n3 | gamma")
		expect(approvalCard(task).reason).toBe("(up to 2000 lines)")
		expect(approvalCard(task).startLine).toBeUndefined()
	})

	it("numbers a truncated read with offset 0 from line 1", async () => {
		const { result } = await read({ path: "long.txt", offset: 0, limit: 3 })

		expect(result).toContain("Showing lines 1-3 of 30.")
		expect(result).toContain('{"path":"long.txt","offset":4,"char_offset":1,"limit":3}')
	})

	it("puts the truncation notice with the next offset first", async () => {
		const { result } = await read({ path: "long.txt", offset: 5, limit: 3 })

		expect(result).toBe(
			'File: long.txt\nIMPORTANT: File content truncated.\nStatus: Showing lines 5-7 of 30.\nTo read more: call read_file with {"path":"long.txt","offset":8,"char_offset":1,"limit":3}\n\n5 | line 5\n6 | line 6\n7 | line 7',
		)
	})

	it.each([
		["the anchor line", { anchor_line: 3 }, undefined],
		["the offset when no anchor is given", {}, 3],
		["the anchor line, with zeros in the rest", { anchor_line: 3, max_levels: 0, max_lines: 0 }, 0, 0],
	])("reads the indentation block around %s", async (_, indentation, offset, limit?: number) => {
		await fs.writeFile(path.join(cwd, "code.py"), "def a():\n    x = 1\n    y = 2\n\ndef b():\n    pass\n")

		const { task, result } = await read({ path: "code.py", mode: "indentation", offset, limit, indentation })

		expect(result).toContain("2 |     x = 1\n3 |     y = 2")
		expect(result).toMatch(/\n\nIncluded ranges: 1-6 \(total: 7 lines\)$/)
		expect(approvalCard(task)).toMatchObject({ reason: "(indentation mode at line 3)", startLine: 3 })
	})

	it("puts the truncation notice first in indentation mode", async () => {
		await fs.writeFile(path.join(cwd, "code.py"), `def a():\n${lines(10).replace(/^/gm, "    ")}\n`)

		const { result } = await read({
			path: "code.py",
			mode: "indentation",
			limit: 3,
			indentation: { anchor_line: 2 },
		})

		expect(result).toBe(
			'File: code.py\nIMPORTANT: File content truncated.\nStatus: Showing lines 1-3 of 12.\nTo read more: call read_file with {"path":"code.py","offset":4,"char_offset":1,"limit":3}\n\n1 | def a():\n2 |     line 1\n3 |     line 2',
		)
	})

	it("names the default limit in an indentation notice without a limit", async () => {
		await fs.writeFile(path.join(cwd, "big.py"), `def a():\n${lines(2100).replace(/^/gm, "    ")}\n`)

		const { result } = await read({ path: "big.py", mode: "indentation", indentation: { anchor_line: 2 } })

		expect(result).toContain(
			'To read more: call read_file with {"path":"big.py","offset":2001,"char_offset":1,"limit":2000}',
		)
	})

	it.each([
		[{ path: "long.txt" }, "(up to 2000 lines)", undefined],
		[{ path: "long.txt", offset: 5, limit: 10 }, "(lines 5-14)", 5],
		[{ path: "long.txt", mode: "indentation" }, "(indentation mode at line 1)", 1],
	])("asks with the range of %j", async (params, reason, startLine) => {
		const { task } = await read(params)

		expect(approvalCard(task)).toEqual({
			tool: "readFile",
			path: "long.txt",
			isOutsideWorkspace: false,
			content: path.join(cwd, "long.txt"),
			reason,
			...(startLine ? { startLine } : {}),
			toolCallId: "call-1",
		})
	})

	it("records the read in the file context", async () => {
		const { task } = await read({ path: "short.txt" })

		expect(task.fileContextTracker.trackFileContext).toHaveBeenCalledWith("short.txt", "read_tool")
	})
})

/**
 * Follow every read_file call the results print, as a model that obeys them does, and put the
 * shown text back together. Text shown twice or never makes the outcome differ from the file.
 */
async function readByInstructions(file: string, compact: boolean) {
	const calls: Array<Record<string, unknown>> = [{ path: file }]
	const shown: string[] = []
	let longestResult = 0
	for (const call of calls) {
		expect(calls.length).toBeLessThan(500)
		const { nativeArgs } = parseReadFileArgs(call, { partial: false })!
		const { result } = await read(nativeArgs as Record<string, unknown>, makeTask({ compact }))
		// Half of a surrogate pair does not survive UTF-8.
		expect(Buffer.from(result).toString()).toBe(result)
		longestResult = Math.max(longestResult, result.length)
		calls.push(...[...result.matchAll(/call read_file with (\{.*?\})/g)].map(([, json]) => JSON.parse(json)))

		const rows = compact
			? result
					.split("\n")
					.slice(1)
					.filter((row: string) => !row.startsWith("[Truncated: "))
					.map((text: string, index: number) => [Number(result.match(/ \(lines (\d+)-/)[1]) + index, text])
			: [...result.matchAll(/^ *(\d+) \| (.*)$/gm)].map(([, line, text]) => [Number(line), text])
		for (const [line, text] of rows) {
			shown[line - 1] = (shown[line - 1] ?? "") + text.replace(/\.\.\. \[Line \d+ is cut here: .*\]$/, "")
		}
	}
	return { text: shown.join("\n"), longestResult }
}

describe("read_file size cap", () => {
	const words = (length: number, seed: number) =>
		Array.from({ length: Math.ceil(length / 7) }, (_, i) => String(seed * 100_000 + i).padStart(7, " "))
			.join("")
			.slice(0, length)

	it.each([
		// The leading "x" puts every even cut in the middle of an emoji.
		["one very long line", "x" + "\u{1F600}".repeat(150_000)],
		["many long lines", Array.from({ length: 120 }, (_, i) => words(1500 + 37 * i, i)).join("\n")],
		["a very long line between short ones", `${lines(50)}\n${words(250_000, 1)}\n${lines(50)}`],
		["an ordinary file", lines(4500)],
	])("gives all of %s to a model that follows the printed calls", async (_, content) => {
		await fs.writeFile(path.join(cwd, "big.txt"), content)

		for (const [compact, cap] of [
			[false, 100_000],
			[true, 16_000],
		] as const) {
			const { text, longestResult } = await readByInstructions("big.txt", compact)

			expect(text === content).toBe(true)
			// Line numbers and notices come on top of the text.
			expect(longestResult).toBeLessThan(cap + 2000)
		}
	})

	describe("on a line that was cut", () => {
		beforeEach(async () => {
			await fs.writeFile(path.join(cwd, "wide.txt"), `first\n${"a".repeat(2000)}${"b".repeat(500)}\nlast`)
		})

		it("says where the line goes on, and the call shows only the rest of it", async () => {
			const call = '{"path":"wide.txt","offset":2,"char_offset":2001,"limit":1}'

			const { result } = await read({ path: "wide.txt" })
			const { task, result: rest } = await read(JSON.parse(call))

			expect(result).toBe(
				`File: wide.txt\n1 | first\n2 | ${"a".repeat(2000)}... [Line 2 is cut here: characters 1-2000 of 2500 are shown. To read the rest of this line, call read_file with ${call}]\n3 | last`,
			)
			expect(rest).toBe(
				`File: wide.txt\nStatus: Showing lines 2-2 of 3, line 2 from character 2001 to 2500 of 2500.\n\n2 | ${"b".repeat(500)}`,
			)
			expect(approvalCard(task).reason).toBe("(from line 2, character 2001)")
		})

		it("goes on with the next lines without a limit, also when the model copies an indentation mode along", async () => {
			const { result } = await read({
				path: "wide.txt",
				offset: 2,
				char_offset: 2499,
				mode: "indentation",
				indentation: { anchor_line: 0 },
			})

			expect(result).toContain("\n\n2 | bb\n3 | last")
		})

		it.each([0, 1])("reads from the start of the line with char_offset %i", async (charOffset) => {
			const { result } = await read({ path: "wide.txt", offset: 3, char_offset: charOffset })

			expect(result).toBe("File: wide.txt\n3 | last")
		})

		it.each([false, true])("names the length for a char_offset past the end (compact: %s)", async (compact) => {
			const { result } = await read({ path: "wide.txt", offset: 3, char_offset: 5 }, makeTask({ compact }))

			expect(result).toContain("\nNote: char_offset 5 is past the end of line 3, which has 4 characters.")
		})
	})

	it("cuts an indentation block and reads on in slice mode", async () => {
		await fs.writeFile(path.join(cwd, "big.py"), `def a():\n${`    ${"x".repeat(995)}\n`.repeat(150)}def b():\n`)

		const { result } = await read({ path: "big.py", mode: "indentation", indentation: { anchor_line: 5 } })

		expect(result).toContain(
			'Status: Showing lines 1-100 of 153.\nTo read more: call read_file with {"path":"big.py","offset":101,"char_offset":1,"limit":',
		)
		expect(result).not.toContain("Included ranges")
	})

	it("shares one cap between the files and ranges of a legacy call", async () => {
		await fs.writeFile(path.join(cwd, "a.txt"), `${"a".repeat(999)}\n`.repeat(70))

		const range = { start: 1, end: 70 }
		const { result } = await read({ files: [{ path: "a.txt", lineRanges: [range, range] }, { path: "a.txt" }] })

		const [first, second, third] = result.match(/Showing lines \S+ of 71/g)
		expect(first).toBe("Showing lines 1-70 of 71")
		expect(second).toMatch(/lines 1-(28|29) /)
		expect(third).toBe("Showing lines 1-1 of 71")
	})

	it("slices the text of a document like a text file", async () => {
		vi.mocked(extractTextFromFile).mockResolvedValue(
			Array.from({ length: 300 }, (_, i) => `${i + 1} | ${"p".repeat(999)}`).join("\n"),
		)
		await fs.writeFile(path.join(cwd, "doc.pdf"), Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(32)]))

		const { result } = await read({ path: "doc.pdf", offset: 101 })

		expect(result).toContain("Status: Showing lines 101-200 of 300.")
		expect(result).toContain('call read_file with {"path":"doc.pdf","offset":201,"char_offset":1,"limit":2000}')
	})
})

describe("read_file approval", () => {
	it.each<[string, { response: string; text?: string }, string]>([
		[
			"a plain no",
			{ response: "noButtonClicked" },
			`${formatResponse.toolDenied()}\nFile: short.txt\nStatus: Denied by user`,
		],
		[
			"a no with feedback",
			{ response: "noButtonClicked", text: "not that one" },
			`${formatResponse.toolDeniedWithFeedback("not that one")}\nFile: short.txt\nStatus: Denied by user`,
		],
		[
			"a yes with feedback",
			{ response: "yesButtonClicked", text: "look at gamma" },
			`${formatResponse.toolApprovedWithFeedback("look at gamma")}\nFile: short.txt\n1 | alpha\n2 | beta\n3 | gamma`,
		],
	])("answers %s", async (_, answer, expected) => {
		const { task, result } = await read({ path: "short.txt" }, makeTask({ answer }))

		expect(result).toBe(expected)
		expect(task.didRejectTool).toBe(answer.response !== "yesButtonClicked")
		if (answer.text) expect(task.say).toHaveBeenCalledWith("user_feedback", answer.text, undefined)
	})

	it("blocks a .rooignore'd file before asking", async () => {
		const { task, result } = await read({ path: "short.txt" }, makeTask({ allowed: () => false }))

		expect(task.say).toHaveBeenCalledWith("rooignore_error", "short.txt")
		expect(result).toBe(`File: short.txt\nError: ${formatResponse.rooIgnoreError("short.txt")}`)
		expect(task.ask).not.toHaveBeenCalled()
		expect(task.didToolFailInCurrentTurn).toBe(true)
	})

	it.each([
		["a directory", "sub", "Cannot read 'sub' because it is a directory. Use list_files tool instead."],
		["a missing file", "nope.txt", "ENOENT"],
	])("fails the turn for %s", async (_, file, error) => {
		await fs.mkdir(path.join(cwd, "sub"))

		const { task, result } = await read({ path: file })

		expect(result).toContain(`File: ${file}\nError: `)
		expect(result).toContain(error)
		expect(task.say).toHaveBeenCalledWith("error", expect.stringContaining(error))
		expect(task.didToolFailInCurrentTurn).toBe(true)
	})

	it("names the parent's copy of a file missing in a subagent's worktree", async () => {
		const main = path.join(cwd, "main")
		await fs.mkdir(main)
		await fs.writeFile(path.join(main, "note.md"), "note")
		const task = { ...makeTask(), historyLineage: { parentTaskId: "p", rootTaskId: "r", workspace: main } }

		const { result } = await read({ path: "note.md" }, task)

		expect(result).toContain("ENOENT")
		expect(result).toContain(`call read_file with path "${path.join(main, "note.md").toPosix()}"`)
	})

	it("reports an ask that fails", async () => {
		const task = makeTask()
		task.ask.mockRejectedValue(new Error("aborted"))

		const { result } = await read({ path: "short.txt" }, task)

		expect(result).toBe("File: short.txt\nError: aborted")
		expect(task.say).toHaveBeenCalledWith("error", "Error reading file short.txt: aborted")
	})
})

describe("read_file binary files", () => {
	it("sends an image to a model that can see it", async () => {
		const { task, result } = await read({ path: "pic.png" }, makeTask({ supportsImages: true }))

		expect(result).toEqual([
			{ type: "text", text: expect.stringContaining("File: pic.png\nNote: ") },
			{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG.toString("base64") } },
		])
		expect(task.fileContextTracker.trackFileContext).toHaveBeenCalledWith("pic.png", "read_tool")
	})

	it.each([
		{
			gif: threeFrameGif(),
			stills: 2,
			notice: "An animated GIF with 3 frames: the first image attached is its first frame, the second its last frame.",
		},
		{
			gif: hugeSecondFrameGif(),
			stills: 1,
			notice: "An animated GIF with 3 frames: only its first frame is attached, the animation is too large to show its last.",
		},
	])("sends an animated GIF as $stills still image(s) and says which frames", async ({ gif, stills, notice }) => {
		await fs.writeFile(path.join(cwd, "anim.gif"), gif)
		const { result } = await read({ path: "anim.gif" }, makeTask({ supportsImages: true }))

		const still = { type: "image", source: expect.objectContaining({ media_type: "image/png" }) }
		expect(result).toEqual([{ type: "text", text: expect.any(String) }, ...Array(stills).fill(still)])
		expect(result[0].text).toContain(notice)
	})

	it.each([
		[
			"names the other image-capable modes",
			async () => [
				{ slug: "ask", modelId: "own" },
				{ slug: "vision", modelId: "vlm" },
			],
			"`vision` (runs on vlm)",
			"`ask`",
		],
		[
			"treats a failing mode lookup as none",
			async () => Promise.reject(new Error("no state")),
			"Do NOT delegate this image",
			"`vision`",
		],
	])("for a model that cannot see images %s", async (_, imageCapableModes, shown, hidden) => {
		const { result } = await read({ path: "pic.png" }, makeTask({ imageCapableModes }))

		expect(result).toContain(
			"File: pic.png\nNote: Image file detected but the current model does not support images",
		)
		expect(result).toContain(shown)
		expect(result).not.toContain(hidden)
	})

	it("puts the user's feedback before the image and the file text after it", async () => {
		const answer = { response: "yesButtonClicked", text: "what is this?" }

		const { result } = await read({ path: "pic.png" }, makeTask({ supportsImages: true, answer }))

		expect(result).toEqual([
			{ type: "text", text: formatResponse.toolApprovedWithFeedback("what is this?") },
			{ type: "image", source: expect.objectContaining({ media_type: "image/png" }) },
			{ type: "text", text: expect.stringContaining("File: pic.png\nNote: ") },
		])
	})

	it("scales a large image to the model's limits and names both sizes", async () => {
		const big = await new Jimp({ width: 3000, height: 2000, color: 0xff0000ff }).getBuffer("image/png")
		await fs.writeFile(path.join(cwd, "big.png"), big)

		const { result } = await read({ path: "big.png" }, makeTask({ supportsImages: true, maxImageSide: 1500 }))

		expect(result[0].text).toContain("Scaled from 3000x2000 to 1500x1000 to fit the model's image limits.")
		const sent = await Jimp.read(Buffer.from(result[1].source.data, "base64"))
		expect([sent.width, sent.height]).toEqual([1500, 1000])
	})

	it("tells the model how to read a detail of a scaled image, with a call that works as given", async () => {
		const big = new Jimp({ width: 3000, height: 2000, color: 0xff0000ff })
		big.scan(0, 0, 10, 10, (_x, _y, index) => big.bitmap.data.writeUInt32BE(0x0000ffff, index))
		await fs.writeFile(path.join(cwd, "big.png"), await big.getBuffer("image/png"))
		const task = makeTask({ supportsImages: true, maxImageSide: 1500 })

		const { result } = await read({ path: "big.png" }, task)
		const example = JSON.parse(result[0].text.match(/Example for the top-left part: (\{.*\})$/)[1])
		const { result: detail } = await read(example, task)

		expect(example).toEqual({ path: "big.png", image_region: { x: 0, y: 0, width: 1500, height: 1000 } })
		expect(detail[0].text).toContain("Only its region x=0, y=0, width=1500, height=1000 was sent.")
		expect(detail[0].text).not.toContain("Scaled")
		const sent = await Jimp.read(Buffer.from(detail[1].source.data, "base64"))
		// Full resolution: the 10 x 10 blue corner is still 10 pixels wide.
		expect([sent.width, sent.height, sent.getPixelColor(9, 9), sent.getPixelColor(10, 10)]).toEqual([
			1500, 1000, 0x0000ffff, 0xff0000ff,
		])
	})

	it("names the image size for a region outside the image", async () => {
		const { result } = await read(
			{ path: "pic.png", image_region: { x: 50, y: 50, width: 10, height: 10 } },
			makeTask({ supportsImages: true }),
		)

		expect(result).toContain("has no pixels inside the 10x10 image")
	})

	it("sends a JPEG named .png as image/jpeg", async () => {
		const jpeg = Buffer.from("ffd8ffe000040000ffc0001108003000400300", "hex")
		await fs.writeFile(path.join(cwd, "photo.png"), jpeg)

		const { result } = await read({ path: "photo.png" }, makeTask({ supportsImages: true }))

		expect(result[1].source).toEqual({ type: "base64", media_type: "image/jpeg", data: jpeg.toString("base64") })
	})

	it("says why an image was not sent", async () => {
		await fs.writeFile(
			path.join(cwd, "scan.tif"),
			Buffer.concat([Buffer.from("49492a00", "hex"), Buffer.alloc(64)]),
		)

		const { result } = await read({ path: "scan.tif" }, makeTask({ supportsImages: true }))

		expect(result).toMatch(
			/^File: scan\.tif\nNote: The image was not sent to the model: its bytes are not a PNG, JPEG, GIF, WebP or BMP image/,
		)
	})

	it("counts every image of a legacy call against the total limit", async () => {
		await fs.writeFile(path.join(cwd, "pic2.png"), PNG)
		const limit = (PNG.length * 1.5) / (1024 * 1024)

		const { result } = await read(
			{ files: [{ path: "pic.png" }, { path: "pic2.png" }] },
			makeTask({ supportsImages: true, state: { maxTotalImageSize: limit } }),
		)

		expect(result).toHaveLength(2)
		expect(result[0].text).toContain("File: pic2.png\nNote: Image skipped to avoid size limit")
	})

	it.each([
		[
			"numbers the text of a document once",
			async () => "1 | first\n2 | second",
			"File: doc.pdf\n1 | first\n2 | second",
		],
		[
			"reports a failed extraction",
			async () => Promise.reject(new Error("bad pdf")),
			"File: doc.pdf\nError: bad pdf",
		],
	])("%s", async (_, extract, expected) => {
		vi.mocked(extractTextFromFile).mockImplementation(extract)
		await fs.writeFile(path.join(cwd, "doc.pdf"), Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(32)]))

		const { result } = await read({ path: "doc.pdf" })

		expect(result).toBe(expected)
	})

	it("does not show a binary file of another kind", async () => {
		await fs.writeFile(path.join(cwd, "blob.bin"), Buffer.alloc(32))

		const { result } = await read({ path: "blob.bin" })

		expect(result).toBe("File: blob.bin\nBinary file (bin) - content not displayed")
	})
})

describe("read_file legacy files format", () => {
	it("reports an empty list", async () => {
		const { result } = await read({ files: [] })

		expect(result).toBe("Error: missing files")
	})

	it("reads each file with its own approval and joins the results", async () => {
		const { task, result } = await read({
			files: [
				{ path: "short.txt" },
				{
					path: "long.txt",
					lineRanges: [
						{ start: 2, end: 3 },
						{ start: 29, end: 99999 },
					],
				},
			],
		})

		expect(task.ask).toHaveBeenCalledTimes(2)
		expect(JSON.parse(task.ask.mock.calls[1][1])).toMatchObject({
			reason: "(lines 2-3), (lines 29-2028)",
			startLine: 2,
		})
		expect(JSON.parse(task.ask.mock.calls[1][1]).toolCallId).toBeUndefined()
		expect(result).toBe(
			'File: short.txt\n1 | alpha\n2 | beta\n3 | gamma\n\n---\n\nFile: long.txt\nIMPORTANT: File content truncated.\nStatus: Showing lines 2-3 of 30.\nTo read more: call read_file with {"path":"long.txt","offset":4,"char_offset":1,"limit":2}\n\n2 | line 2\n3 | line 3\n\n29 | line 29\n30 | line 30',
		)
	})

	it("reads a line range of unusable numbers as line 1", async () => {
		const { task, result } = await read({ files: [{ path: "long.txt", lineRanges: [{ start: "a", end: null }] }] })

		expect(approvalCard(task).reason).toBe("(lines 1-1)")
		expect(result).toContain("\n1 | line 1")
	})

	it("blocks one file and reads the other", async () => {
		const { result } = await read(
			{ files: [{ path: "short.txt" }, { path: "empty.txt" }] },
			makeTask({ allowed: (p) => p !== "short.txt" }),
		)

		expect(result).toBe(
			`File: short.txt\nError: ${formatResponse.rooIgnoreError("short.txt")}\n\n---\n\nFile: empty.txt\nNote: File is empty`,
		)
	})
})

describe("read_file and the consecutive mistake count", () => {
	async function mistakesAfter(params: Record<string, unknown>, lastToolErrorName?: string, options?: TaskOptions) {
		const task = { ...makeTask(options), consecutiveMistakeCount: 2, lastToolErrorName }
		await read(params, task)
		return task.consecutiveMistakeCount
	}

	it.each([
		{ last: undefined, compact: false, count: 0 },
		{ last: "web_fetch", compact: false, count: 0 },
		{ last: "web_fetch", compact: true, count: 0 },
		{ last: "apply_diff", compact: false, count: 2 },
		{ last: "apply_diff", compact: true, count: 2 },
		{ last: "edit_file", compact: false, count: 2 },
	])("a read after a failure of $last leaves $count of 2 (compact: $compact)", async ({ last, compact, count }) => {
		expect(await mistakesAfter({ path: "short.txt" }, last, { compact })).toBe(count)
	})

	const both = { files: [{ path: "short.txt" }, { path: "long.txt" }] }
	it.each<[string, Record<string, unknown>, TaskOptions, number]>([
		["every file of a legacy call is read", both, {}, 0],
		["one file of a legacy call is blocked", both, { allowed: (p) => p !== "short.txt" }, 2],
		["one file of a legacy call is missing", { files: [{ path: "short.txt" }, { path: "nope.txt" }] }, {}, 2],
		["the user denies the read", { path: "short.txt" }, { answer: { response: "noButtonClicked" } }, 2],
	])("when %s", async (_, params, options, count) => {
		expect(await mistakesAfter(params, "web_fetch", options)).toBe(count)
	})
})

describe("read_file while streaming", () => {
	it.each([
		[{ path: "short.txt" }, "short.txt", false],
		[{ files: [{ path: "../outside.txt" }] }, "../outside.txt", true],
		[undefined, "", false],
		[{ files: [] }, "", false],
	])("shows a card for %j", async (nativeArgs, shownPath, outside) => {
		const task = makeTask()

		await readFileTool.handlePartial(
			task as any,
			{ type: "tool_use", name: "read_file", id: "call-2", params: {}, nativeArgs, partial: true } as any,
		)

		const [type, message, partial] = task.ask.mock.calls[0]
		expect([type, partial]).toEqual(["tool", true])
		expect(JSON.parse(message)).toMatchObject({
			tool: "readFile",
			isOutsideWorkspace: outside,
			toolCallId: "call-2",
		})
		expect(JSON.parse(message).path).toContain(shownPath.replace("../", ""))
	})
})
