import fs from "fs"
import os from "os"
import * as path from "path"
import { logger } from "../../../utils/logging"
import {
	ensureMemoryDirExists,
	initMemoryPaths,
	resetMemoryPaths,
	isAutoMemoryEnabled,
	getMemoryBaseDir,
	sanitizeCwd,
	getAutoMemPath,
	getAutoMemEntrypoint,
	isAutoMemPath,
	validateMemoryPath,
} from "../paths"

const GLOBAL_STORAGE = "/home/user/.vscode/ext-storage"
const CWD = "/home/user/my-project"

describe("memory paths", () => {
	afterEach(() => {
		resetMemoryPaths()
		delete process.env.ROO_DISABLE_AUTO_MEMORY
	})

	describe("isAutoMemoryEnabled", () => {
		it("defaults ON when unset", () => {
			initMemoryPaths(GLOBAL_STORAGE, () => ({}))
			expect(isAutoMemoryEnabled()).toBe(true)
		})

		it("respects the config setting", () => {
			initMemoryPaths(GLOBAL_STORAGE, () => ({ autoMemoryEnabled: false }))
			expect(isAutoMemoryEnabled()).toBe(false)
		})

		it("ROO_DISABLE_AUTO_MEMORY=1 overrides everything (OFF)", () => {
			initMemoryPaths(GLOBAL_STORAGE, () => ({ autoMemoryEnabled: true }))
			process.env.ROO_DISABLE_AUTO_MEMORY = "1"
			expect(isAutoMemoryEnabled()).toBe(false)
		})

		it("ROO_DISABLE_AUTO_MEMORY=0 overrides everything (ON)", () => {
			initMemoryPaths(GLOBAL_STORAGE, () => ({ autoMemoryEnabled: false }))
			process.env.ROO_DISABLE_AUTO_MEMORY = "0"
			expect(isAutoMemoryEnabled()).toBe(true)
		})

		it("defaults ON when module is uninitialized (no throw)", () => {
			// Before init, getConfig returns {} so the default is ON.
			resetMemoryPaths()
			// isAutoMemoryEnabled reads `_state?.getConfig() ?? {}` so it's safe.
			expect(isAutoMemoryEnabled()).toBe(true)
		})
	})

	describe("getMemoryBaseDir", () => {
		it("uses globalStorage/memory by default", () => {
			initMemoryPaths(GLOBAL_STORAGE, () => ({}))
			expect(getMemoryBaseDir()).toBe(path.join(GLOBAL_STORAGE, "memory"))
		})

		it("uses autoMemoryDirectory override when set (validated + trailing sep)", () => {
			initMemoryPaths(GLOBAL_STORAGE, () => ({ autoMemoryDirectory: "/custom/mem" }))
			// validateMemoryPath normalizes with the platform separator, so the
			// expected value is built the same way (`\custom\mem\` on Windows).
			expect(getMemoryBaseDir()).toBe(path.normalize("/custom/mem") + path.sep)
		})

		// "" is how the Settings view clears the folder (decision 18).
		it.each(["", "   "])("ignores an empty/whitespace override (%j)", (autoMemoryDirectory) => {
			initMemoryPaths(GLOBAL_STORAGE, () => ({ autoMemoryDirectory }))
			expect(getMemoryBaseDir()).toBe(path.join(GLOBAL_STORAGE, "memory"))
		})

		it("falls back to the default folder for a stored override that no longer validates", () => {
			initMemoryPaths(GLOBAL_STORAGE, () => ({ autoMemoryDirectory: "relative/dir" }))
			expect(getMemoryBaseDir()).toBe(path.join(GLOBAL_STORAGE, "memory"))
		})
	})

	describe("sanitizeCwd", () => {
		it("replaces non-alphanumeric chars (keeps hyphens) with _", () => {
			expect(sanitizeCwd("/home/user/my-project")).toBe("_home_user_my-project")
			expect(sanitizeCwd("C:\\Users\\me")).toBe("C__Users_me")
		})
	})

	describe("getAutoMemPath / getAutoMemEntrypoint", () => {
		it("builds per-cwd path under projects/<sanitized>/memory with trailing sep", () => {
			initMemoryPaths(GLOBAL_STORAGE, () => ({}))
			const p = getAutoMemPath(CWD)
			expect(p.endsWith(path.sep)).toBe(true)
			expect(p).toContain(path.join("projects", "_home_user_my-project", "memory"))
		})

		it("is memoized per-cwd", () => {
			initMemoryPaths(GLOBAL_STORAGE, () => ({}))
			const a = getAutoMemPath(CWD)
			const b = getAutoMemPath(CWD)
			expect(a).toBe(b) // same reference via cache
		})

		it("entrypoint is memory dir + MEMORY.md", () => {
			initMemoryPaths(GLOBAL_STORAGE, () => ({}))
			const entry = getAutoMemEntrypoint(CWD)
			expect(entry.endsWith(path.join("memory", "MEMORY.md"))).toBe(true)
		})
	})

	describe("two workspaces whose paths give the same directory name", () => {
		let storage: string
		beforeEach(() => {
			storage = fs.mkdtempSync(path.join(os.tmpdir(), "roo-mem-owner-"))
			initMemoryPaths(storage, () => ({}))
		})
		afterEach(() => fs.rmSync(storage, { recursive: true, force: true }))

		const projectDir = (cwd: string) => path.dirname(getAutoMemPath(cwd))

		it("get separate memory dirs, the first one keeping the plain name", async () => {
			const [dotted, underscored] = [path.join(storage, "ws", "a.b"), path.join(storage, "ws", "a_b")]
			expect(sanitizeCwd(dotted)).toBe(sanitizeCwd(underscored))
			await ensureMemoryDirExists(dotted)
			await ensureMemoryDirExists(underscored)

			expect(path.basename(projectDir(dotted))).toBe(sanitizeCwd(dotted))
			expect(path.basename(projectDir(underscored))).toMatch(new RegExp(`^${sanitizeCwd(dotted)}-[0-9a-f]{8}$`))
			expect(fs.existsSync(getAutoMemPath(underscored))).toBe(true)
			expect(fs.readFileSync(path.join(projectDir(dotted), ".workspace"), "utf-8")).toBe(dotted)
			expect(fs.readFileSync(path.join(projectDir(underscored), ".workspace"), "utf-8")).toBe(underscored)
		})

		it("treats an unreadable owner record as no record instead of failing", () => {
			// A directory where the owner record belongs: readFileSync fails with EISDIR.
			const cwd = path.join(storage, "ws", "proj")
			const project = path.join(storage, "memory", "projects", sanitizeCwd(cwd))
			fs.mkdirSync(path.join(project, ".workspace"), { recursive: true })
			const warn = vi.spyOn(logger, "warn").mockImplementation(() => {})

			expect(getAutoMemPath(cwd)).toBe(path.join(project, "memory") + path.sep)
			expect(warn).toHaveBeenCalledWith(expect.stringContaining("cannot read the owner record"))

			warn.mockRestore()
		})

		it("an existing memory dir without an owner is kept by the first workspace that uses it", async () => {
			const cwd = path.join(storage, "ws", "proj")
			const existing = path.join(storage, "memory", "projects", sanitizeCwd(cwd), "memory")
			fs.mkdirSync(existing, { recursive: true })
			fs.writeFileSync(path.join(existing, "MEMORY.md"), "- [a](a.md) - a\n")
			expect(getAutoMemPath(cwd)).toBe(existing + path.sep)
			await ensureMemoryDirExists(cwd)
			expect(getAutoMemPath(cwd)).toBe(existing + path.sep)
			expect(fs.readFileSync(path.join(projectDir(cwd), ".workspace"), "utf-8")).toBe(cwd)
		})
	})

	describe("isAutoMemPath", () => {
		it("returns true for a file inside the memory dir", () => {
			initMemoryPaths(GLOBAL_STORAGE, () => ({}))
			const memDir = getAutoMemPath(CWD)
			expect(isAutoMemPath(path.join(memDir, "user_role.md"), CWD)).toBe(true)
		})

		it("returns false for a sibling dir that shares a prefix (team-evil defense)", () => {
			initMemoryPaths(GLOBAL_STORAGE, () => ({ autoMemoryDirectory: "/foo/team" }))
			// /foo/team-evil/file must NOT match /foo/team/
			expect(isAutoMemPath("/foo/team-evil/file.md", CWD)).toBe(false)
		})

		it("returns false when module is uninitialized", () => {
			resetMemoryPaths()
			expect(isAutoMemPath("/anything", CWD)).toBe(false)
		})

		it("returns false when memory is disabled", () => {
			initMemoryPaths(GLOBAL_STORAGE, () => ({ autoMemoryEnabled: false }))
			expect(isAutoMemPath(path.join(getAutoMemPath(CWD), "x.md"), CWD)).toBe(false)
		})

		it("returns false for empty/invalid inputs", () => {
			initMemoryPaths(GLOBAL_STORAGE, () => ({}))
			expect(isAutoMemPath("", CWD)).toBe(false)
			expect(isAutoMemPath("/some/path", "")).toBe(false)
		})
	})

	describe("validateMemoryPath", () => {
		it("rejects empty / null bytes", () => {
			expect(() => validateMemoryPath("")).toThrow()
			expect(() => validateMemoryPath("foo\0bar")).toThrow()
		})

		it("rejects relative paths", () => {
			expect(() => validateMemoryPath("relative/path")).toThrow(/absolute/)
		})

		it("rejects UNC paths", () => {
			expect(() => validateMemoryPath("//host/share")).toThrow(/UNC/)
			expect(() => validateMemoryPath("\\\\host\\share")).toThrow(/UNC/)
		})

		it("rejects the bare filesystem root on every platform", () => {
			// "/" is absolute on win32 too (the current drive's root), so it must
			// be rejected there as well, not only on posix.
			expect(() => validateMemoryPath("/")).toThrow(/root/)
			expect(() => validateMemoryPath(path.sep)).toThrow(/root/)
		})

		it("rejects a path that resolves to the home directory", () => {
			expect(() => validateMemoryPath("~")).toThrow(/home directory/)
			expect(() => validateMemoryPath("~/")).toThrow(/home directory/)
		})

		it("rejects non-self tilde prefixes", () => {
			expect(() => validateMemoryPath("~otheruser")).toThrow(/other users/)
			expect(() => validateMemoryPath("~otheruser/mem")).toThrow(/other users/)
		})

		it("accepts a normal absolute path, returning it with one trailing sep", () => {
			const result = validateMemoryPath("/var/mem")
			expect(result.endsWith(path.sep)).toBe(true)
			expect(result.replace(/\/+$/, "").replace(/\\+$/, "")).toBe(path.normalize("/var/mem"))
		})

		it("expands ~ to home, then validates the expanded path", () => {
			const result = validateMemoryPath("~/mem")
			expect(path.isAbsolute(result)).toBe(true)
			expect(result).toContain("mem")
		})
	})
})
