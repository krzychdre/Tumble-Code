// The git helpers against a real repository in a temporary directory, with the user's and the
// system's git configuration switched off, so nothing on the machine changes the output. Only the
// vscode workspace folders are a stand-in.

import { execFileSync } from "child_process"
import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"
import * as vscode from "vscode"

import {
	checkGitInstalled,
	searchCommits,
	getCommitInfo,
	getWorkingState,
	getGitRepositoryInfo,
	getCurrentGitBranchAndCommit,
	sanitizeGitUrl,
	extractRepositoryName,
	getWorkspaceGitInfo,
	convertGitUrlToHttps,
	getGitStatus,
} from "../git"
import { logger } from "../logging"

// GIT_CONFIG_GLOBAL is set to an empty file in the temp dir: git on Windows cannot read os.devNull (\\.\nul).
const ISOLATED_GIT = {
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_AUTHOR_NAME: "Ann Author",
	GIT_AUTHOR_EMAIL: "ann@example.com",
	GIT_COMMITTER_NAME: "Ann Author",
	GIT_COMMITTER_EMAIL: "ann@example.com",
}
const savedEnv: Record<string, string | undefined> = {}

let root: string
let repo: string
let notRepo: string
let commits: { hash: string; short: string }[]

const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim()

async function commit(file: string, content: string, message: string, date: string) {
	await fs.writeFile(path.join(repo, file), content)
	git("add", file)
	execFileSync("git", ["commit", "-q", "-m", message], {
		cwd: repo,
		env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
	})
	commits.push({ hash: git("rev-parse", "HEAD"), short: git("rev-parse", "--short", "HEAD") })
}

beforeAll(async () => {
	for (const [key, value] of Object.entries(ISOLATED_GIT)) {
		savedEnv[key] = process.env[key]
		process.env[key] = value
	}
	root = await fs.mkdtemp(path.join(os.tmpdir(), "git-spec-"))
	savedEnv.GIT_CONFIG_GLOBAL = process.env.GIT_CONFIG_GLOBAL
	process.env.GIT_CONFIG_GLOBAL = path.join(root, "gitconfig")
	await fs.writeFile(process.env.GIT_CONFIG_GLOBAL, "")
	repo = path.join(root, "repo")
	notRepo = path.join(root, "plain")
	await fs.mkdir(repo)
	await fs.mkdir(notRepo)
	commits = []
	git("init", "-q", "-b", "main")
	await commit("a.txt", "one\n", "feat: first feature\n\nThe longer description.", "2024-01-05T10:00:00Z")
	await commit("b.txt", "two\n", "fix: second change", "2024-01-06T10:00:00Z")
}, 30_000)

afterAll(async () => {
	for (const [key, value] of Object.entries(savedEnv)) {
		if (value === undefined) delete process.env[key]
		else process.env[key] = value
	}
	await fs.rm(root, { recursive: true, force: true })
})

beforeEach(() => {
	vi.spyOn(logger, "error").mockImplementation(() => {})
})

afterEach(async () => {
	vi.restoreAllMocks()
	git("reset", "-q", "--hard")
	git("clean", "-qfd")
})

describe("git commands", () => {
	it("finds git", async () => {
		expect(await checkGitInstalled()).toBe(true)
	})

	it("answers as if git were missing when it cannot be run", async () => {
		const savedPath = process.env.PATH
		process.env.PATH = ""
		try {
			expect(await checkGitInstalled()).toBe(false)
			expect(await searchCommits("fix", repo)).toEqual([])
			expect(await getCommitInfo("HEAD", repo)).toBe("Git is not installed")
			expect(await getWorkingState(repo)).toBe("Git is not installed")
			expect(await getGitStatus(repo)).toBeNull()
		} finally {
			process.env.PATH = savedPath
		}
	})

	it("answers outside a repository", async () => {
		expect(await searchCommits("fix", notRepo)).toEqual([])
		expect(await getCommitInfo("HEAD", notRepo)).toBe("Not a git repository")
		expect(await getWorkingState(notRepo)).toBe("Not a git repository")
		expect(await getGitStatus(notRepo)).toBeNull()
	})

	it.each([
		["a message, ignoring case", "FIX:", [1]],
		["several messages, newest first", ":", [1, 0]],
		["a hash prefix", () => commits[0].short, [0]],
		["nothing", "no-such-commit", []],
		["an unknown hash", "deadbeef", []],
	])("searches commits by %s", async (_, query, found) => {
		const result = await searchCommits(typeof query === "function" ? query() : query, repo)

		const expected = found.map((i) => ({
			hash: commits[i].hash,
			shortHash: commits[i].short,
			subject: ["feat: first feature", "fix: second change"][i],
			author: "Ann Author",
			date: ["2024-01-05", "2024-01-06"][i],
		}))
		expect(result).toEqual(expected)
	})

	it.each([
		["a command substitution", (marker: string) => `$(touch ${marker})`],
		["backticks", (marker: string) => `\`touch ${marker}\``],
		["a quote that ends the argument", (marker: string) => `x" --all "$(touch ${marker})`],
	])("searches for %s as text and runs nothing", async (_, query) => {
		const marker = path.join(root, "injected")

		expect(await searchCommits(query(marker), repo)).toEqual([])
		await expect(fs.access(marker)).rejects.toThrow()
	})

	it("shows only a commit hash, never another argument", async () => {
		const marker = path.join(root, "injected")

		expect(await getCommitInfo(`HEAD; touch ${marker}`, repo)).toMatch(/is not a commit hash$/)
		expect(await getCommitInfo("--output=/tmp/x", repo)).toMatch(/is not a commit hash$/)
		await expect(fs.access(marker)).rejects.toThrow()
	})

	it("describes a commit: header, description, changed files and the diff", async () => {
		const info = await getCommitInfo(commits[0].hash, repo)

		expect(info).toContain(`Commit: ${commits[0].short} (${commits[0].hash})`)
		expect(info).toContain("Author: Ann Author")
		expect(info).toContain("\nMessage: feat: first feature")
		expect(info).toContain("\nDescription:\nThe longer description.")
		expect(info).toContain("\nFiles Changed:\na.txt | 1 +\n 1 file changed, 1 insertion(+)")
		expect(info).toContain("\nFull Changes:\n\ndiff --git a/a.txt b/a.txt")
		expect(info).toContain("+one")
	})

	it("reports a commit it cannot show", async () => {
		expect(await getCommitInfo("0000000", repo)).toMatch(/^Failed to get commit info: /)
	})

	it("reports a clean working directory and then its changes", async () => {
		expect(await getWorkingState(repo)).toBe("No changes in working directory")

		await fs.writeFile(path.join(repo, "a.txt"), "one changed\n")

		const state = await getWorkingState(repo)
		expect(state).toMatch(/^Working directory changes:\n\n M a\.txt\n/)
		expect(state).toContain("-one\n+one changed")
	})

	it.each([
		[20, ["## main", " M a.txt", " M b.txt", "?? c.txt"]],
		[2, ["## main", " M a.txt", " M b.txt", "... 1 more files"]],
		[0, ["## main"]],
	])("shows the status with at most %i files", async (maxFiles, lines) => {
		await fs.writeFile(path.join(repo, "a.txt"), "x\n")
		await fs.writeFile(path.join(repo, "b.txt"), "y\n")
		await fs.writeFile(path.join(repo, "c.txt"), "z\n")

		expect(await getGitStatus(repo, maxFiles)).toBe(lines.join("\n"))
	})
})

describe("getGitRepositoryInfo", () => {
	let workspace: string

	beforeEach(async () => {
		workspace = await fs.mkdtemp(path.join(os.tmpdir(), "git-info-spec-"))
	})

	afterEach(async () => {
		await fs.rm(workspace, { recursive: true, force: true })
	})

	async function gitDir(files: Record<string, string>) {
		await fs.mkdir(path.join(workspace, ".git"))
		for (const [name, content] of Object.entries(files)) {
			await fs.writeFile(path.join(workspace, ".git", name), content)
		}
	}

	it("is empty outside a repository", async () => {
		expect(await getGitRepositoryInfo(workspace)).toEqual({})
	})

	it("ignores symlinked or oversized .git pointer files", async () => {
		const outside = path.join(workspace, "outside-gitdir")
		await fs.writeFile(outside, "gitdir: /nonexistent")
		try {
			await fs.symlink(outside, path.join(workspace, ".git"))
			expect(await getGitRepositoryInfo(workspace)).toEqual({})
			await fs.unlink(path.join(workspace, ".git"))
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code
			if (code !== "EPERM" && code !== "ENOTSUP") throw error
		}

		await fs.writeFile(path.join(workspace, ".git"), `gitdir: ${"a".repeat(5000)}`)
		expect(await getGitRepositoryInfo(workspace)).toEqual({})
	})

	it.each([
		[
			"the remote URL, without credentials and as HTTPS, and the configured branch",
			{
				config: '[remote "origin"]\n\turl = https://me:secret@github.com/acme/tool.git\n[branch "develop"]\n',
				HEAD: "ref: refs/heads/main\n",
			},
			{
				repositoryUrl: "https://github.com/acme/tool.git",
				repositoryName: "acme/tool",
				defaultBranch: "develop",
			},
		],
		[
			"an SSH remote as HTTPS, and the branch from HEAD",
			{ config: '[remote "origin"]\n\turl = git@github.com:acme/tool.git\n', HEAD: "ref: refs/heads/main\n" },
			{ repositoryUrl: "https://github.com/acme/tool.git", repositoryName: "acme/tool", defaultBranch: "main" },
		],
		[
			"no URL in the config",
			{ config: "[core]\n\tbare = false\n", HEAD: "ref: refs/heads/main\n" },
			{ defaultBranch: "main" },
		],
		["no config at all", { HEAD: "ref: refs/heads/topic\n" }, { defaultBranch: "topic" }],
		["neither config nor HEAD", {}, {}],
	])("reads %s", async (_, files, expected) => {
		await gitDir(files)

		expect(await getGitRepositoryInfo(workspace)).toEqual(expected)
	})

	it("reads a linked worktree's remote from its main checkout, and the worktree's own branch", async () => {
		const main = path.join(workspace, "main")
		const linked = path.join(workspace, "linked")
		await fs.mkdir(main)
		const inMain = (...args: string[]) => execFileSync("git", args, { cwd: main, encoding: "utf8" })
		inMain("init", "-q", "-b", "main")
		inMain("remote", "add", "origin", "git@github.com:acme/tool.git")
		inMain("commit", "-q", "--allow-empty", "-m", "first")
		inMain("worktree", "add", "-q", "-b", "topic", linked)

		expect(await getGitRepositoryInfo(linked)).toEqual({
			repositoryUrl: "https://github.com/acme/tool.git",
			repositoryName: "acme/tool",
			defaultBranch: "topic",
		})
	})

	it("reads a submodule's git directory named by a relative gitdir", async () => {
		const store = path.join(workspace, "store", "sub")
		const checkout = path.join(workspace, "checkout")
		await fs.mkdir(store, { recursive: true })
		await fs.mkdir(checkout)
		await fs.writeFile(path.join(checkout, ".git"), "gitdir: ../store/sub\n")
		await fs.writeFile(path.join(store, "config"), '[remote "origin"]\n\turl = https://github.com/acme/sub.git\n')
		await fs.writeFile(path.join(store, "HEAD"), "ref: refs/heads/main\n")

		expect(await getGitRepositoryInfo(checkout)).toEqual({
			repositoryUrl: "https://github.com/acme/sub.git",
			repositoryName: "acme/sub",
			defaultBranch: "main",
		})
	})

	it("reads the first workspace folder, or nothing without one", async () => {
		await gitDir({ HEAD: "ref: refs/heads/main\n" })
		const folders = vi.spyOn(vscode.workspace, "workspaceFolders", "get")

		folders.mockReturnValue([])
		expect(await getWorkspaceGitInfo()).toEqual({})
		folders.mockReturnValue([{ uri: { fsPath: workspace } }] as any)
		expect(await getWorkspaceGitInfo()).toEqual({ defaultBranch: "main" })
	})
})

describe("getCurrentGitBranchAndCommit", () => {
	let workspace: string
	const SHA_A = "0123456789abcdef0123456789abcdef01234567"
	const SHA_B = "fedcba9876543210fedcba9876543210fedcba98"

	beforeEach(async () => {
		workspace = await fs.mkdtemp(path.join(os.tmpdir(), "git-head-spec-"))
	})

	afterEach(async () => {
		await fs.rm(workspace, { recursive: true, force: true })
	})

	it("returns empty object when .git is missing", async () => {
		expect(await getCurrentGitBranchAndCommit(workspace)).toEqual({})
	})

	it("reads branch and loose ref commit (including slashes in branch name)", async () => {
		await fs.mkdir(path.join(workspace, ".git", "refs", "heads", "feat"), { recursive: true })
		await fs.writeFile(path.join(workspace, ".git", "config"), '[branch "develop"]\n\tremote = origin\n')
		await fs.writeFile(path.join(workspace, ".git", "HEAD"), "ref: refs/heads/feat/knowledge\n")
		await fs.writeFile(path.join(workspace, ".git", "refs", "heads", "feat", "knowledge"), `${SHA_A}\n`)

		// Must read HEAD strictly, NOT .git/config's [branch "develop"].
		expect(await getCurrentGitBranchAndCommit(workspace)).toEqual({
			gitBranch: "feat/knowledge",
			gitCommit: SHA_A,
		})
	})

	it("returns gitCommit only for detached HEAD", async () => {
		await fs.mkdir(path.join(workspace, ".git"), { recursive: true })
		await fs.writeFile(path.join(workspace, ".git", "HEAD"), `${SHA_B.toUpperCase()}\n`)

		expect(await getCurrentGitBranchAndCommit(workspace)).toEqual({
			gitCommit: SHA_B,
		})
	})

	it("resolves refs from packed-refs when loose ref is absent", async () => {
		await fs.mkdir(path.join(workspace, ".git"), { recursive: true })
		await fs.writeFile(path.join(workspace, ".git", "HEAD"), "ref: refs/heads/main\n")
		await fs.writeFile(
			path.join(workspace, ".git", "packed-refs"),
			`# pack-refs with: peeled fully-peeled sorted\n${SHA_A} refs/heads/main\n^${SHA_B}\n`,
		)

		expect(await getCurrentGitBranchAndCommit(workspace)).toEqual({
			gitBranch: "main",
			gitCommit: SHA_A,
		})
	})

	it("reads a linked worktree .git gitdir file and resolves packed-refs from commondir", async () => {
		const mainGit = path.join(workspace, "main", ".git")
		const wtGit = path.join(mainGit, "worktrees", "wt1")
		const wtDir = path.join(workspace, "wt1")
		await fs.mkdir(wtGit, { recursive: true })
		await fs.mkdir(wtDir, { recursive: true })
		await fs.writeFile(path.join(wtDir, ".git"), `gitdir: ${wtGit}\n`)
		await fs.writeFile(path.join(wtGit, "commondir"), "../..\n")
		await fs.writeFile(path.join(wtGit, "HEAD"), "ref: refs/heads/topic\n")
		await fs.writeFile(path.join(mainGit, "packed-refs"), `${SHA_B} refs/heads/topic\n`)

		expect(await getCurrentGitBranchAndCommit(wtDir)).toEqual({
			gitBranch: "topic",
			gitCommit: SHA_B,
		})
	})

	it("rejects malformed HEAD and traversal refs safely", async () => {
		await fs.mkdir(path.join(workspace, ".git"), { recursive: true })
		await fs.writeFile(path.join(workspace, ".git", "HEAD"), "ref: refs/heads/../../etc/passwd\n")
		expect(await getCurrentGitBranchAndCommit(workspace)).toEqual({})

		await fs.writeFile(path.join(workspace, ".git", "HEAD"), "not-a-valid-head\n")
		expect(await getCurrentGitBranchAndCommit(workspace)).toEqual({})

		// Non-40/64 hex length rejected.
		await fs.writeFile(path.join(workspace, ".git", "HEAD"), `${"a".repeat(42)}\n`)
		expect(await getCurrentGitBranchAndCommit(workspace)).toEqual({})

		// Control character in ref name rejected.
		await fs.writeFile(path.join(workspace, ".git", "HEAD"), "ref: refs/heads/bad\x00branch\n")
		expect(await getCurrentGitBranchAndCommit(workspace)).toEqual({})
	})

	it("rejects symlinked HEAD and symlinked loose ref files", async () => {
		await fs.mkdir(path.join(workspace, ".git", "refs", "heads"), { recursive: true })
		const outside = path.join(workspace, "secret-sha")
		await fs.writeFile(outside, `${SHA_A}\n`)

		try {
			await fs.symlink(outside, path.join(workspace, ".git", "HEAD"))
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code
			if (code === "EPERM" || code === "ENOTSUP") {
				return
			}
			throw error
		}
		expect(await getCurrentGitBranchAndCommit(workspace)).toEqual({})

		await fs.unlink(path.join(workspace, ".git", "HEAD"))
		await fs.writeFile(path.join(workspace, ".git", "HEAD"), "ref: refs/heads/main\n")
		await fs.symlink(outside, path.join(workspace, ".git", "refs", "heads", "main"))
		expect(await getCurrentGitBranchAndCommit(workspace)).toEqual({ gitBranch: "main" })
	})

	it("rejects oversized HEAD, loose ref, and packed-refs files", async () => {
		await fs.mkdir(path.join(workspace, ".git", "refs", "heads"), { recursive: true })
		await fs.writeFile(path.join(workspace, ".git", "HEAD"), `${SHA_A}${" ".repeat(5000)}`)
		expect(await getCurrentGitBranchAndCommit(workspace)).toEqual({})

		await fs.writeFile(path.join(workspace, ".git", "HEAD"), "ref: refs/heads/main\n")
		await fs.writeFile(path.join(workspace, ".git", "refs", "heads", "main"), `${SHA_A}${" ".repeat(5000)}`)
		expect(await getCurrentGitBranchAndCommit(workspace)).toEqual({ gitBranch: "main" })

		await fs.unlink(path.join(workspace, ".git", "refs", "heads", "main"))
		await fs.writeFile(
			path.join(workspace, ".git", "packed-refs"),
			`${SHA_B} refs/heads/main\n${"# comment\n".repeat(250_000)}`,
		)
		expect(await getCurrentGitBranchAndCommit(workspace)).toEqual({ gitBranch: "main" })
	})
})

describe("git URLs", () => {
	const HTTPS = "https://github.com/krzychdre/Tumble-Code.git"

	it.each([
		[HTTPS, HTTPS],
		["git@github.com:krzychdre/Tumble-Code.git", HTTPS],
		["ssh://git@github.com/krzychdre/Tumble-Code.git", HTTPS],
		["ssh://github.com/krzychdre/Tumble-Code.git", HTTPS],
		["not-a-valid-url", "not-a-valid-url"],
	])("convertGitUrlToHttps(%j) is %j", (url, expected) => {
		expect(convertGitUrlToHttps(url)).toBe(expected)
	})

	it.each([
		["https://username:password@github.com/krzychdre/Tumble-Code.git", HTTPS],
		[`https://oauth2:ghp_${"a".repeat(36)}@github.com/krzychdre/Tumble-Code.git`, HTTPS],
		["HTTPS://user:secret@github.com/krzychdre/Tumble-Code.git", HTTPS],
		["git@github.com:krzychdre/Tumble-Code.git", "git@github.com:krzychdre/Tumble-Code.git"],
		["ssh://git@github.com/krzychdre/Tumble-Code.git", "ssh://github.com/krzychdre/Tumble-Code.git"],
		["SSH://user:pass@github.com/krzychdre/Tumble-Code.git", "ssh://github.com/krzychdre/Tumble-Code.git"],
		[`http://ci:${"ab12".repeat(10)}@host/repo.git`, "http://host/repo.git"],
		[
			"https://github.com/org/repo.git?token=abc&private_token=def&access_token=ghi&api_key=jkl&key=mno&password=pqr&keep=1",
			"https://github.com/org/repo.git?keep=1",
		],
		["not-a-valid-url", "not-a-valid-url"],
	])("sanitizeGitUrl(%j) is %j", (url, expected) => {
		expect(sanitizeGitUrl(url)).toBe(expected)
	})

	it.each([
		[HTTPS, "krzychdre/Tumble-Code"],
		["https://github.com/krzychdre/Tumble-Code", "krzychdre/Tumble-Code"],
		["https://username:password@github.com/krzychdre/Tumble-Code.git", "krzychdre/Tumble-Code"],
		["git@github.com:krzychdre/Tumble-Code.git", "krzychdre/Tumble-Code"],
		["ssh://git@github.com/krzychdre/Tumble-Code.git", "krzychdre/Tumble-Code"],
		["not-a-valid-git-url", ""],
	])("extractRepositoryName(%j) is %j", (url, expected) => {
		expect(extractRepositoryName(url)).toBe(expected)
	})
})
