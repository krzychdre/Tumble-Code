import type { Anthropic } from "@anthropic-ai/sdk"

import { toResponsesApiInput } from "../request"

describe("toResponsesApiInput", () => {
	it("preserves images inside tool_result content in a follow-up user message", () => {
		const messages: Anthropic.Messages.MessageParam[] = [
			{
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "call_1",
						content: [
							{ type: "text", text: "Screenshot:" },
							{
								type: "image",
								source: { type: "base64", media_type: "image/png", data: "img1" },
							},
						],
					},
					{
						type: "tool_result",
						tool_use_id: "call_2",
						content: [
							{
								type: "image",
								source: { type: "url", url: "https://example.com/img2.png" } as any,
							},
						],
					},
				],
			},
		]

		expect(toResponsesApiInput(messages)).toEqual([
			{
				type: "function_call_output",
				call_id: "call_1",
				output: "Screenshot:\n(see following user message for image)",
			},
			{
				type: "function_call_output",
				call_id: "call_2",
				output: "(see following user message for image)",
			},
			{
				role: "user",
				content: [
					{ type: "input_image", image_url: "data:image/png;base64,img1" },
					{ type: "input_image", image_url: "https://example.com/img2.png" },
				],
			},
		])
	})

	it("keeps text-only tool_result array joining unchanged when no images are present", () => {
		const messages: Anthropic.Messages.MessageParam[] = [
			{
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "call_1",
						content: [
							{ type: "text", text: "part one" },
							{ type: "text", text: "part two" },
						],
					},
				],
			},
		]

		expect(toResponsesApiInput(messages)).toEqual([
			{
				type: "function_call_output",
				call_id: "call_1",
				output: "part onepart two",
			},
		])
	})
})
