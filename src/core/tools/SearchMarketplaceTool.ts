import type { MarketplaceItemType, SkillMetadata } from "@tumble-code/types"
import type { Task } from "../task/Task"
import { formatResponse } from "../prompts/responses"
import { BaseTool, ToolCallbacks } from "./BaseTool"

interface SearchMarketplaceParams {
	query: string
	item_type?: "skill" | "mcp" | "mode" | "all"
	tags?: string[]
	max_results?: number
}

interface SearchHit {
	type: "skill" | "mcp" | "mode"
	id: string
	name: string
	description: string
	status: "installed (project)" | "installed (global)" | "marketplace"
	tags?: string[]
	sourceRepo?: string
	url?: string
	requiresPaidService?: boolean
	score: number
}

const DEFAULT_MAX_RESULTS = 10
const HARD_MAX_RESULTS = 25

function clampResults(value: number | undefined): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_MAX_RESULTS
	return Math.max(1, Math.min(HARD_MAX_RESULTS, Math.floor(value)))
}

function scoreMatch(
	fields: {
		id: string
		name: string
		description: string
		tags?: string[]
		triggers?: string[]
		author?: string
		sourceRepo?: string
		packName?: string
	},
	tokens: string[],
	filterTags?: string[],
): number {
	if (filterTags && filterTags.length > 0) {
		const lowerTags = new Set((fields.tags ?? []).map((t) => t.toLowerCase()))
		if (!filterTags.some((t) => lowerTags.has(t.toLowerCase()))) {
			return -1
		}
	}

	const id = fields.id.toLowerCase()
	const name = fields.name.toLowerCase()
	const desc = fields.description.toLowerCase()
	const tags = (fields.tags ?? []).map((t) => t.toLowerCase())
	const triggers = (fields.triggers ?? []).map((t) => t.toLowerCase())
	const extra = `${fields.author ?? ""} ${fields.sourceRepo ?? ""} ${fields.packName ?? ""}`.toLowerCase()
	const full = `${id} ${name} ${desc} ${tags.join(" ")} ${triggers.join(" ")} ${extra}`

	if (!tokens.every((tok) => full.includes(tok))) {
		return -1
	}

	let score = 0
	for (const tok of tokens) {
		if (id === tok || name === tok) score += 10
		else if (id.includes(tok) || name.includes(tok)) score += 6
		if (triggers.some((t) => t.includes(tok))) score += 5
		if (tags.some((t) => t.includes(tok))) score += 4
		if (desc.includes(tok)) score += 2
		if (extra.includes(tok)) score += 1
	}
	return score
}

/**
 * SearchMarketplaceTool lets the model search BOTH locally installed skills
 * (including overflow skills omitted from the system prompt) AND the remote
 * Tumble Marketplace catalog (Skills, MCP servers, and Modes).
 *
 * Read-only: runs without an approval round trip.
 */
export class SearchMarketplaceTool extends BaseTool<"search_marketplace"> {
	readonly name = "search_marketplace" as const

	async execute(params: SearchMarketplaceParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { pushToolResult } = callbacks
		const query = typeof params?.query === "string" ? params.query.trim() : ""

		if (!query) {
			this.recordFailure(task, "search_marketplace", { failTurn: true })
			pushToolResult(await task.sayAndCreateMissingParamError("search_marketplace", "query"))
			return
		}

		const itemType =
			params.item_type && params.item_type !== "all" ? (params.item_type as MarketplaceItemType) : undefined
		const tags = Array.isArray(params.tags)
			? params.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
			: undefined
		const maxResults = clampResults(params.max_results)
		const tokens = query.toLowerCase().split(/\s+/).filter(Boolean)

		try {
			const provider = task.providerRef.deref()
			const skillsManager = provider?.getSkillsManager()
			const marketplaceManager = provider?.getMarketplaceManager?.()

			const hits: SearchHit[] = []
			const seenKeys = new Set<string>()

			// 1. Local installed skills
			if ((!itemType || itemType === "skill") && skillsManager) {
				await skillsManager.whenReady()
				const localSkills: SkillMetadata[] = skillsManager.getAllSkills()
				for (const skill of localSkills) {
					const key = `skill:${skill.name}`
					const score = scoreMatch(
						{
							id: skill.name,
							name: skill.name,
							description: skill.description,
							tags: skill.tags,
							triggers: skill.triggers,
							author: skill.author,
						},
						tokens,
						tags,
					)
					if (score >= 0) {
						seenKeys.add(key)
						hits.push({
							type: "skill",
							id: skill.name,
							name: skill.name,
							description: skill.description,
							status: skill.source === "project" ? "installed (project)" : "installed (global)",
							tags: skill.tags,
							url: skill.sourceUrl,
							// Prefer already-installed skills on tie
							score: score + 3,
						})
					}
				}
			}

			// 2. Marketplace catalog (skills, MCPs, modes)
			let catalogWarning: string | undefined
			if (marketplaceManager) {
				try {
					const [mpItems, installedMeta] = await Promise.all([
						marketplaceManager.getCurrentItems(),
						marketplaceManager.getInstallationMetadata(),
					])
					for (const item of mpItems) {
						if (itemType && item.type !== itemType) continue
						const key = `${item.type}:${item.id}`
						if (seenKeys.has(key)) continue

						const isProject = !!installedMeta?.project?.[item.id]
						const isGlobal = !!installedMeta?.global?.[item.id]
						const status: SearchHit["status"] = isProject
							? "installed (project)"
							: isGlobal
								? "installed (global)"
								: "marketplace"

						const score = scoreMatch(
							{
								id: item.id,
								name: item.name,
								description: item.description,
								tags: item.tags,
								author: item.author,
								triggers: item.type === "skill" ? item.triggers : undefined,
								sourceRepo: item.type === "skill" ? item.sourceRepo : undefined,
								packName: item.type === "skill" ? item.packName : undefined,
							},
							tokens,
							tags,
						)
						if (score >= 0) {
							seenKeys.add(key)
							hits.push({
								type: item.type,
								id: item.id,
								name: item.name,
								description: item.description,
								status,
								tags: item.tags,
								sourceRepo: item.type === "skill" ? item.sourceRepo : undefined,
								url: item.type === "skill" ? item.repoUrl : item.type === "mcp" ? item.url : undefined,
								requiresPaidService: item.type === "mcp" ? item.requiresPaidService : undefined,
								score: status === "marketplace" ? score : score + 3,
							})
						}
					}
				} catch (error) {
					catalogWarning = error instanceof Error ? error.message : String(error)
				}
			}

			hits.sort((a, b) => {
				if (b.score !== a.score) return b.score - a.score
				return a.name.localeCompare(b.name)
			})
			const topHits = hits.slice(0, maxResults)

			await task.say(
				"tool",
				JSON.stringify({
					tool: "searchMarketplace",
					query,
					matchCount: topHits.length,
				}),
			)

			task.consecutiveMistakeCount = 0

			if (topHits.length === 0) {
				const note = catalogWarning
					? `\n(Note: Marketplace catalog could not be loaded: ${catalogWarning})`
					: ""
				pushToolResult(`No skills, MCP servers, or modes matched "${query}".${note}`)
				return
			}

			const lines = [
				`Found ${topHits.length} matching item(s) for "${query}"${hits.length > topHits.length ? ` (showing top ${topHits.length} of ${hits.length})` : ""}:`,
				"",
			]

			for (const hit of topHits) {
				const tagStr = hit.tags?.length ? ` [tags: ${hit.tags.slice(0, 6).join(", ")}]` : ""
				const paidStr = hit.requiresPaidService ? " [$]" : ""
				const repoStr = hit.sourceRepo ? ` (repo: ${hit.sourceRepo})` : ""
				const urlStr = hit.url ? `\n    url: ${hit.url}` : ""
				lines.push(
					`- [${hit.type}] ${hit.id} — ${hit.name}${paidStr} (${hit.status})${repoStr}${tagStr}\n    ${hit.description}${urlStr}`,
				)
			}

			lines.push(
				"",
				"Next steps:",
				'- For an installed skill, call `skill` with `{ "skill": "<id>" }`.',
				'- For a marketplace skill (not installed yet), call `skill` with `{ "skill": "<id>" }` — the user will be asked to approve installing and loading it.',
				"- For an MCP server or mode, recommend it to the user with its name, description, and URL so they can install it from Tumble Marketplace.",
			)
			if (catalogWarning) {
				lines.push(`\n(Note: Marketplace catalog returned a warning: ${catalogWarning})`)
			}

			pushToolResult(lines.join("\n"))
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error)
			const errorMsg = `search_marketplace failed: ${detail}`
			await task.say("error", errorMsg)
			task.didToolFailInCurrentTurn = true
			pushToolResult(formatResponse.toolError(errorMsg, this.name))
		}
	}
}

export const searchMarketplaceTool = new SearchMarketplaceTool()
