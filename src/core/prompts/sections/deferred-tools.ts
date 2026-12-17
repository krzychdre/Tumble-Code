import { McpHub } from "../../../services/mcp/McpHub"
import { applyDeferralStrategy, formatDeferredCatalog } from "../../task/deferred-tools"
import { getMcpServerTools } from "../tools/native-tools"

/**
 * Build the "Deferred tools" prompt section.
 *
 * Returns an empty string unless at least one MCP tool would be deferred.
 *
 * This deliberately mirrors the deferral pass run inside
 * `buildNativeToolsArrayWithRestrictions` so the catalog the model sees in
 * the prompt matches the names actually withheld from the `tools` array.
 */
export function getDeferredToolsSection(options: {
	mcpHub?: McpHub
	/** Per-mode MCP server allowlist; when set, only these servers' tools appear in the catalog. */
	allowedMcpServers?: string[]
	materializedDeferredTools?: ReadonlySet<string>
}): string {
	const mcpTools = getMcpServerTools(options.mcpHub, options.allowedMcpServers)

	if (mcpTools.length === 0) {
		return ""
	}

	const result = applyDeferralStrategy({
		nativeTools: [],
		mcpTools,
		materializedDeferredTools: options.materializedDeferredTools ?? new Set<string>(),
	})

	return formatDeferredCatalog(result.catalog)
}
