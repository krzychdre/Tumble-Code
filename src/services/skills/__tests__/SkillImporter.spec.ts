import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"
import axios from "axios"
import JSZip from "jszip"

import {
	discoverSkillsInDirectory,
	downloadGithubArchiveToTemp,
	expandSkillRuntimeVariables,
	installSkillsFromSource,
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
		expect(() => parseSkillSourceUrl("/tmp/my-skill")).toThrow()
		expect(parseSkillSourceUrl("/tmp/my-skill", { allowLocal: true })).toMatchObject({
			kind: "local",
			localPath: "/tmp/my-skill",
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
})

describe("installSkillsFromSource & runtime variable expansion", () => {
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
})
