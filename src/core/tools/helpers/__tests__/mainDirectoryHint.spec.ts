// cd src && npx vitest run core/tools/helpers/__tests__/mainDirectoryHint.spec.ts

import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"

import { RooIgnoreController } from "../../../ignore/RooIgnoreController"
import { mainDirectoryHint } from "../mainDirectoryHint"

let base: string
let main: string
let worktree: string

async function hint(toolPath: string): Promise<string> {
	const rooIgnoreController = new RooIgnoreController(worktree, main)
	await rooIgnoreController.initialize()
	const historyLineage = { parentTaskId: "p", rootTaskId: "r", workspace: main }
	return mainDirectoryHint({ cwd: worktree, historyLineage, rooIgnoreController }, toolPath)
}

beforeEach(async () => {
	base = await fs.mkdtemp(path.join(os.tmpdir(), "main-directory-hint-"))
	main = path.join(base, "main")
	worktree = path.join(base, "worktrees", "one")
	await fs.mkdir(path.join(main, "notes"), { recursive: true })
	await fs.mkdir(worktree, { recursive: true })
	await fs.writeFile(path.join(main, "notes", "plan.md"), "plan")
	await fs.writeFile(path.join(base, "outside.md"), "outside")
})

afterEach(() => fs.rm(base, { recursive: true, force: true }))

describe("mainDirectoryHint", () => {
	it.each([
		["a file", () => "notes/plan.md", "read_file", "notes/plan.md"],
		["a file by its worktree path", () => path.join(worktree, "notes/plan.md"), "read_file", "notes/plan.md"],
		["a directory", () => "notes", "list_files", "notes"],
	])("names the next call for %s", async (_, toolPath, tool, expected) => {
		expect(await hint(toolPath())).toContain(`call ${tool} with path "${path.join(main, expected).toPosix()}"`)
	})

	it("says nothing about a path the parent lacks, one outside the worktree, or one the worktree has", async () => {
		await fs.writeFile(path.join(main, "both.md"), "")
		await fs.writeFile(path.join(worktree, "both.md"), "")

		expect(await hint("nope.md")).toBe("")
		expect(await hint("../outside.md")).toBe("")
		expect(await hint("both.md")).toBe("")
	})

	it("says nothing in a task that has no parent directory", async () => {
		expect(await mainDirectoryHint({ cwd: worktree }, "notes/plan.md")).toBe("")
	})

	it.each([
		["notes/", "notes/plan.md"],
		["notes/", "notes"],
		["notes/**", "notes"],
		["*.md", "notes/plan.md"],
	])("keeps a path hidden that the parent's .rooignore excludes with %s: %s", async (pattern, toolPath) => {
		await fs.writeFile(path.join(main, ".rooignore"), pattern)

		expect(await hint(toolPath)).toBe("")
	})
})
