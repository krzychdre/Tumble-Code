import { CONTROL_REQUEST_TIMEOUT_MS } from "../../api/providers/utils/timeout-config"
import { CHATGPT_PLAN_API_BASE_URL } from "./oauth"

/** The model ids the signed-in ChatGPT account may use and that are meant for a picker. */
export async function fetchChatGptPlanModelIds(accessToken: string): Promise<string[]> {
	const response = await fetch(`${CHATGPT_PLAN_API_BASE_URL}/models`, {
		headers: { Authorization: `Bearer ${accessToken}` },
		signal: AbortSignal.timeout(CONTROL_REQUEST_TIMEOUT_MS),
	})
	if (!response.ok) {
		throw new Error(`Listing the ChatGPT plan models failed: ${response.status} ${await response.text()}`)
	}
	const { models } = (await response.json()) as { models: Array<{ slug: string; visibility: string }> }
	return models.filter((model) => model.visibility === "list").map((model) => model.slug)
}
