import * as os from "os"
import * as path from "path"

export interface ParsedSkillSource {
	kind: "github" | "local"
	repoUrl: string
	owner?: string
	repo?: string
	sourceRepo?: string
	ref?: string
	subpath?: string
	localPath?: string
}

export function assertSafeSkillSegment(value: string, label: string, allowSlash = false): void {
	if (!value || value.includes("\0") || value.includes("\\")) {
		throw new Error(`Invalid skill source ${label}: ${value}`)
	}
	const parts = allowSlash ? value.split("/") : [value]
	for (const part of parts) {
		let decoded = part
		try {
			decoded = decodeURIComponent(part)
		} catch {
			// Leave raw segment for validation if malformed percent sequence.
		}
		if (
			!part ||
			part === "." ||
			part === ".." ||
			decoded === "." ||
			decoded === ".." ||
			decoded.includes("/") ||
			decoded.includes("\\") ||
			decoded.includes("\0")
		) {
			throw new Error(`Invalid skill source ${label}: ${value}`)
		}
	}
}

/**
 * Parses a GitHub shorthand (`owner/repo`), GitHub URL (repo, tree, blob),
 * raw GitHub URL, or local filesystem path into a structured skill source.
 */
export function parseSkillSourceUrl(input: string, options?: { allowLocal?: boolean }): ParsedSkillSource {
	const trimmed = input.trim()
	if (!trimmed) {
		throw new Error("Skill source URL or path is empty")
	}

	const allowLocal = options?.allowLocal ?? false

	// Local path check: absolute path or ~/...
	if (trimmed.startsWith("~/") || path.isAbsolute(trimmed)) {
		if (!allowLocal) {
			throw new Error("Local filesystem paths are not allowed for this source")
		}
		const resolved = trimmed.startsWith("~/") ? path.join(os.homedir(), trimmed.slice(2)) : path.resolve(trimmed)
		return {
			kind: "local",
			repoUrl: resolved,
			localPath: resolved,
		}
	}

	// GitHub shorthand: owner/repo or owner/repo/subpath
	const shorthand = trimmed.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\/(.+))?$/)
	if (shorthand && !trimmed.includes("://")) {
		const [, owner, rawRepo, subpath] = shorthand
		const repo = rawRepo.replace(/\.git$/, "")
		assertSafeSkillSegment(owner, "owner")
		assertSafeSkillSegment(repo, "repo")
		return {
			kind: "github",
			repoUrl: `https://github.com/${owner}/${repo}`,
			owner,
			repo,
			sourceRepo: `${owner}/${repo}`,
			subpath: subpath?.replace(/\/SKILL\.md$/i, "").replace(/^\/+|\/+$/g, "") || undefined,
		}
	}

	let parsed: URL
	try {
		parsed = new URL(trimmed)
	} catch {
		throw new Error(`Invalid skill source URL: ${trimmed}`)
	}

	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
		throw new Error(`Unsupported URL protocol: ${parsed.protocol}`)
	}

	const host = parsed.hostname.toLowerCase()
	const segments = parsed.pathname.split("/").filter(Boolean)

	if (host === "raw.githubusercontent.com" && segments.length >= 4) {
		const [owner, repo, ref, ...rest] = segments
		assertSafeSkillSegment(owner, "owner")
		assertSafeSkillSegment(repo, "repo")
		assertSafeSkillSegment(ref, "ref", true)
		const subpath = rest
			.join("/")
			.replace(/\/SKILL\.md$/i, "")
			.replace(/^SKILL\.md$/i, "")
		return {
			kind: "github",
			repoUrl: `https://github.com/${owner}/${repo}`,
			owner,
			repo,
			sourceRepo: `${owner}/${repo}`,
			ref,
			subpath: subpath || undefined,
		}
	}

	if ((host === "github.com" || host === "www.github.com") && segments.length >= 2) {
		const owner = segments[0]
		const repo = segments[1].replace(/\.git$/, "")
		assertSafeSkillSegment(owner, "owner")
		assertSafeSkillSegment(repo, "repo")
		let ref: string | undefined
		let subpath: string | undefined

		if (segments.length >= 4 && (segments[2] === "tree" || segments[2] === "blob")) {
			ref = segments[3]
			assertSafeSkillSegment(ref, "ref", true)
			const rest = segments.slice(4).join("/")
			subpath = rest.replace(/\/SKILL\.md$/i, "").replace(/^SKILL\.md$/i, "") || undefined
		}

		return {
			kind: "github",
			repoUrl: `https://github.com/${owner}/${repo}`,
			owner,
			repo,
			sourceRepo: `${owner}/${repo}`,
			ref,
			subpath,
		}
	}

	throw new Error(`Unsupported skill source URL (expected GitHub repository URL or owner/repo): ${trimmed}`)
}
