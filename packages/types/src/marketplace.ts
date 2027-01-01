import { z } from "zod"

/**
 * Schema for MCP parameter definitions
 */
export const mcpParameterSchema = z.object({
	name: z.string().min(1),
	key: z.string().min(1),
	placeholder: z.string().optional(),
	optional: z.boolean().optional().default(false),
})

export type McpParameter = z.infer<typeof mcpParameterSchema>

/**
 * Schema for MCP installation method with name
 */
export const mcpInstallationMethodSchema = z.object({
	name: z.string().min(1),
	content: z.string().min(1),
	parameters: z.array(mcpParameterSchema).optional(),
	prerequisites: z.array(z.string()).optional(),
})

export type McpInstallationMethod = z.infer<typeof mcpInstallationMethodSchema>

/**
 * Component type validation
 */
export const marketplaceItemTypeSchema = z.enum(["mode", "mcp", "skill"] as const)

export type MarketplaceItemType = z.infer<typeof marketplaceItemTypeSchema>

/**
 * Base schema for common marketplace item fields
 */
const baseMarketplaceItemSchema = z.object({
	id: z.string().min(1),
	name: z.string().min(1, "Name is required"),
	description: z.string(),
	author: z.string().optional(),
	authorUrl: z.string().url("Author URL must be a valid URL").optional(),
	tags: z.array(z.string()).optional(),
	prerequisites: z.array(z.string()).optional(),
})

/**
 * Type-specific schemas for YAML parsing (without type field, added programmatically)
 */
export const modeMarketplaceItemSchema = baseMarketplaceItemSchema.extend({
	content: z.string().min(1), // YAML content for modes
})

export const mcpMarketplaceItemSchema = baseMarketplaceItemSchema.extend({
	url: z.string().url(), // Required url field
	content: z.union([z.string().min(1), z.array(mcpInstallationMethodSchema)]), // Single config or array of methods
	parameters: z.array(mcpParameterSchema).optional(),
	requiresPaidService: z.boolean().optional(),
})

export type McpMarketplaceItem = z.infer<typeof mcpMarketplaceItemSchema>

export const skillMarketplaceItemSchema = baseMarketplaceItemSchema.extend({
	repoUrl: z.string().url(),
	ref: z.string().min(1).optional().default("main"),
	skillPath: z.string().min(1),
	pluginRoot: z.string().optional(),
	sourceRepo: z.string().optional(),
	packName: z.string().optional(),
	license: z.string().optional(),
	version: z.string().optional(),
	triggers: z.array(z.string()).optional(),
	disableModelInvocation: z.boolean().optional(),
	hasReferences: z.boolean().optional(),
	hasScripts: z.boolean().optional(),
})

export type SkillMarketplaceItem = z.infer<typeof skillMarketplaceItemSchema>

/**
 * Unified marketplace item schema using discriminated union
 */
export const marketplaceItemSchema = z.discriminatedUnion("type", [
	// Mode marketplace item
	modeMarketplaceItemSchema.extend({
		type: z.literal("mode"),
	}),
	// MCP marketplace item
	mcpMarketplaceItemSchema.extend({
		type: z.literal("mcp"),
	}),
	// Skill marketplace item (reference to an external repository)
	skillMarketplaceItemSchema.extend({
		type: z.literal("skill"),
	}),
])

export type MarketplaceItem = z.infer<typeof marketplaceItemSchema>

/**
 * Compact catalog index generated from marketplace/sources.yaml, modes/, mcps/, and skills/.
 */
export const marketplaceCatalogSchema = z.object({
	version: z.literal(1),
	generatedAt: z.string(),
	items: z.array(marketplaceItemSchema),
})

export type MarketplaceCatalog = z.infer<typeof marketplaceCatalogSchema>

/**
 * Declarative registry of external Skill repositories and MCP registries (marketplace/sources.yaml).
 */
export const marketplaceSkillSourceSchema = z.object({
	repo: z.string().min(1),
	url: z.string().url(),
	branch: z.string().min(1).optional(),
	category: z.string().min(1).optional(),
	tags: z.array(z.string()).optional(),
	description: z.string().optional(),
	includePaths: z.array(z.string()).optional(),
	excludePaths: z.array(z.string()).optional(),
})

export type MarketplaceSkillSource = z.infer<typeof marketplaceSkillSourceSchema>

export const marketplaceMcpRegistrySchema = z.object({
	name: z.string().min(1),
	url: z.string().url(),
	description: z.string().optional(),
})

export type MarketplaceMcpRegistry = z.infer<typeof marketplaceMcpRegistrySchema>

export const marketplaceMcpRegistryServerSchema = z.object({
	id: z.string().min(1),
	registryName: z.string().min(1),
	name: z.string().min(1).optional(),
	author: z.string().min(1).optional(),
	url: z.string().url().optional(),
	tags: z.array(z.string()).optional(),
	requiresPaidService: z.boolean().optional(),
})

export type MarketplaceMcpRegistryServer = z.infer<typeof marketplaceMcpRegistryServerSchema>

export const marketplaceSourcesSchema = z.object({
	skillRepos: z.array(marketplaceSkillSourceSchema).default([]),
	mcpRegistries: z.array(marketplaceMcpRegistrySchema).optional(),
	mcpRegistryServers: z.array(marketplaceMcpRegistryServerSchema).optional(),
})

export type MarketplaceSources = z.infer<typeof marketplaceSourcesSchema>

/**
 * Lightweight preview of a skill discovered in a remote GitHub repo or local directory.
 */
export interface DiscoveredSkillPreview {
	id: string
	name: string
	description: string
	skillPath: string
	pluginRoot?: string
	tags?: string[]
	triggers?: string[]
	author?: string
	license?: string
	hasReferences?: boolean
	hasScripts?: boolean
}

/**
 * Installation options for marketplace items
 */
export const installMarketplaceItemOptionsSchema = z.object({
	target: z.enum(["global", "project"]).optional().default("project"),
	parameters: z.record(z.string(), z.any()).optional(),
})

export type InstallMarketplaceItemOptions = z.infer<typeof installMarketplaceItemOptionsSchema>

export interface MarketplaceInstalledMetadata {
	project: Record<string, { type: string }>
	global: Record<string, { type: string }>
}
