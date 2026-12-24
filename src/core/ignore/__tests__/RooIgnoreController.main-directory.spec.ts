// cd src && npx vitest run core/ignore/__tests__/RooIgnoreController.main-directory.spec.ts

import * as fs from "fs"
import * as os from "os"
import * as path from "path"

/** The change listeners registered on the watchers, by watched directory. */
const changeListeners = vi.hoisted(() => new Map<string, () => void>())

vi.mock("vscode", () => ({
	workspace: {
		createFileSystemWatcher: vi.fn(({ base }: { base: string }) => ({
			onDidCreate: vi.fn(() => ({ dispose: vi.fn() })),
			onDidChange: vi.fn((listener: () => void) => {
				changeListeners.set(base, listener)
				return { dispose: vi.fn() }
			}),
			onDidDelete: vi.fn(() => ({ dispose: vi.fn() })),
			dispose: () => changeListeners.delete(base),
		})),
	},
	RelativePattern: class {
		constructor(
			readonly base: string,
			readonly pattern: string,
		) {}
	},
}))

import { RooIgnoreController } from "../RooIgnoreController"

// A parallel subagent works in a git worktree (cwd) and may read its parent's
// directory by absolute path. The parent's .rooignore covers both.
describe("RooIgnoreController with a main directory", () => {
	let base: string
	let main: string
	let worktree: string
	let controller: RooIgnoreController

	const fill = (text: string) => text.replace("<main>", main.toPosix()).replace("<base>", base.toPosix())

	async function load(cwd: string, mainDirectory?: string) {
		controller = new RooIgnoreController(cwd, mainDirectory)
		await controller.initialize()
	}

	beforeEach(async () => {
		base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "rooignore-main-")))
		main = path.join(base, "main")
		worktree = path.join(base, "worktrees", "one")
		for (const directory of [main, worktree]) {
			for (const file of ["secrets/key.txt", "src/app.ts", "drafts/a.md"]) {
				fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true })
				fs.writeFileSync(path.join(directory, file), "x")
			}
		}
		// Not committed, so the worktree has no copy.
		fs.writeFileSync(path.join(main, ".rooignore"), "secrets/\n")
		await load(worktree, main)
	})

	afterEach(() => {
		controller.dispose()
		fs.rmSync(base, { recursive: true, force: true })
	})

	it.each([
		["a file in the main directory", "<main>/secrets/key.txt", false],
		["a file reached with ..", "../../main/secrets/key.txt", false],
		["a file still to be written there", "<main>/secrets/new.txt", false],
		["the parent's .rooignore", "<main>/.rooignore", false],
		["the worktree's copy", "secrets/key.txt", false],
		["another file in the main directory", "<main>/src/app.ts", true],
		["another file in the worktree", "src/app.ts", true],
		["a path outside both", "<base>/secrets/key.txt", true],
	])("%s: %s is allowed: %s", (_label, filePath, allowed) => {
		expect(controller.validateAccess(fill(filePath))).toBe(allowed)
		expect(controller.filterPaths([fill(filePath)])).toHaveLength(allowed ? 1 : 0)
	})

	it("applies the worktree's own .rooignore in the worktree only, next to the parent's", async () => {
		fs.writeFileSync(path.join(worktree, ".rooignore"), "drafts/\n")
		await controller.initialize()

		expect(controller.validateAccess("drafts/a.md")).toBe(false)
		expect(controller.validateAccess("secrets/key.txt")).toBe(false)
		expect(controller.validateAccess(path.join(main, "drafts", "a.md"))).toBe(true)
		expect(controller.getInstructions()).toContain("drafts/\n\nsecrets/\n")
	})

	it("quotes a .rooignore both directories have once", async () => {
		const alone = new RooIgnoreController(main)
		await alone.initialize()
		fs.copyFileSync(path.join(main, ".rooignore"), path.join(worktree, ".rooignore"))
		await controller.initialize()

		expect(controller.getInstructions()).toBe(alone.getInstructions())
		alone.dispose()
	})

	it.each(["cat <main>/secrets/key.txt", "cd <main> && cat secrets/key.txt", "cat secrets/key.txt"])(
		"refuses the command %s",
		(command) => {
			expect(controller.validateCommand(fill(command))).toBeDefined()
		},
	)

	it.each([
		["grep -r x <main>", true],
		["grep -r x <base>", true],
		["grep -r x .", true],
		["grep -r x <main>/src", false],
		["grep -r x src", false],
	])("command %s may read an ignored file: %s", (command, expected) => {
		expect(controller.commandMayReadIgnored(fill(command))).toBe(expected)
	})

	it("follows changes of the parent's .rooignore until it is disposed", async () => {
		fs.writeFileSync(path.join(main, ".rooignore"), "src/\n")
		changeListeners.get(main)?.()

		await vi.waitFor(() => expect(controller.validateAccess(path.join(main, "src", "app.ts"))).toBe(false))
		expect(controller.validateAccess("secrets/key.txt")).toBe(true)

		controller.dispose()
		expect(changeListeners.size).toBe(0)
	})

	it("leaves other directories alone in a task without a main directory", async () => {
		controller.dispose()
		await load(worktree)

		expect(controller.validateAccess(path.join(main, "secrets", "key.txt"))).toBe(true)
		expect(controller.validateAccess("secrets/key.txt")).toBe(true)
	})

	it("lets the worktree's rules decide when it lies inside the main directory", async () => {
		controller.dispose()
		fs.writeFileSync(path.join(base, ".rooignore"), "worktrees/\nsecrets/\n")
		await load(worktree, base)

		expect(controller.validateAccess("src/app.ts")).toBe(true)
		expect(controller.validateAccess("secrets/key.txt")).toBe(false)
	})

	// Creating symlinks needs extra privileges on Windows.
	describe.skipIf(process.platform === "win32")("through symlinks", () => {
		it("refuses a link in the worktree that leads to an ignored file of the main directory", () => {
			fs.symlinkSync(path.join(main, "secrets"), path.join(worktree, "linked"))

			expect(controller.validateAccess("linked/key.txt")).toBe(false)
		})

		it("covers both directories by link and by real path when they are reached through links", async () => {
			controller.dispose()
			const mainLink = path.join(base, "main-link")
			const worktreeLink = path.join(base, "worktree-link")
			fs.symlinkSync(main, mainLink)
			fs.symlinkSync(worktree, worktreeLink)
			await load(worktreeLink, mainLink)

			for (const directory of [mainLink, main, worktreeLink, worktree]) {
				for (const file of ["key.txt", "new.txt"]) {
					expect(controller.validateAccess(path.join(directory, "secrets", file))).toBe(false)
				}
				expect(controller.validateAccess(path.join(directory, "src", "app.ts"))).toBe(true)
			}
		})
	})
})
