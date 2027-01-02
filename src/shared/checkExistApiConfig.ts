import { SECRET_STATE_KEYS, ProviderSettings } from "@tumble-code/types"

export function checkExistKey(config: ProviderSettings | undefined) {
	if (!config) {
		return false
	}

	// Special case for fake-ai and openai-codex providers which don't need any configuration.
	if (config.apiProvider && ["fake-ai", "openai-codex"].includes(config.apiProvider)) {
		return true
	}

	const isConfigured = (value: unknown) => value !== undefined && value !== ""

	// Check all secret keys from the centralized SECRET_STATE_KEYS array.
	const hasSecretKey = SECRET_STATE_KEYS.some((key) => isConfigured(config[key as keyof ProviderSettings]))

	// Check additional non-secret configuration properties
	const hasOtherConfig = [
		config.awsRegion,
		config.vertexProjectId,
		config.ollamaModelId,
		config.lmStudioModelId,
		config.vsCodeLmModelSelector,
	].some(isConfigured)

	return hasSecretKey || hasOtherConfig
}
