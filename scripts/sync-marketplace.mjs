#!/usr/bin/env node
/**
 * Reference-based Tumble Marketplace catalog generator & verifier.
 *
 * Usage:
 *   node scripts/sync-marketplace.mjs --sync [--local-skills-dir ~/Projekty/skills]
 *   node scripts/sync-marketplace.mjs --verify [--check-urls]
 *
 * Reads:
 *   - marketplace/modes/*.yaml
 *   - marketplace/mcps/*.yaml
 *   - marketplace/skills/*.yaml (optional standalone skill references)
 *   - marketplace/sources.yaml (external GitHub skill repositories)
 *
 * Writes (on --sync):
 *   - marketplace/catalog.json (compact metadata index, NO vendored skill bodies)
 */

import fs from "node:fs"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createRequire } from "node:module"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, "..")
const marketplaceDir = path.join(repoRoot, "marketplace")
const catalogPath = path.join(marketplaceDir, "catalog.json")
const sourcesPath = path.join(marketplaceDir, "sources.yaml")

const requireFromSrc = createRequire(path.join(repoRoot, "src", "package.json"))
const yaml = requireFromSrc("yaml")
const matter = requireFromSrc("gray-matter")
const axios = requireFromSrc("axios")
const JSZip = requireFromSrc("jszip")

const SKIP_DIRS = new Set([
	".git",
	"node_modules",
	".venv",
	"venv",
	"dist",
	"build",
	"__pycache__",
	".turbo",
	"coverage",
])
const SKILL_NAME_MAX_LENGTH = 64
const MAX_DESCRIPTION_LENGTH = 1024
const EMOJI_RE = /\p{Extended_Pictographic}/u

function normalizeSkillName(raw) {
	return String(raw ?? "")
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, SKILL_NAME_MAX_LENGTH)
		.replace(/-+$/g, "")
}

function toPosix(p) {
	return p.replace(/\\/g, "/")
}

function truncateDescription(desc) {
	const cleaned = String(desc ?? "")
		.replace(/\s+/g, " ")
		.trim()
	if (cleaned.length <= MAX_DESCRIPTION_LENGTH) return cleaned
	return `${cleaned.slice(0, MAX_DESCRIPTION_LENGTH - 1).trimEnd()}…`
}

function asStringArray(value) {
	if (Array.isArray(value)) {
		const list = value
			.filter((entry) => typeof entry === "string")
			.map((entry) => entry.trim())
			.filter(Boolean)
		return list.length > 0 ? Array.from(new Set(list)) : undefined
	}
	if (typeof value === "string") {
		const list = value
			.split(",")
			.map((entry) => entry.trim())
			.filter(Boolean)
		return list.length > 0 ? Array.from(new Set(list)) : undefined
	}
	return undefined
}

function parseFrontmatterSafe(raw) {
	try {
		const parsed = matter(raw)
		return {
			data: parsed.data && typeof parsed.data === "object" ? parsed.data : {},
			content: parsed.content ?? "",
		}
	} catch {
		const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
		if (!match) return { data: {}, content: raw }
		const [, fmBlock, body] = match
		const data = {}
		let currentKey
		for (const line of fmBlock.split(/\r?\n/)) {
			const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
			if (kv) {
				const [, key, rawVal] = kv
				currentKey = key
				const val = rawVal.trim().replace(/^["']|["']$/g, "")
				if (val === "true") data[key] = true
				else if (val === "false") data[key] = false
				else if (val !== ">" && val !== "|-" && val !== "|" && val !== ">-") data[key] = val
				else data[key] = ""
			} else if (currentKey && /^\s+/.test(line) && typeof data[currentKey] === "string") {
				const cont = line.trim()
				if (cont && !cont.startsWith("-")) data[currentKey] = `${data[currentKey]} ${cont}`.trim()
			}
		}
		return { data, content: body }
	}
}

function expandHome(p) {
	if (!p) return p
	if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2))
	return path.resolve(p)
}

function isValidUrl(value) {
	try {
		const parsed = new URL(value)
		return parsed.protocol === "https:" || parsed.protocol === "http:"
	} catch {
		return false
	}
}

async function readYamlItems(folder, type) {
	const dir = path.join(marketplaceDir, folder)
	if (!fs.existsSync(dir)) return []
	const files = (await fsp.readdir(dir)).filter((f) => /\.ya?ml$/i.test(f)).sort()
	const items = []
	for (const fileName of files) {
		const raw = await fsp.readFile(path.join(dir, fileName), "utf-8")
		const parsed = yaml.parse(raw)
		if (!parsed || typeof parsed !== "object") {
			throw new Error(`${folder}/${fileName}: invalid YAML object`)
		}
		items.push({ type, ...parsed })
	}
	return items
}

async function countFilesRecursively(dir, cap = 200) {
	let count = 0
	const stack = [dir]
	while (stack.length > 0 && count < cap) {
		const current = stack.pop()
		const entries = await fsp.readdir(current, { withFileTypes: true }).catch(() => [])
		for (const entry of entries) {
			if (entry.name.startsWith(".") && entry.name !== ".claude") continue
			if (SKIP_DIRS.has(entry.name)) continue
			const full = path.join(current, entry.name)
			if (entry.isDirectory()) stack.push(full)
			else if (entry.isFile()) count++
		}
	}
	return count
}

async function detectPluginRoot(skillDir, rootDir) {
	let current = path.dirname(skillDir)
	const normRoot = path.resolve(rootDir)
	while (path.resolve(current).startsWith(normRoot)) {
		if (
			fs.existsSync(path.join(current, ".claude-plugin", "plugin.json")) ||
			fs.existsSync(path.join(current, "plugin.json"))
		) {
			const rel = toPosix(path.relative(normRoot, current))
			return rel === "" ? "." : rel
		}
		if (path.resolve(current) === normRoot) break
		current = path.dirname(current)
	}
	const rel = toPosix(path.relative(normRoot, skillDir))
	const parts = rel.split("/")
	const skillsIdx = parts.lastIndexOf("skills")
	if (skillsIdx > 0 && skillsIdx < parts.length - 1) {
		return parts.slice(0, skillsIdx).join("/")
	}
	return undefined
}

async function downloadRepoArchive(ownerRepo, ref) {
	const [owner, repo] = ownerRepo.split("/")
	const candidates = ref
		? [
				{ url: `https://codeload.github.com/${owner}/${repo}/zip/refs/heads/${ref}`, ref },
				{ url: `https://codeload.github.com/${owner}/${repo}/zip/refs/tags/${ref}`, ref },
				{ url: `https://codeload.github.com/${owner}/${repo}/zip/${ref}`, ref },
			]
		: [
				{ url: `https://codeload.github.com/${owner}/${repo}/zip/refs/heads/main`, ref: "main" },
				{ url: `https://codeload.github.com/${owner}/${repo}/zip/refs/heads/master`, ref: "master" },
			]

	let buf
	let resolvedRef = ref || "main"
	let lastErr
	for (const c of candidates) {
		try {
			const resp = await axios.get(c.url, { responseType: "arraybuffer", timeout: 30_000 })
			buf = resp.data
			resolvedRef = c.ref
			break
		} catch (err) {
			lastErr = err
			if (err?.response?.status && err.response.status !== 404) throw err
		}
	}
	if (!buf) throw lastErr || new Error(`Failed to fetch archive for ${ownerRepo}`)

	const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "tumble-mp-sync-"))
	const cleanup = () => fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {})
	try {
		const zip = await JSZip.loadAsync(buf)
		let topLevel
		for (const entry of Object.values(zip.files)) {
			const name = toPosix(entry.name)
			if (!name || name.startsWith("/") || name.includes("\0")) continue
			const target = path.resolve(tempDir, name)
			if (target !== tempDir && !target.startsWith(tempDir + path.sep)) {
				throw new Error(`Unsafe zip entry: ${entry.name}`)
			}
			const first = name.split("/")[0]
			if (first && !topLevel) topLevel = first
			if (entry.dir) {
				await fsp.mkdir(target, { recursive: true })
			} else {
				await fsp.mkdir(path.dirname(target), { recursive: true })
				await fsp.writeFile(target, await entry.async("nodebuffer"))
			}
		}
		return { dir: topLevel ? path.join(tempDir, topLevel) : tempDir, ref: resolvedRef, cleanup }
	} catch (err) {
		await cleanup()
		throw err
	}
}

function findLocalRepoDir(localSkillsDir, source) {
	if (!localSkillsDir) return null
	const [owner, repo] = source.repo.split("/")
	const candidates = [
		path.join(localSkillsDir, `${owner}-${repo}`),
		path.join(localSkillsDir, repo),
		path.join(localSkillsDir, source.repo),
	]
	for (const candidate of candidates) {
		if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
			// Guard against two different repos sharing a basename (e.g. wondelai/skills vs DannyMac180/skills)
			const gitConfig = path.join(candidate, ".git", "config")
			if (fs.existsSync(gitConfig)) {
				const text = fs.readFileSync(gitConfig, "utf-8").toLowerCase()
				if (text.includes(source.repo.toLowerCase())) return candidate
			} else {
				return candidate
			}
		}
	}
	return null
}

function matchesPathFilters(relPath, includePaths, excludePaths) {
	if (Array.isArray(includePaths) && includePaths.length > 0) {
		const included = includePaths.some((p) => relPath === p || relPath.startsWith(`${p}/`))
		if (!included) return false
	}
	if (Array.isArray(excludePaths) && excludePaths.length > 0) {
		const excluded = excludePaths.some((p) => relPath === p || relPath.startsWith(`${p}/`))
		if (excluded) return false
	}
	return true
}

async function discoverSkillsInRepo(source, repoDir, resolvedRef) {
	const realRoot = await fsp.realpath(repoDir)
	const seenReal = new Set()
	const candidates = []
	const [owner, repo] = source.repo.split("/")

	const walk = async (dir) => {
		const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])
		const skillEntry = entries.find((e) => e.name === "SKILL.md" && (e.isFile() || e.isSymbolicLink()))
		if (skillEntry) {
			const skillMdPath = path.join(dir, skillEntry.name)
			if (fs.existsSync(skillMdPath) && fs.statSync(skillMdPath).isFile()) {
				const realDir = await fsp.realpath(dir).catch(() => dir)
				if (!seenReal.has(realDir)) {
					seenReal.add(realDir)
					const relPath = toPosix(path.relative(realRoot, dir)) || "."
					if (matchesPathFilters(relPath, source.includePaths, source.excludePaths)) {
						const raw = await fsp.readFile(skillMdPath, "utf-8")
						const { data: fm, content } = parseFrontmatterSafe(raw)
						const fallbackName = relPath === "." ? repo : path.basename(dir)
						const rawName = typeof fm.name === "string" && fm.name.trim() ? fm.name.trim() : fallbackName
						const id = normalizeSkillName(rawName) || normalizeSkillName(fallbackName) || "skill"
						const rawDesc =
							typeof fm.description === "string" && fm.description.trim()
								? fm.description
								: content
										.split(/\r?\n/)
										.map((l) => l.trim())
										.find((l) => l.length > 0 && !l.startsWith("#")) || `${rawName} skill`
						const md = fm.metadata && typeof fm.metadata === "object" ? fm.metadata : {}
						const tagSet = new Set([
							...(source.tags || []),
							...(source.category ? [source.category] : []),
							...(asStringArray(fm.tags) || []),
							...(asStringArray(md.tags) || []),
							...(typeof md.domain === "string" && md.domain.trim() ? [md.domain.trim()] : []),
						])
						const triggers = asStringArray(fm.triggers) || asStringArray(md.triggers)
						const author =
							(typeof fm.author === "string" && fm.author.trim()) ||
							(typeof md.author === "string" && md.author.trim()) ||
							owner
						const license =
							(typeof fm.license === "string" && fm.license.trim()) ||
							(typeof md.license === "string" && md.license.trim()) ||
							undefined
						const version =
							(typeof fm.version === "string" && fm.version.trim()) ||
							(typeof md.version === "string" && md.version.trim()) ||
							undefined
						const hasReferences = fs.existsSync(path.join(dir, "references"))
						const hasScripts = fs.existsSync(path.join(dir, "scripts"))
						const pluginRoot = await detectPluginRoot(dir, realRoot)
						const fileCount = await countFilesRecursively(dir)

						// Clean display name (strip emojis if any)
						const cleanName = rawName.replace(new RegExp(EMOJI_RE.source, "gu"), "").trim() || id

						const item = {
							type: "skill",
							id,
							name: cleanName,
							description: truncateDescription(rawDesc),
							author,
							authorUrl: source.url,
							repoUrl: source.url,
							ref: resolvedRef,
							skillPath: relPath,
							sourceRepo: source.repo,
							packName: repo,
							...(pluginRoot ? { pluginRoot } : {}),
							...(tagSet.size > 0 ? { tags: Array.from(tagSet).sort() } : {}),
							...(triggers ? { triggers } : {}),
							...(license ? { license } : {}),
							...(version ? { version } : {}),
							...(fm["disable-model-invocation"] === true ? { disableModelInvocation: true } : {}),
							...(hasReferences ? { hasReferences: true } : {}),
							...(hasScripts ? { hasScripts: true } : {}),
							_fileCount: fileCount,
						}
						candidates.push(item)
					}
				}
			}
		}

		for (const entry of entries) {
			if (SKIP_DIRS.has(entry.name)) continue
			if (entry.name.startsWith(".") && entry.name !== ".claude" && entry.name !== ".agents") continue
			const full = path.join(dir, entry.name)
			if (entry.isDirectory()) {
				await walk(full)
			}
		}
	}

	await walk(realRoot)

	// Deduplicate within repo keeping the richer directory
	const byId = new Map()
	for (const skill of candidates) {
		const existing = byId.get(skill.id)
		if (!existing) {
			byId.set(skill.id, skill)
			continue
		}
		if (skill._fileCount > existing._fileCount) {
			byId.set(skill.id, skill)
		} else if (
			skill._fileCount === existing._fileCount &&
			(skill.hasReferences || skill.hasScripts) &&
			!(existing.hasReferences || existing.hasScripts)
		) {
			byId.set(skill.id, skill)
		}
	}

	return Array.from(byId.values()).map(({ _fileCount, ...rest }) => rest)
}

const MCP_REGISTRY_BASE = "https://registry.modelcontextprotocol.io/v0.1/servers"

function toParamKey(envName) {
	return String(envName)
		.toLowerCase()
		.replace(/[^a-z0-9]+([a-z0-9])/g, (_, ch) => ch.toUpperCase())
		.replace(/[^a-zA-Z0-9]/g, "")
}

function buildMcpConfigFromRegistry(server) {
	const packages = Array.isArray(server.packages) ? server.packages : []
	const remotes = Array.isArray(server.remotes) ? server.remotes : []
	const npmPkg = packages.find((p) => p.registryType === "npm" && (!p.transport || p.transport.type === "stdio"))
	const pypiPkg = packages.find((p) => p.registryType === "pypi" && (!p.transport || p.transport.type === "stdio"))
	const ociPkg = packages.find((p) => p.registryType === "oci")
	const remote = remotes.find((r) => r.url && (r.type === "streamable-http" || r.type === "sse" || !r.type))

	const config = {}
	const parameters = []
	const prerequisites = []

	const attachEnv = (pkg) => {
		const envVars = Array.isArray(pkg?.environmentVariables) ? pkg.environmentVariables : []
		if (envVars.length === 0) return
		const envObj = {}
		for (const ev of envVars) {
			if (!ev || typeof ev.name !== "string" || !ev.name.trim()) continue
			const key = toParamKey(ev.name)
			if (!key) continue
			envObj[ev.name] = `{{${key}}}`
			parameters.push({
				name: ev.name,
				key,
				placeholder: typeof ev.placeholder === "string" && ev.placeholder ? ev.placeholder : ev.name,
				optional: !ev.isRequired,
			})
		}
		if (Object.keys(envObj).length > 0) config.env = envObj
	}

	const positionalArgs = (list) =>
		Array.isArray(list)
			? list
					.filter((a) => a && a.type === "positional" && typeof a.value === "string" && a.value.trim())
					.map((a) => a.value.trim())
			: []

	if (npmPkg?.identifier) {
		const runtimeArgs = positionalArgs(npmPkg.runtimeArguments).filter((a) => a !== "-y")
		const pkgArgs = positionalArgs(npmPkg.packageArguments)
		config.command = "npx"
		config.args = ["-y", npmPkg.identifier, ...runtimeArgs, ...pkgArgs]
		attachEnv(npmPkg)
	} else if (pypiPkg?.identifier) {
		const pkgArgs = positionalArgs(pypiPkg.packageArguments)
		config.command = "uvx"
		config.args = [pypiPkg.identifier, ...pkgArgs]
		prerequisites.push("uv (uvx) installed")
		attachEnv(pypiPkg)
	} else if (remote?.url) {
		config.command = "npx"
		config.args = ["-y", "mcp-remote", remote.url]
	} else if (ociPkg?.identifier) {
		config.command = "docker"
		config.args = ["run", "-i", "--rm", ociPkg.identifier]
		prerequisites.push("Docker installed and running")
		attachEnv(ociPkg)
	} else {
		return null
	}

	return {
		content: JSON.stringify(config, null, 2),
		...(parameters.length > 0 ? { parameters } : {}),
		...(prerequisites.length > 0 ? { prerequisites } : {}),
	}
}

async function fetchMcpRegistryServer(entry) {
	const apiUrl = `${MCP_REGISTRY_BASE}/${encodeURIComponent(entry.registryName)}/versions/latest`
	const response = await axios.get(apiUrl, { timeout: 15_000 })
	const server = response?.data?.server
	if (!server) {
		throw new Error(`Empty registry payload for ${entry.registryName}`)
	}

	const built = buildMcpConfigFromRegistry(server)
	if (!built) {
		throw new Error(`No supported install method (npm/pypi/remote/oci) for ${entry.registryName}`)
	}

	const rawName = entry.name || server.title || entry.id
	const cleanName = String(rawName).replace(new RegExp(EMOJI_RE.source, "gu"), "").trim() || entry.id
	const urlCandidates = [
		entry.url,
		server.repository?.url,
		server.websiteUrl,
		Array.isArray(server.remotes) ? server.remotes[0]?.url : undefined,
		"https://registry.modelcontextprotocol.io",
	]
	const url = urlCandidates.find((u) => typeof u === "string" && isValidUrl(u))
	const nsParts = String(entry.registryName).split("/")[0].split(".")
	const derivedAuthor = nsParts[nsParts.length - 1] || "MCP Registry"

	return {
		type: "mcp",
		id: entry.id,
		name: cleanName,
		description: truncateDescription(server.description || `${cleanName} MCP server`),
		author: entry.author || derivedAuthor,
		authorUrl: url,
		url,
		...(entry.tags?.length ? { tags: Array.from(new Set(entry.tags)).sort() } : {}),
		...(entry.requiresPaidService ? { requiresPaidService: true } : {}),
		...built,
	}
}

async function syncMcpRegistryServers(entries) {
	if (!Array.isArray(entries) || entries.length === 0) return []
	const results = []
	const concurrency = 8
	for (let i = 0; i < entries.length; i += concurrency) {
		const batch = entries.slice(i, i + concurrency)
		const settled = await Promise.all(
			batch.map(async (entry) => {
				try {
					return await fetchMcpRegistryServer(entry)
				} catch (err) {
					console.warn(
						`[sync] WARN: skipped MCP Registry server "${entry.id}" (${entry.registryName}): ${err.message}`,
					)
					return null
				}
			}),
		)
		for (const item of settled) {
			if (item) results.push(item)
		}
	}
	console.log(`[sync] MCP Registry: ${results.length}/${entries.length} server(s)`)
	return results
}

async function runSync(localSkillsDir) {
	const modes = await readYamlItems("modes", "mode")
	const manualMcps = await readYamlItems("mcps", "mcp")
	const manualSkills = await readYamlItems("skills", "skill")

	const sourcesRaw = yaml.parse(await fsp.readFile(sourcesPath, "utf-8"))
	const skillRepos = Array.isArray(sourcesRaw?.skillRepos) ? sourcesRaw.skillRepos : []
	const registryMcpEntries = Array.isArray(sourcesRaw?.mcpRegistryServers) ? sourcesRaw.mcpRegistryServers : []

	const registryMcps = await syncMcpRegistryServers(registryMcpEntries)
	const manualMcpIds = new Set(manualMcps.map((m) => m.id))
	const mcps = [...manualMcps, ...registryMcps.filter((m) => !manualMcpIds.has(m.id))]

	const extractedSkills = []
	for (const source of skillRepos) {
		const localDir = findLocalRepoDir(localSkillsDir, source)
		let repoDir = localDir
		let resolvedRef = source.branch || "main"
		let cleanup
		try {
			if (repoDir) {
				console.log(`[sync] ${source.repo} (local: ${repoDir})`)
			} else {
				console.log(`[sync] ${source.repo} (fetching GitHub archive...)`)
				const dl = await downloadRepoArchive(source.repo, source.branch)
				repoDir = dl.dir
				resolvedRef = dl.ref
				cleanup = dl.cleanup
			}
			const skills = await discoverSkillsInRepo(source, repoDir, resolvedRef)
			console.log(`       -> ${skills.length} unique skill(s)`)
			extractedSkills.push(...skills)
		} finally {
			if (cleanup) await cleanup()
		}
	}

	// Disambiguate cross-repo skill ID collisions deterministically
	const allSkills = [...manualSkills, ...extractedSkills]
	const idCounts = new Map()
	for (const s of allSkills) {
		idCounts.set(s.id, (idCounts.get(s.id) || 0) + 1)
	}
	const usedIds = new Set()
	const dedupedSkills = allSkills.map((s) => {
		if ((idCounts.get(s.id) || 0) === 1 && !usedIds.has(s.id)) {
			usedIds.add(s.id)
			return s
		}
		const [ownerPart, repoPart] = (s.sourceRepo || s.packName || "ext").split("/")
		const rawPrefix =
			repoPart && repoPart.toLowerCase() !== "skills" && normalizeSkillName(repoPart) !== s.id
				? repoPart
				: ownerPart || repoPart || "ext"
		const prefix = normalizeSkillName(rawPrefix)
		let candidate = normalizeSkillName(`${prefix}-${s.id}`)
		let suffix = 2
		while (usedIds.has(candidate)) {
			candidate = normalizeSkillName(`${prefix}-${s.id}-${suffix++}`)
		}
		console.log(`[sync] Disambiguated colliding skill id "${s.id}" (${s.sourceRepo}) -> "${candidate}"`)
		usedIds.add(candidate)
		return { ...s, id: candidate }
	})

	const items = [...modes, ...mcps, ...dedupedSkills].sort((a, b) => {
		if (a.type !== b.type) return a.type < b.type ? -1 : 1
		if (a.id !== b.id) return a.id < b.id ? -1 : 1
		return 0
	})

	const catalog = {
		version: 1,
		generatedAt: new Date().toISOString(),
		items,
	}

	await fsp.writeFile(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`, "utf-8")
	const sizeKb = (Buffer.byteLength(JSON.stringify(catalog), "utf-8") / 1024).toFixed(1)
	console.log(
		`[sync] Wrote marketplace/catalog.json: ${items.length} items (${modes.length} modes, ${mcps.length} mcps, ${dedupedSkills.length} skills), ${sizeKb} KB compact`,
	)
}

async function runVerify(checkUrls) {
	const errors = []

	if (!fs.existsSync(sourcesPath)) {
		errors.push("Missing marketplace/sources.yaml")
	} else {
		const sources = yaml.parse(await fsp.readFile(sourcesPath, "utf-8"))
		if (!Array.isArray(sources?.skillRepos)) {
			errors.push("marketplace/sources.yaml: skillRepos must be an array")
		} else {
			for (const entry of sources.skillRepos) {
				if (!entry.repo || !entry.url || !isValidUrl(entry.url)) {
					errors.push(`marketplace/sources.yaml: invalid skillRepo entry ${JSON.stringify(entry)}`)
				}
			}
		}
		if (sources?.mcpRegistries) {
			for (const reg of sources.mcpRegistries) {
				if (!reg.name || !reg.url || !isValidUrl(reg.url)) {
					errors.push(`marketplace/sources.yaml: invalid mcpRegistry entry ${JSON.stringify(reg)}`)
				}
			}
		}
		if (sources?.mcpRegistryServers) {
			for (const srv of sources.mcpRegistryServers) {
				if (!srv.id || !srv.registryName) {
					errors.push(`marketplace/sources.yaml: invalid mcpRegistryServer entry ${JSON.stringify(srv)}`)
				}
			}
		}
	}

	const modes = await readYamlItems("modes", "mode")
	const mcps = await readYamlItems("mcps", "mcp")
	for (const item of [...modes, ...mcps]) {
		if (!item.id || !item.name || typeof item.description !== "string" || !item.content) {
			errors.push(`${item.type} "${item.id}": missing required field`)
		}
		if (item.name && EMOJI_RE.test(item.name)) {
			errors.push(`${item.type} "${item.id}": name must not contain emoji`)
		}
		if (item.type === "mcp" && !isValidUrl(item.url)) {
			errors.push(`mcp "${item.id}": invalid url "${item.url}"`)
		}
	}

	if (!fs.existsSync(catalogPath)) {
		errors.push("Missing marketplace/catalog.json (run pnpm marketplace:sync)")
	} else {
		const catalog = JSON.parse(await fsp.readFile(catalogPath, "utf-8"))
		if (catalog.version !== 1 || !Array.isArray(catalog.items)) {
			errors.push("marketplace/catalog.json: invalid structure")
		} else {
			const seen = new Set()
			for (const item of catalog.items) {
				const key = `${item.type}:${item.id}`
				if (seen.has(key)) errors.push(`Duplicate catalog entry: ${key}`)
				seen.add(key)
				if (!item.id || !item.name || typeof item.description !== "string") {
					errors.push(`Invalid catalog item: ${key}`)
				}
				if (item.name && EMOJI_RE.test(item.name)) {
					errors.push(`Catalog item name contains emoji: ${key}`)
				}
				if (item.type === "skill") {
					if (!isValidUrl(item.repoUrl) || !item.skillPath) {
						errors.push(`Invalid skill reference: ${key}`)
					}
				}
			}
			const counts = catalog.items.reduce((acc, i) => {
				acc[i.type] = (acc[i.type] || 0) + 1
				return acc
			}, {})
			console.log(`[verify] catalog.json OK: ${catalog.items.length} items`, counts)
		}
	}

	if (checkUrls && fs.existsSync(sourcesPath)) {
		const sources = yaml.parse(await fsp.readFile(sourcesPath, "utf-8"))
		const urls = Array.from(
			new Set([
				...(sources?.skillRepos || []).map((s) => s.url),
				...(sources?.mcpRegistries || []).map((r) => r.url),
				...mcps.map((m) => m.url),
			]),
		)
		console.log(`[verify] Checking ${urls.length} upstream URLs...`)
		await Promise.all(
			urls.map(async (url) => {
				try {
					await axios.head(url, { timeout: 10_000, maxRedirects: 5 })
				} catch (err) {
					const status = err?.response?.status
					if (status && status >= 400 && status !== 405) {
						errors.push(`URL returned HTTP ${status}: ${url}`)
					}
				}
			}),
		)
	}

	if (errors.length > 0) {
		for (const e of errors) console.error(`[verify] ERROR: ${e}`)
		process.exitCode = 1
		return
	}
	console.log("[verify] All marketplace checks passed.")
}

async function main() {
	const args = process.argv.slice(2)
	const shouldSync = args.includes("--sync")
	const shouldVerify = args.includes("--verify")
	const checkUrls = args.includes("--check-urls")
	const localIdx = args.indexOf("--local-skills-dir")
	const localSkillsDir = localIdx >= 0 ? expandHome(args[localIdx + 1]) : undefined

	if (!shouldSync && !shouldVerify) {
		console.log(
			"Usage: node scripts/sync-marketplace.mjs --sync [--local-skills-dir <dir>] | --verify [--check-urls]",
		)
		process.exit(1)
	}

	if (shouldSync) await runSync(localSkillsDir)
	if (shouldVerify) await runVerify(checkUrls)
}

main().catch((err) => {
	console.error("[marketplace] Fatal error:", err)
	process.exit(1)
})
