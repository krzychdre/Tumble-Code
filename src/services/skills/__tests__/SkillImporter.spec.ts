import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"
import { Readable } from "stream"
import axios from "axios"
import JSZip from "jszip"

import {
	discoverSkillsInDirectory,
	downloadGithubArchiveToTemp,
	expandSkillRuntimeVariables,
	installSkillsFromSource,
	MAX_ARCHIVE_BYTES,
	MAX_ARCHIVE_ENTRIES,
	MAX_EXTRACTED_BYTES,
	parseSkillFrontmatter,
	parseSkillSourceUrl,
	previewSkillSource,
	readSkillSourceSidecar,
	TUMBLE_SOURCE_FILENAME,
} from "../SkillImporter"

vi.mock("axios")
const mockedAxios = vi.mocked(axios)

let root: string
let home: string
let workspace: string
const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }

async function writeFile(filePath: string, content: string) {
	await fs.mkdir(path.dirname(filePath), { recursive: true })
	await fs.writeFile(filePath, content, "utf-8")
}

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "skill-importer-spec-"))
	home = path.join(root, "home")
	workspace = path.join(root, "workspace")
	await fs.mkdir(home, { recursive: true })
	await fs.mkdir(workspace, { recursive: true })
	process.env.HOME = home
	process.env.USERPROFILE = home
	vi.clearAllMocks()
})

afterEach(async () => {
	process.env.HOME = savedEnv.HOME
	process.env.USERPROFILE = savedEnv.USERPROFILE
	await fs.rm(root, { recursive: true, force: true })
})

describe("parseSkillSourceUrl", () => {
	it("parses GitHub shorthand, repo URLs, tree/blob URLs, and raw URLs", () => {
		expect(parseSkillSourceUrl("heydamir/unslop")).toEqual({
			kind: "github",
			repoUrl: "https://github.com/heydamir/unslop",
			owner: "heydamir",
			repo: "unslop",
			sourceRepo: "heydamir/unslop",
			subpath: undefined,
		})

		expect(parseSkillSourceUrl("https://github.com/dickwu/apple-design-skill.git")).toMatchObject({
			kind: "github",
			repoUrl: "https://github.com/dickwu/apple-design-skill",
			owner: "dickwu",
			repo: "apple-design-skill",
		})

		expect(
			parseSkillSourceUrl("https://github.com/google-gemini/gemini-skills/tree/main/skills/gemini-api-dev"),
		).toMatchObject({
			kind: "github",
			ref: "main",
			subpath: "skills/gemini-api-dev",
		})

		expect(
			parseSkillSourceUrl("https://github.com/heydamir/unslop/blob/main/skills/unslop/SKILL.md"),
		).toMatchObject({
			kind: "github",
			ref: "main",
			subpath: "skills/unslop",
		})

		expect(
			parseSkillSourceUrl("https://raw.githubusercontent.com/heydamir/unslop/main/skills/unslop/SKILL.md"),
		).toMatchObject({
			kind: "github",
			repoUrl: "https://github.com/heydamir/unslop",
			ref: "main",
			subpath: "skills/unslop",
		})
	})

	it("rejects non-http(s) and non-GitHub URLs, and gates local paths behind allowLocal", () => {
		expect(() => parseSkillSourceUrl("file:///etc/passwd")).toThrow()
		expect(() => parseSkillSourceUrl("https://example.com/foo/bar")).toThrow()
		expect(() => parseSkillSourceUrl("../evil")).toThrow()
		expect(() => parseSkillSourceUrl("owner/..")).toThrow()
		expect(() => parseSkillSourceUrl("https://github.com/owner/repo/tree/..%2Fmain")).toThrow()
		expect(() => parseSkillSourceUrl("https://raw.githubusercontent.com/owner/repo/..%2Fmain/SKILL.md")).toThrow()
		expect(() => parseSkillSourceUrl("/tmp/my-skill")).toThrow()
		expect(parseSkillSourceUrl("/tmp/my-skill", { allowLocal: true })).toMatchObject({
			kind: "local",
			localPath: path.resolve("/tmp/my-skill"),
		})
	})
})

describe("parseSkillFrontmatter", () => {
	it("falls back cleanly when YAML has unquoted colons", () => {
		const raw = `---\nname: tricky-skill\ndescription: Use this: when things break: fast\ndisable-model-invocation: true\n---\n\n# Body\n`
		const parsed = parseSkillFrontmatter(raw)
		expect(parsed.data.name).toBe("tricky-skill")
		expect(parsed.data.description).toContain("Use this: when things break: fast")
		expect(parsed.data["disable-model-invocation"]).toBe(true)
		expect(parsed.content).toContain("# Body")
	})
})

describe("discoverSkillsInDirectory", () => {
	it("discovers all common external layouts and deduplicates intra-repo copies keeping the richer dir", async () => {
		const repoRoot = path.join(root, "repo")

		// 1. Root SKILL.md (richer than plugin copy)
		await writeFile(
			path.join(repoRoot, "SKILL.md"),
			`---\nname: apple-design\ndescription: Apple HIG design skill\n---\n\n# Root Apple\n`,
		)
		await writeFile(path.join(repoRoot, "references/hig-1.md"), "hig")
		await writeFile(path.join(repoRoot, "references/hig-2.md"), "hig")

		// Duplicate inside plugin/skills with fewer files
		await writeFile(
			path.join(repoRoot, "plugin/skills/apple-design/SKILL.md"),
			`---\nname: apple-design\ndescription: Stub copy\n---\n\n# Stub\n`,
		)

		// 2. skills/<name>/SKILL.md
		await writeFile(
			path.join(repoRoot, "skills/unslop/SKILL.md"),
			`---\nname: unslop\ndescription: Polish UI\nmetadata:\n  author: Damir\n  triggers: unslop, redesign\n---\n\n# Unslop\n`,
		)

		// 3. .claude/skills/<name>/SKILL.md
		await writeFile(
			path.join(repoRoot, ".claude/skills/animation/SKILL.md"),
			`---\nname: animation\ndescription: Blender animation\nmetadata:\n  domain: blender\n---\n\n# Animation\n`,
		)

		// 4. plugins/<plugin>/skills/<name>/SKILL.md with plugin.json
		await writeFile(path.join(repoRoot, "plugins/100x/.claude-plugin/plugin.json"), "{}")
		await writeFile(
			path.join(repoRoot, "plugins/100x/skills/100x-cook/SKILL.md"),
			`---\nname: 100x-cook\ndescription: Build first release\ndisable-model-invocation: true\n---\n\n# Cook\n`,
		)

		// 5. Top-level <name>/SKILL.md
		await writeFile(
			path.join(repoRoot, "clean-code/SKILL.md"),
			`---\nname: clean-code\ndescription: Clean code framework\n---\n\n# Clean\n`,
		)

		// 6. Symlink duplicate
		await fs.mkdir(path.join(repoRoot, ".agents/skills"), { recursive: true })
		await fs.symlink(path.join(repoRoot, "clean-code"), path.join(repoRoot, ".agents/skills/clean-code"))

		const discovered = await discoverSkillsInDirectory(repoRoot, { sourceRepo: "test/multi" })
		const byId = new Map(discovered.map((s) => [s.id, s]))

		expect(discovered.map((s) => s.id)).toEqual(["100x-cook", "animation", "apple-design", "clean-code", "unslop"])
		// Root SKILL.md won over thinner plugin copy
		expect(byId.get("apple-design")?.skillPath).toBe(".")
		expect(byId.get("apple-design")?.hasReferences).toBe(true)
		expect(byId.get("100x-cook")?.pluginRoot).toBe("plugins/100x")
		expect(byId.get("100x-cook")?.disableModelInvocation).toBe(true)
		expect(byId.get("animation")?.tags).toEqual(["blender"])
		expect(byId.get("unslop")?.triggers).toEqual(["unslop", "redesign"])
		expect(byId.get("unslop")?.author).toBe("Damir")
	})
	it("discovers skills inside symlinked subdirectories within root and ignores escapes and cycles", async () => {
		const repoRoot = path.join(root, "symlink-repo")
		const outsideDir = path.join(root, "outside-secret")
		await writeFile(path.join(repoRoot, "real/nested/SKILL.md"), `---\nname: nested-skill\ndescription: OK\n---\n`)
		await writeFile(path.join(outsideDir, "SKILL.md"), `---\nname: escaped-skill\ndescription: NO\n---\n`)

		// In-root symlink to real/nested should be discovered (deduplicated with real/nested).
		await fs.mkdir(path.join(repoRoot, "links"), { recursive: true })
		await fs.symlink(path.join(repoRoot, "real/nested"), path.join(repoRoot, "links/nested-link"))
		// Cycle symlink back to repoRoot should terminate cleanly.
		await fs.symlink(repoRoot, path.join(repoRoot, "real/loop"))
		// Escape symlink outside repoRoot must be ignored.
		await fs.symlink(outsideDir, path.join(repoRoot, "links/escape"))

		// Sibling directory sharing the root prefix with plugin.json must NOT be treated as pluginRoot.
		const siblingWithPrefix = `${repoRoot}-evil`
		await writeFile(path.join(siblingWithPrefix, "plugin.json"), "{}")

		const discovered = await discoverSkillsInDirectory(repoRoot)
		expect(discovered.map((s) => s.id)).toEqual(["nested-skill"])
		expect(discovered[0].pluginRoot).toBeUndefined()
	})
})

describe("installSkillsFromSource & runtime variable expansion", () => {
	it("skips symlink escapes and cycles during copyDirectory", async () => {
		const repoRoot = path.join(root, "copy-symlink-repo")
		const outsideFile = path.join(root, "outside.txt")
		await writeFile(outsideFile, "secret")
		await writeFile(
			path.join(repoRoot, "skills/safe/SKILL.md"),
			`---\nname: safe\ndescription: Safe skill\n---\n\n# Safe\n`,
		)
		await writeFile(path.join(repoRoot, "skills/safe/ok.txt"), "hello")
		await fs.symlink(outsideFile, path.join(repoRoot, "skills/safe/escape.txt"))
		await fs.symlink(path.join(repoRoot, "skills/safe"), path.join(repoRoot, "skills/safe/loop"))

		const result = await installSkillsFromSource(
			{
				repoUrl: repoRoot,
				skillPaths: ["skills/safe"],
				target: "project",
				workspacePath: workspace,
			},
			{ allowLocal: true },
		)

		expect(result.failed).toEqual([])
		const installedDir = path.join(workspace, ".roo", "skills", "safe")
		expect(await fs.readFile(path.join(installedDir, "ok.txt"), "utf-8")).toBe("hello")
		await expect(fs.access(path.join(installedDir, "escape.txt"))).rejects.toThrow()
		await expect(fs.access(path.join(installedDir, "loop"))).rejects.toThrow()
	})

	it("preserves existing installed skill directory if reinstall staging fails", async () => {
		const repoRoot = path.join(root, "atomic-repo")
		const destDir = path.join(workspace, ".roo", "skills", "my-skill")
		await writeFile(path.join(destDir, "SKILL.md"), "OLD CONTENT")

		await writeFile(
			path.join(repoRoot, "skills/my-skill/SKILL.md"),
			`---\nname: my-skill\ndescription: New version\n---\n\nNEW CONTENT\n`,
		)

		const origStringify = JSON.stringify
		const stringifySpy = vi.spyOn(JSON, "stringify").mockImplementation((value: any, ...args: any[]) => {
			if (value && typeof value === "object" && value.normalizedName === "my-skill") {
				throw new Error("simulated disk failure")
			}
			return origStringify(value, ...(args as [any, any]))
		})

		try {
			const result = await installSkillsFromSource(
				{
					repoUrl: repoRoot,
					skillPaths: ["skills/my-skill"],
					target: "project",
					workspacePath: workspace,
				},
				{ allowLocal: true },
			)

			expect(result.installed).toEqual([])
			expect(result.failed).toHaveLength(1)
			expect(result.failed[0].error).toContain("simulated disk failure")
			// Existing installed skill is intact and staging dir is cleaned up.
			expect(await fs.readFile(path.join(destDir, "SKILL.md"), "utf-8")).toBe("OLD CONTENT")
			const entries = await fs.readdir(path.join(workspace, ".roo", "skills"))
			expect(entries).toEqual(["my-skill"])
		} finally {
			stringifySpy.mockRestore()
		}
	})

	it("copies shared sibling assets when repoRoot is accessed via a symlink", async () => {
		const realRepoRoot = path.join(root, "real-symlink-repo")
		const linkedRepoRoot = path.join(root, "linked-symlink-repo")
		await writeFile(
			path.join(realRepoRoot, "skills/main/SKILL.md"),
			`---\nname: main\ndescription: Uses sibling\n---\n\nSee ../helper/ref.md\n`,
		)
		await writeFile(path.join(realRepoRoot, "skills/helper/ref.md"), "sibling ref content")
		await fs.symlink(realRepoRoot, linkedRepoRoot)

		const result = await installSkillsFromSource(
			{
				repoUrl: linkedRepoRoot,
				skillPaths: ["skills/main"],
				target: "project",
				workspacePath: workspace,
			},
			{ allowLocal: true },
		)

		expect(result.failed).toEqual([])
		const installedDir = path.join(workspace, ".roo", "skills", "main")
		expect(await fs.readFile(path.join(installedDir, "_plugin/siblings/helper/ref.md"), "utf-8")).toBe(
			"sibling ref content",
		)
	})

	it("copies skill, shared ${CLAUDE_PLUGIN_ROOT} and sibling assets, and writes sidecar without altering SKILL.md", async () => {
		const repoRoot = path.join(root, "plugin-repo")
		await writeFile(path.join(repoRoot, "plugins/100x/.claude-plugin/plugin.json"), "{}")
		const skillBody = `Read \${CLAUDE_PLUGIN_ROOT}/skills/100x/references/trust.md and run <skill-dir>/../helper/scripts/run.py`
		const rawSkillMd = `---\nname: 100x-cook\ndescription: Build first release\n---\n\n${skillBody}\n`
		await writeFile(path.join(repoRoot, "plugins/100x/skills/100x-cook/SKILL.md"), rawSkillMd)
		await writeFile(path.join(repoRoot, "plugins/100x/skills/100x/references/trust.md"), "trust doc")
		await writeFile(path.join(repoRoot, "plugins/100x/skills/helper/scripts/run.py"), "print(1)")

		const preview = await previewSkillSource(repoRoot, { allowLocal: true })
		expect(preview.error).toBeUndefined()
		expect(preview.skills.map((s) => s.id)).toEqual(["100x-cook"])

		const result = await installSkillsFromSource(
			{
				repoUrl: repoRoot,
				skillPaths: ["plugins/100x/skills/100x-cook"],
				target: "project",
				workspacePath: workspace,
			},
			{ allowLocal: true },
		)

		expect(result.failed).toEqual([])
		expect(result.installed).toHaveLength(1)

		const installedDir = path.join(workspace, ".roo", "skills", "100x-cook")
		// Original SKILL.md is untouched
		expect(await fs.readFile(path.join(installedDir, "SKILL.md"), "utf-8")).toBe(rawSkillMd)
		// Shared assets copied under _plugin/
		expect(await fs.readFile(path.join(installedDir, "_plugin/skills/100x/references/trust.md"), "utf-8")).toBe(
			"trust doc",
		)
		expect(await fs.readFile(path.join(installedDir, "_plugin/skills/helper/scripts/run.py"), "utf-8")).toBe(
			"print(1)",
		)
		// Sidecar written
		const sidecar = await readSkillSourceSidecar(installedDir)
		expect(sidecar?.pluginRoot).toBe("_plugin")
		expect(sidecar?.hasSharedPluginAssets).toBe(true)
		expect(await fs.stat(path.join(installedDir, TUMBLE_SOURCE_FILENAME))).toBeTruthy()
	})

	it("expands runtime path variables in instructions", () => {
		const expanded = expandSkillRuntimeVariables(
			"Read ${CLAUDE_PLUGIN_ROOT}/ref.md, ${CLAUDE_SKILL_DIR}/a.md, ${SKILL_DIR}/b.md, and <skill-dir>/c.md",
			{ skillDir: "/skills/my-skill", pluginRoot: "/skills/my-skill/_plugin" },
		)
		expect(expanded).toBe(
			"Read /skills/my-skill/_plugin/ref.md, /skills/my-skill/a.md, /skills/my-skill/b.md, and /skills/my-skill/c.md",
		)
	})
})

describe("downloadGithubArchiveToTemp", () => {
	it("passes download size caps to axios", async () => {
		const fakeZip = {
			files: {
				"repo-main/SKILL.md": {
					name: "repo-main/SKILL.md",
					dir: false,
					async: async () => Buffer.from("---\nname: s\n---\n"),
				},
			},
		}
		vi.spyOn(JSZip, "loadAsync").mockResolvedValueOnce(fakeZip as any)
		mockedAxios.get.mockResolvedValueOnce({ data: Buffer.from("fake-zip") })

		const downloaded = await downloadGithubArchiveToTemp("owner", "repo", "main")
		await downloaded.cleanup()

		expect(mockedAxios.get).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({
				maxContentLength: MAX_ARCHIVE_BYTES,
				maxBodyLength: MAX_ARCHIVE_BYTES,
			}),
		)
	})

	it("rejects archives exceeding the maximum entry count", async () => {
		const files: Record<string, any> = {}
		for (let i = 0; i <= MAX_ARCHIVE_ENTRIES; i++) {
			files[`repo-main/f-${i}.txt`] = {
				name: `repo-main/f-${i}.txt`,
				dir: false,
				async: async () => Buffer.from("x"),
			}
		}
		vi.spyOn(JSZip, "loadAsync").mockResolvedValueOnce({ files } as any)
		mockedAxios.get.mockResolvedValueOnce({ data: Buffer.from("fake-zip") })

		await expect(downloadGithubArchiveToTemp("owner", "repo", "main")).rejects.toThrow(/entry count/)
	})

	it("rejects archives exceeding the maximum extracted byte size", async () => {
		const fakeZip = {
			files: {
				"repo-main/huge.bin": {
					name: "repo-main/huge.bin",
					dir: false,
					_data: { uncompressedSize: MAX_EXTRACTED_BYTES + 1 },
					async: async () => Buffer.alloc(0),
				},
			},
		}
		vi.spyOn(JSZip, "loadAsync").mockResolvedValueOnce(fakeZip as any)
		mockedAxios.get.mockResolvedValueOnce({ data: Buffer.from("fake-zip") })

		await expect(downloadGithubArchiveToTemp("owner", "repo", "main")).rejects.toThrow(/extracted size/)
	})

	it("rejects archives exceeding the maximum extracted byte size even with forged uncompressedSize: 0", async () => {
		const chunkSize = 1024 * 1024
		const totalChunks = Math.ceil(MAX_EXTRACTED_BYTES / chunkSize) + 20
		let emitted = 0

		const fakeZip = {
			files: {
				"repo-main/bomb.bin": {
					name: "repo-main/bomb.bin",
					dir: false,
					_data: { uncompressedSize: 0 },
					nodeStream: () =>
						new Readable({
							read() {
								if (emitted >= totalChunks) {
									this.push(null)
									return
								}
								emitted++
								this.push(Buffer.alloc(chunkSize))
							},
						}),
					async: async () => {
						throw new Error("Should stream via nodeStream, not buffer in memory")
					},
				},
			},
		}
		vi.spyOn(JSZip, "loadAsync").mockResolvedValueOnce(fakeZip as any)
		mockedAxios.get.mockResolvedValueOnce({ data: Buffer.from("fake-zip") })

		await expect(downloadGithubArchiveToTemp("owner", "repo", "main")).rejects.toThrow(/extracted size/)
		// Stream must have aborted once cumulative bytes crossed MAX_EXTRACTED_BYTES (allowing 1 buffered read-ahead chunk).
		expect(emitted).toBeLessThanOrEqual(Math.floor(MAX_EXTRACTED_BYTES / chunkSize) + 2)
		expect(emitted).toBeLessThan(totalChunks)
	})

	it.each(["/etc/passwd", "repo-main/bad\0name.txt", "repo-main/../../evil.txt"])(
		"rejects unsafe archive entry path: %s",
		async (unsafeName) => {
			const fakeZip = {
				files: {
					[unsafeName]: {
						name: unsafeName,
						dir: false,
						async: async () => Buffer.from("pwned"),
					},
				},
			}
			vi.spyOn(JSZip, "loadAsync").mockResolvedValueOnce(fakeZip as any)
			mockedAxios.get.mockResolvedValueOnce({ data: Buffer.from("fake-zip") })

			await expect(downloadGithubArchiveToTemp("owner", "repo", "main")).rejects.toThrow(/Unsafe archive entry/)
		},
	)

	it("rejects zip-slip entries in malicious archives", async () => {
		const fakeZip = {
			files: {
				"repo-main/../../evil.txt": {
					name: "repo-main/../../evil.txt",
					dir: false,
					async: async () => Buffer.from("pwned"),
				},
			},
		}
		vi.spyOn(JSZip, "loadAsync").mockResolvedValueOnce(fakeZip as any)
		mockedAxios.get.mockResolvedValueOnce({ data: Buffer.from("fake-zip") })

		await expect(downloadGithubArchiveToTemp("owner", "repo", "main")).rejects.toThrow(/Unsafe archive entry/)
	})

	it("rejects traversal segments and percent-encodes owner, repo, and ref in codeload URLs", async () => {
		await expect(downloadGithubArchiveToTemp("..", "repo", "main")).rejects.toThrow(/Invalid skill source owner/)
		await expect(downloadGithubArchiveToTemp("owner", "..", "main")).rejects.toThrow(/Invalid skill source repo/)
		await expect(downloadGithubArchiveToTemp("owner", "repo", "a/../b")).rejects.toThrow(/Invalid skill source ref/)
		await expect(downloadGithubArchiveToTemp("owner", "repo", "")).rejects.toThrow(/Invalid skill source ref/)

		const zip = new JSZip()
		zip.file("repo-main/SKILL.md", "---\nname: s\ndescription: d\n---\n")
		const data = await zip.generateAsync({ type: "arraybuffer" })
		mockedAxios.get.mockResolvedValueOnce({ data })

		const downloaded = await downloadGithubArchiveToTemp("my owner", "my repo", "release/v1.0 beta")
		await downloaded.cleanup()

		expect(mockedAxios.get).toHaveBeenCalledWith(
			"https://codeload.github.com/my%20owner/my%20repo/zip/refs/heads/release/v1.0%20beta",
			expect.any(Object),
		)
	})
})
