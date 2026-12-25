// npx vitest run src/api/transform/__tests__/gemini-format.spec.ts

import { Anthropic } from "@anthropic-ai/sdk"

import { convertAnthropicMessageToGemini, mergeConsecutiveGeminiContents } from "../gemini-format"

describe("convertAnthropicMessageToGemini", () => {
	it("should convert a simple text message", () => {
		const anthropicMessage: Anthropic.Messages.MessageParam = {
			role: "user",
			content: "Hello, world!",
		}

		const result = convertAnthropicMessageToGemini(anthropicMessage)

		expect(result).toEqual([
			{
				role: "user",
				parts: [{ text: "Hello, world!" }],
			},
		])
	})

	it("should convert assistant role to model role", () => {
		const anthropicMessage: Anthropic.Messages.MessageParam = {
			role: "assistant",
			content: "I'm an assistant",
		}

		const result = convertAnthropicMessageToGemini(anthropicMessage)

		expect(result).toEqual([
			{
				role: "model",
				parts: [{ text: "I'm an assistant" }],
			},
		])
	})

	it("should convert a message with text blocks", () => {
		const anthropicMessage: Anthropic.Messages.MessageParam = {
			role: "user",
			content: [
				{ type: "text", text: "First paragraph" },
				{ type: "text", text: "Second paragraph" },
			],
		}

		const result = convertAnthropicMessageToGemini(anthropicMessage)

		expect(result).toEqual([
			{
				role: "user",
				parts: [{ text: "First paragraph" }, { text: "Second paragraph" }],
			},
		])
	})

	it("should convert a message with an image", () => {
		const anthropicMessage: Anthropic.Messages.MessageParam = {
			role: "user",
			content: [
				{ type: "text", text: "Check out this image:" },
				{
					type: "image",
					source: {
						type: "base64",
						media_type: "image/jpeg",
						data: "base64encodeddata",
					},
				},
			],
		}

		const result = convertAnthropicMessageToGemini(anthropicMessage)

		expect(result).toEqual([
			{
				role: "user",
				parts: [
					{ text: "Check out this image:" },
					{
						inlineData: {
							data: "base64encodeddata",
							mimeType: "image/jpeg",
						},
					},
				],
			},
		])
	})

	it("should throw an error for unsupported image source type", () => {
		const anthropicMessage: Anthropic.Messages.MessageParam = {
			role: "user",
			content: [
				{
					type: "image",
					source: {
						type: "url", // Not supported
						url: "https://example.com/image.jpg",
					} as any,
				},
			],
		}

		expect(() => convertAnthropicMessageToGemini(anthropicMessage)).toThrow("Unsupported image source type")
	})

	it("should convert a message with tool use", () => {
		const anthropicMessage: Anthropic.Messages.MessageParam = {
			role: "assistant",
			content: [
				{ type: "text", text: "Let me calculate that for you." },
				{
					type: "tool_use",
					id: "calc-123",
					name: "calculator",
					input: { operation: "add", numbers: [2, 3] },
				},
			],
		}

		const result = convertAnthropicMessageToGemini(anthropicMessage)

		expect(result).toEqual([
			{
				role: "model",
				parts: [
					{ text: "Let me calculate that for you." },
					{
						functionCall: {
							name: "calculator",
							args: { operation: "add", numbers: [2, 3] },
						},
						thoughtSignature: "skip_thought_signature_validator",
					},
				],
			},
		])
	})

	it("sends each thought signature back on the part it came on, never on a sibling call", () => {
		const result = convertAnthropicMessageToGemini({
			role: "assistant",
			content: [
				{ type: "text", text: "Checking both." },
				{ type: "tool_use", id: "toolA-0", name: "toolA", input: { a: 1 } },
				{ type: "tool_use", id: "toolB-1", name: "toolB", input: { b: 2 } },
				{ type: "thoughtSignature", thoughtSignature: "sig-text" },
				{ type: "thoughtSignature", thoughtSignature: "sig-call", toolUseId: "toolA-0" },
			] as any,
		})

		expect(result[0].parts).toEqual([
			{ text: "Checking both.", thoughtSignature: "sig-text" },
			{ functionCall: { name: "toolA", args: { a: 1 } }, thoughtSignature: "sig-call" },
			{ functionCall: { name: "toolB", args: { b: 2 } } },
		])
	})

	it.each([
		[
			"older history kept the first call's signature on the message",
			[{ type: "thoughtSignature", thoughtSignature: "sig-123" }],
			"sig-123",
		],
		["history from another model has no signature", [], "skip_thought_signature_validator"],
	])("signs only the first of parallel calls when %s", (_case, signatureBlocks, firstSignature) => {
		const result = convertAnthropicMessageToGemini({
			role: "assistant",
			content: [
				...signatureBlocks,
				{ type: "tool_use", id: "call-1", name: "toolA", input: { a: 1 } },
				{ type: "tool_use", id: "call-2", name: "toolB", input: { b: 2 } },
			] as any,
		})

		expect(result[0].parts).toEqual([
			{ functionCall: { name: "toolA", args: { a: 1 } }, thoughtSignature: firstSignature },
			{ functionCall: { name: "toolB", args: { b: 2 } } },
		])
	})

	it("should convert a message with tool result as string", () => {
		const toolIdToName = new Map<string, string>()
		toolIdToName.set("calculator-123", "calculator")

		const anthropicMessage: Anthropic.Messages.MessageParam = {
			role: "user",
			content: [
				{ type: "text", text: "Here's the result:" },
				{
					type: "tool_result",
					tool_use_id: "calculator-123",
					content: "The result is 5",
				},
			],
		}

		const result = convertAnthropicMessageToGemini(anthropicMessage, { toolIdToName })

		expect(result).toEqual([
			{
				role: "user",
				parts: [
					{ text: "Here's the result:" },
					{
						functionResponse: {
							name: "calculator",
							response: {
								name: "calculator",
								content: "The result is 5",
							},
						},
					},
				],
			},
		])
	})

	it("should handle empty tool result content", () => {
		const anthropicMessage: Anthropic.Messages.MessageParam = {
			role: "user",
			content: [
				{
					type: "tool_result",
					tool_use_id: "calculator-123",
					content: null as any, // Empty content
				},
			],
		}

		const result = convertAnthropicMessageToGemini(anthropicMessage)

		// Should skip null/undefined tool result
		expect(result).toEqual([])
	})

	it.each([
		["empty string", ""],
		["empty array", []],
	])("preserves functionResponse for %s tool_result content", (_label, content) => {
		const toolIdToName = new Map([["calc-1", "calculator"]])
		const result = convertAnthropicMessageToGemini(
			{
				role: "user",
				content: [{ type: "tool_result", tool_use_id: "calc-1", content }],
			},
			{ toolIdToName },
		)

		expect(result).toEqual([
			{
				role: "user",
				parts: [
					{
						functionResponse: {
							name: "calculator",
							response: { name: "calculator", content: "" },
						},
					},
				],
			},
		])
	})

	it.each([
		["empty string", ""],
		["empty array", []],
	])("still requires toolName for %s tool_result content", (_label, content) => {
		expect(() =>
			convertAnthropicMessageToGemini({
				role: "user",
				content: [{ type: "tool_result", tool_use_id: "missing-id", content }],
			}),
		).toThrow('Unable to find tool name for tool_use_id "missing-id"')
	})

	it("defaults tool_use args to empty object when input is undefined", () => {
		const result = convertAnthropicMessageToGemini({
			role: "assistant",
			content: [{ type: "tool_use", id: "t-1", name: "ping", input: undefined as any }],
		})

		expect(result[0].parts).toEqual([
			{
				functionCall: { name: "ping", args: {} },
				thoughtSignature: "skip_thought_signature_validator",
			},
		])
	})

	it("round-trips native function call ids when listed in nativeToolCallIds", () => {
		const toolIdToName = new Map([
			["native-1", "read_file"],
			["synthetic-0", "list_files"],
		])
		const nativeToolCallIds = new Set(["native-1"])

		const assistant = convertAnthropicMessageToGemini(
			{
				role: "assistant",
				content: [
					{ type: "tool_use", id: "native-1", name: "read_file", input: { path: "a.ts" } },
					{ type: "tool_use", id: "synthetic-0", name: "list_files", input: {} },
				],
			},
			{ toolIdToName, nativeToolCallIds },
		)
		expect(assistant[0].parts![0].functionCall).toEqual({
			id: "native-1",
			name: "read_file",
			args: { path: "a.ts" },
		})
		expect(assistant[0].parts![1].functionCall).toEqual({
			name: "list_files",
			args: {},
		})

		const user = convertAnthropicMessageToGemini(
			{
				role: "user",
				content: [
					{ type: "tool_result", tool_use_id: "native-1", content: "ok" },
					{ type: "tool_result", tool_use_id: "synthetic-0", content: "files" },
				],
			},
			{ toolIdToName, nativeToolCallIds },
		)
		expect(user[0].parts).toEqual([
			{
				functionResponse: {
					id: "native-1",
					name: "read_file",
					response: { name: "read_file", content: "ok" },
				},
			},
			{
				functionResponse: {
					name: "list_files",
					response: { name: "list_files", content: "files" },
				},
			},
		])
	})

	it("should convert a message with tool result as array with text only", () => {
		const toolIdToName = new Map<string, string>()
		toolIdToName.set("search-123", "search")

		const anthropicMessage: Anthropic.Messages.MessageParam = {
			role: "user",
			content: [
				{
					type: "tool_result",
					tool_use_id: "search-123",
					content: [
						{ type: "text", text: "First result" },
						{ type: "text", text: "Second result" },
					],
				},
			],
		}

		const result = convertAnthropicMessageToGemini(anthropicMessage, { toolIdToName })

		expect(result).toEqual([
			{
				role: "user",
				parts: [
					{
						functionResponse: {
							name: "search",
							response: {
								name: "search",
								content: "First result\n\nSecond result",
							},
						},
					},
				],
			},
		])
	})

	it("should convert a message with tool result as array with text and images", () => {
		const toolIdToName = new Map<string, string>()
		toolIdToName.set("search-123", "search")

		const anthropicMessage: Anthropic.Messages.MessageParam = {
			role: "user",
			content: [
				{
					type: "tool_result",
					tool_use_id: "search-123",
					content: [
						{ type: "text", text: "Search results:" },
						{
							type: "image",
							source: {
								type: "base64",
								media_type: "image/png",
								data: "image1data",
							},
						},
						{
							type: "image",
							source: {
								type: "base64",
								media_type: "image/jpeg",
								data: "image2data",
							},
						},
					],
				},
			],
		}

		const result = convertAnthropicMessageToGemini(anthropicMessage, { toolIdToName })

		expect(result).toEqual([
			{
				role: "user",
				parts: [
					{
						functionResponse: {
							name: "search",
							response: {
								name: "search",
								content: "Search results:\n\n(See next part for image)",
							},
						},
					},
					{
						inlineData: {
							data: "image1data",
							mimeType: "image/png",
						},
					},
					{
						inlineData: {
							data: "image2data",
							mimeType: "image/jpeg",
						},
					},
				],
			},
		])
	})

	it("should convert a message with tool result containing only images", () => {
		const toolIdToName = new Map<string, string>()
		toolIdToName.set("imagesearch-123", "imagesearch")

		const anthropicMessage: Anthropic.Messages.MessageParam = {
			role: "user",
			content: [
				{
					type: "tool_result",
					tool_use_id: "imagesearch-123",
					content: [
						{
							type: "image",
							source: {
								type: "base64",
								media_type: "image/png",
								data: "onlyimagedata",
							},
						},
					],
				},
			],
		}

		const result = convertAnthropicMessageToGemini(anthropicMessage, { toolIdToName })

		expect(result).toEqual([
			{
				role: "user",
				parts: [
					{
						functionResponse: {
							name: "imagesearch",
							response: {
								name: "imagesearch",
								content: "\n\n(See next part for image)",
							},
						},
					},
					{
						inlineData: {
							data: "onlyimagedata",
							mimeType: "image/png",
						},
					},
				],
			},
		])
	})

	it("should handle tool names with hyphens using toolIdToName map", () => {
		const toolIdToName = new Map<string, string>()
		toolIdToName.set("search-files-123", "search-files")

		const anthropicMessage: Anthropic.Messages.MessageParam = {
			role: "user",
			content: [
				{
					type: "tool_result",
					tool_use_id: "search-files-123",
					content: "found files",
				},
			],
		}

		const result = convertAnthropicMessageToGemini(anthropicMessage, { toolIdToName })

		expect(result).toEqual([
			{
				role: "user",
				parts: [
					{
						functionResponse: {
							name: "search-files",
							response: {
								name: "search-files",
								content: "found files",
							},
						},
					},
				],
			},
		])
	})

	it("should throw error when toolIdToName map is not provided", () => {
		const anthropicMessage: Anthropic.Messages.MessageParam = {
			role: "user",
			content: [
				{
					type: "tool_result",
					tool_use_id: "calculator-123",
					content: "result is 5",
				},
			],
		}

		expect(() => convertAnthropicMessageToGemini(anthropicMessage)).toThrow(
			'Unable to find tool name for tool_use_id "calculator-123"',
		)
	})

	it("should throw error when tool_use_id is not in the map", () => {
		const toolIdToName = new Map<string, string>()
		toolIdToName.set("other-tool-456", "other-tool")

		const anthropicMessage: Anthropic.Messages.MessageParam = {
			role: "user",
			content: [
				{
					type: "tool_result",
					tool_use_id: "calculator-123",
					content: "result is 5",
				},
			],
		}

		expect(() => convertAnthropicMessageToGemini(anthropicMessage, { toolIdToName })).toThrow(
			'Unable to find tool name for tool_use_id "calculator-123"',
		)
	})

	it("should skip unsupported content block types", () => {
		const anthropicMessage: Anthropic.Messages.MessageParam = {
			role: "user",
			content: [
				{
					type: "unknown_type", // Unsupported type
					data: "some data",
				} as any,
				{ type: "text", text: "Valid content" },
			],
		}

		const result = convertAnthropicMessageToGemini(anthropicMessage)

		expect(result).toEqual([
			{
				role: "user",
				parts: [{ text: "Valid content" }],
			},
		])
	})

	it("should skip reasoning content blocks", () => {
		const anthropicMessage: Anthropic.Messages.MessageParam = {
			role: "assistant",
			content: [
				{
					type: "reasoning" as any,
					text: "Let me think about this...",
				},
				{ type: "text", text: "Here's my answer" },
			],
		}

		const result = convertAnthropicMessageToGemini(anthropicMessage)

		expect(result).toEqual([
			{
				role: "model",
				parts: [{ text: "Here's my answer" }],
			},
		])
	})
})

describe("mergeConsecutiveGeminiContents", () => {
	it("merges consecutive entries with the same role by concatenating parts without mutating input", () => {
		const first = { role: "user", parts: [{ text: "a" }] }
		const second = { role: "user", parts: [{ text: "b" }] }
		const third = { role: "model", parts: [{ text: "c" }] }
		const fourth = { role: "model", parts: [{ text: "d" }] }

		const merged = mergeConsecutiveGeminiContents([first, second, third, fourth])

		expect(merged).toEqual([
			{ role: "user", parts: [{ text: "a" }, { text: "b" }] },
			{ role: "model", parts: [{ text: "c" }, { text: "d" }] },
		])
		expect(first.parts).toEqual([{ text: "a" }])
		expect(third.parts).toEqual([{ text: "c" }])
	})

	it("returns an empty array for empty input", () => {
		expect(mergeConsecutiveGeminiContents([])).toEqual([])
	})
})
