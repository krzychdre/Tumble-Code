import { describe, expect, it } from "vitest"

import {
	BEDROCK_INFERENCE_PROFILES,
	BEDROCK_REGIONS,
	openAiNativeModels,
	openRouterDefaultModelInfo,
	qwenCodeModels,
} from "../index.js"
import { claudeModels } from "../providers/claude.js"

describe("model catalog alignment", () => {
	it("BEDROCK_REGIONS includes every region referenced in BEDROCK_INFERENCE_PROFILES", () => {
		const listed = new Set(BEDROCK_REGIONS.map((region) => region.value))
		const referenced = new Set<string>()
		for (const profile of Object.values(BEDROCK_INFERENCE_PROFILES)) {
			for (const region of profile?.inRegion ?? []) {
				referenced.add(region)
			}
			for (const regions of Object.values(profile?.geo ?? {})) {
				for (const region of regions ?? []) {
					referenced.add(region)
				}
			}
		}
		const missing = [...referenced].filter((region) => !listed.has(region)).sort()
		expect(missing).toEqual([])
	})

	it("openRouterDefaultModelInfo reasoningEffort matches claudeModels['opus-5-5']", () => {
		expect(openRouterDefaultModelInfo.reasoningEffort).toBe(claudeModels["opus-5-5"].reasoningEffort)
	})

	it.each(["gpt-5.5-pro", "gpt-5.2-pro"] as const)(
		"%s uses apply_patch instead of apply_diff/write_to_file",
		(id) => {
			expect(openAiNativeModels[id].includedTools).toEqual(["apply_patch"])
			expect(openAiNativeModels[id].excludedTools).toEqual(["apply_diff", "write_to_file"])
		},
	)

	it.each([
		"deepseek-v4-pro",
		"deepseek-v4.1-flash",
		"glm-5.4",
		"glm-5.3",
		"kimi-k2.7-code",
		"MiniMax-M2.5",
	] as const)("qwen-code %s preserves reasoning across turns", (id) => {
		expect(qwenCodeModels[id].preserveReasoning).toBe(true)
	})
})
