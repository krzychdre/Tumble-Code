import type { ProviderState } from "../webview/ProviderStateBuilder"

/**
 * Resolve the current provider-profile ID from provider state.
 *
 * The single implementation of what used to exist four times
 * (ApiRequestBuilder, TaskApiLoop wrapper, Task forwarder, and a private
 * copy in TaskContextManager) - see ai_plans/archive/2026-09/2026-09-28_d3-remove-task-forwarders.md.
 *
 * Only the two fields it reads are required, so callers (and specs) can pass
 * a partial state.
 */
export function getCurrentProfileId(
	state: Pick<ProviderState, "listApiConfigMeta" | "currentApiConfigName"> | undefined,
): string {
	return state?.listApiConfigMeta?.find((profile) => profile.name === state?.currentApiConfigName)?.id ?? "default"
}
