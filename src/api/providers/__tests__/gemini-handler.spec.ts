import { t } from "i18next"
import { FunctionCallingConfigMode } from "@google/genai"

const mockCaptureException = vi.fn()

vi.mock("@tumble-code/telemetry", () => ({
	TelemetryService: {
		instance: {
			captureException: (...args: unknown[]) => mockCaptureException(...args),
		},
	},
}))

import { GeminiHandler } from "../gemini"
import type { ApiHandlerOptions } from "@tumble-code/core/browser"

describe("GeminiHandler backend support", () => {
	beforeEach(() => {
		mockCaptureException.mockClear()
	})

	it("createMessage omits tools when none are provided and sends function declarations when provided", async () => {
		const handler = new GeminiHandler({ apiProvider: "gemini" } as ApiHandlerOptions)
		const stub = vi.fn().mockReturnValue((async function* () {})())
		handler["client"].models.generateContentStream = stub

		await handler.createMessage("instr", [] as any).next()
		expect(stub.mock.calls[0][0].config.tools).toBeUndefined()

		await handler
			.createMessage("instr", [] as any, {
				taskId: "t1",
				tools: [
					{
						type: "function",
						function: {
							name: "ping",
							description: "ping",
							parameters: { type: "object", properties: {} },
						},
					},
				],
			})
			.next()
		expect(stub.mock.calls[1][0].config.tools).toEqual([{ functionDeclarations: expect.any(Array) }])
	})

	it("completePrompt passes config overrides without tools", async () => {
		const handler = new GeminiHandler({ apiProvider: "gemini" } as ApiHandlerOptions)
		const stub = vi.fn().mockResolvedValue({ text: "ok" })
		handler["client"].models.generateContent = stub
		const res = await handler.completePrompt("hi")
		expect(res).toBe("ok")
		const promptConfig = stub.mock.calls[0][0].config
		expect(promptConfig.tools).toBeUndefined()
	})

	describe("error scenarios", () => {
		it("should handle grounding metadata extraction failure gracefully", async () => {
			const handler = new GeminiHandler({ apiProvider: "gemini" } as ApiHandlerOptions)

			const mockStream = async function* () {
				yield {
					candidates: [
						{
							groundingMetadata: {
								// Invalid structure - missing groundingChunks
							},
							content: { parts: [{ text: "test response" }] },
						},
					],
					usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
				}
			}

			const stub = vi.fn().mockReturnValue(mockStream())
			handler["client"].models.generateContentStream = stub

			const messages = []
			for await (const chunk of handler.createMessage("test", [] as any)) {
				messages.push(chunk)
			}

			// Should still return the main content without sources
			expect(messages.some((m) => m.type === "text" && m.text === "test response")).toBe(true)
			expect(messages.some((m) => m.type === "text" && m.text?.includes("Sources:"))).toBe(false)
		})

		it("should handle malformed grounding metadata", async () => {
			const handler = new GeminiHandler({ apiProvider: "gemini" } as ApiHandlerOptions)

			const mockStream = async function* () {
				yield {
					candidates: [
						{
							groundingMetadata: {
								groundingChunks: [
									{ web: null }, // Missing URI
									{ web: { uri: "https://example.com", title: "Example Site" } }, // Valid
									{}, // Missing web property entirely
								],
							},
							content: { parts: [{ text: "test response" }] },
						},
					],
					usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
				}
			}

			const stub = vi.fn().mockReturnValue(mockStream())
			handler["client"].models.generateContentStream = stub

			const messages = []
			for await (const chunk of handler.createMessage("test", [] as any)) {
				messages.push(chunk)
			}

			// Should have the text response
			const textMessage = messages.find((m) => m.type === "text")
			expect(textMessage).toBeDefined()
			if (textMessage && "text" in textMessage) {
				expect(textMessage.text).toBe("test response")
			}

			// Should have grounding chunk with only valid sources
			const groundingMessage = messages.find((m) => m.type === "grounding")
			expect(groundingMessage).toBeDefined()
			if (groundingMessage && "sources" in groundingMessage) {
				expect(groundingMessage.sources).toHaveLength(1)
				expect(groundingMessage.sources[0].url).toBe("https://example.com")
				expect(groundingMessage.sources[0].title).toBe("Example Site")
			}
		})

		it("should handle API errors when tools are enabled", async () => {
			const handler = new GeminiHandler({ apiProvider: "gemini" } as ApiHandlerOptions)

			const mockError = new Error("API rate limit exceeded")
			const stub = vi.fn().mockRejectedValue(mockError)
			handler["client"].models.generateContentStream = stub

			await expect(async () => {
				const generator = handler.createMessage("test", [] as any)
				await generator.next()
			}).rejects.toThrow(t("common:errors.gemini.generate_stream", { error: "API rate limit exceeded" }))
		})
	})

	describe("tool_choice", () => {
		const tool = (name: string) => ({
			type: "function" as const,
			function: { name, description: name, parameters: { type: "object", properties: {} } },
		})
		const testTools = ["read_file", "write_to_file", "execute_command"].map(tool)

		async function requestConfig(metadata: Record<string, unknown>) {
			const handler = new GeminiHandler({ apiProvider: "gemini" } as ApiHandlerOptions)
			const stub = vi.fn().mockReturnValue((async function* () {})())
			handler["client"].models.generateContentStream = stub
			await handler
				.createMessage("test", [] as any, { taskId: "test-task", tools: testTools, ...metadata })
				.next()
			return stub.mock.calls[0][0].config
		}

		// allowedFunctionNames is never passed on: Gemini answers 400 INVALID_ARGUMENT from 26 names
		// on and rejects earlier calls of tools missing from the list. Every declaration is sent.
		it.each([
			["no choice", {}, undefined],
			["no choice and a restriction list", { allowedFunctionNames: ["read_file"] }, undefined],
			[
				"auto and a restriction list",
				{ tool_choice: "auto", allowedFunctionNames: ["read_file"] },
				{ mode: FunctionCallingConfigMode.AUTO },
			],
			["none", { tool_choice: "none" }, { mode: FunctionCallingConfigMode.NONE }],
			["required", { tool_choice: "required" }, { mode: FunctionCallingConfigMode.ANY }],
			[
				"a named tool that is declared",
				{ tool_choice: { type: "function", function: { name: "read_file" } } },
				{ mode: FunctionCallingConfigMode.ANY, allowedFunctionNames: ["read_file"] },
			],
			[
				"a named tool that is not declared",
				{ tool_choice: { type: "function", function: { name: "missing" } } },
				{ mode: FunctionCallingConfigMode.AUTO },
			],
			["an unknown value", { tool_choice: "sometimes" }, { mode: FunctionCallingConfigMode.AUTO }],
		])("%s", async (_label, metadata, functionCallingConfig) => {
			const config = await requestConfig(metadata)
			expect(config.tools[0].functionDeclarations).toHaveLength(3)
			expect(config.toolConfig?.functionCallingConfig).toEqual(functionCallingConfig)
		})
	})

	describe("Gemini schema compatibility", () => {
		it("should strip broad JSON Schema metadata from function declarations", async () => {
			const options = {
				apiProvider: "gemini",
			} as ApiHandlerOptions
			const handler = new GeminiHandler(options)
			const stub = vi.fn().mockReturnValue((async function* () {})())
			handler["client"].models.generateContentStream = stub

			await handler
				.createMessage("test", [] as any, {
					taskId: "test-task",
					tools: [
						{
							type: "function",
							function: {
								name: "mcp_tool",
								description: "MCP tool",
								parameters: {
									$schema: "https://json-schema.org/draft/2020-12/schema",
									type: "object",
									additionalProperties: false,
									default: {},
									properties: {
										query: {
											type: "string",
											default: "",
										},
										options: {
											type: "object",
											additionalProperties: true,
											properties: {
												limit: { type: "integer", default: 10 },
											},
										},
									},
								},
							},
						},
					],
				})
				.next()

			const schema = stub.mock.calls[0][0].config.tools[0].functionDeclarations[0].parametersJsonSchema
			expect(JSON.stringify(schema)).not.toContain("additionalProperties")
			expect(JSON.stringify(schema)).not.toContain('"default"')
			expect(JSON.stringify(schema)).not.toContain("$schema")
			expect(schema).toEqual({
				type: "object",
				properties: {
					query: { type: "string" },
					options: {
						type: "object",
						properties: {
							limit: { type: "integer" },
						},
					},
				},
			})
		})

		it("should collapse composition and type arrays in function declaration schemas", async () => {
			const options = {
				apiProvider: "gemini",
			} as ApiHandlerOptions
			const handler = new GeminiHandler(options)
			const stub = vi.fn().mockReturnValue((async function* () {})())
			handler["client"].models.generateContentStream = stub

			await handler
				.createMessage("test", [] as any, {
					taskId: "test-task",
					tools: [
						{
							type: "function",
							function: {
								name: "union_tool",
								description: "Union tool",
								parameters: {
									type: "object",
									properties: {
										value: {
											anyOf: [{ type: "string", description: "A value" }, { type: "null" }],
										},
										mode: {
											type: ["string", "null"],
											enum: ["fast", "safe", null],
										},
										config: {
											allOf: [
												{ type: "object", properties: { enabled: { type: "boolean" } } },
												{ description: "Config object" },
											],
										},
									},
								},
							},
						},
					],
				})
				.next()

			const schema = stub.mock.calls[0][0].config.tools[0].functionDeclarations[0].parametersJsonSchema
			expect(JSON.stringify(schema)).not.toContain("anyOf")
			expect(JSON.stringify(schema)).not.toContain("oneOf")
			expect(JSON.stringify(schema)).not.toContain("allOf")
			expect(Array.isArray(schema.properties.mode.type)).toBe(false)
			expect(schema).toEqual({
				type: "object",
				properties: {
					value: { type: "string", description: "A value", nullable: true },
					mode: { type: "string", enum: ["fast", "safe", null], nullable: true },
					config: {
						type: "object",
						properties: { enabled: { type: "boolean" } },
						description: "Config object",
					},
				},
			})
		})

		it("should deep-merge allOf fragments instead of overwriting earlier properties", async () => {
			const options = { apiProvider: "gemini" } as ApiHandlerOptions
			const handler = new GeminiHandler(options)
			const stub = vi.fn().mockReturnValue((async function* () {})())
			handler["client"].models.generateContentStream = stub

			await handler
				.createMessage("test", [] as any, {
					taskId: "test-task",
					tools: [
						{
							type: "function",
							function: {
								name: "multi_allof_tool",
								description: "Tool with multi-fragment allOf",
								parameters: {
									allOf: [
										{
											type: "object",
											properties: { a: { type: "string" } },
											required: ["a"],
										},
										{
											type: "object",
											properties: { b: { type: "integer" } },
											required: ["b"],
										},
									],
								},
							},
						},
					],
				})
				.next()

			const schema = stub.mock.calls[0][0].config.tools[0].functionDeclarations[0].parametersJsonSchema
			// Both property blocks must survive the merge — previously `b` overwrote `a`
			expect(schema.properties).toEqual({
				a: { type: "string" },
				b: { type: "integer" },
			})
			expect(schema.required).toEqual(expect.arrayContaining(["a", "b"]))
		})

		it("should resolve $ref entries before dropping $defs", async () => {
			const options = { apiProvider: "gemini" } as ApiHandlerOptions
			const handler = new GeminiHandler(options)
			const stub = vi.fn().mockReturnValue((async function* () {})())
			handler["client"].models.generateContentStream = stub

			await handler
				.createMessage("test", [] as any, {
					taskId: "test-task",
					tools: [
						{
							type: "function",
							function: {
								name: "ref_tool",
								description: "Tool with $ref",
								parameters: {
									type: "object",
									$defs: {
										Config: {
											type: "object",
											properties: { timeout: { type: "integer" } },
											required: ["timeout"],
										},
									},
									properties: {
										cfg: { $ref: "#/$defs/Config" },
										name: { type: "string" },
									},
									required: ["cfg", "name"],
								},
							},
						},
					],
				})
				.next()

			const schema = stub.mock.calls[0][0].config.tools[0].functionDeclarations[0].parametersJsonSchema
			// $defs must be gone, $ref must be inlined
			expect(JSON.stringify(schema)).not.toContain("$defs")
			expect(JSON.stringify(schema)).not.toContain("$ref")
			expect(schema.properties.cfg).toEqual({
				type: "object",
				properties: { timeout: { type: "integer" } },
				required: ["timeout"],
			})
			expect(schema.properties.name).toEqual({ type: "string" })
		})

		it("should preserve top-level properties and required entries when allOf is also present", async () => {
			const options = { apiProvider: "gemini" } as ApiHandlerOptions
			const handler = new GeminiHandler(options)
			const stub = vi.fn().mockReturnValue((async function* () {})())
			handler["client"].models.generateContentStream = stub

			await handler
				.createMessage("test", [] as any, {
					taskId: "test-task",
					tools: [
						{
							type: "function",
							function: {
								name: "mixed_allof_tool",
								description: "Tool with top-level and allOf schema fragments",
								parameters: {
									type: "object",
									properties: { a: { type: "string" } },
									required: ["a"],
									allOf: [
										{
											type: "object",
											properties: { b: { type: "integer" } },
											required: ["b"],
										},
									],
								},
							},
						},
					],
				})
				.next()

			const schema = stub.mock.calls[0][0].config.tools[0].functionDeclarations[0].parametersJsonSchema
			expect(schema.properties).toEqual({
				a: { type: "string" },
				b: { type: "integer" },
			})
			expect(schema.required).toEqual(expect.arrayContaining(["a", "b"]))
		})

		it("should stop recursive $ref expansion before the sanitized schema becomes cyclic", async () => {
			const options = { apiProvider: "gemini" } as ApiHandlerOptions
			const handler = new GeminiHandler(options)
			const stub = vi.fn().mockReturnValue((async function* () {})())
			handler["client"].models.generateContentStream = stub

			await handler
				.createMessage("test", [] as any, {
					taskId: "test-task",
					tools: [
						{
							type: "function",
							function: {
								name: "recursive_ref_tool",
								description: "Tool with recursive $ref",
								parameters: {
									type: "object",
									$defs: {
										Node: {
											type: "object",
											properties: {
												value: { type: "string" },
												next: { $ref: "#/$defs/Node" },
											},
											required: ["value"],
										},
									},
									properties: {
										root: { $ref: "#/$defs/Node" },
									},
									required: ["root"],
								},
							},
						},
					],
				})
				.next()

			const schema = stub.mock.calls[0][0].config.tools[0].functionDeclarations[0].parametersJsonSchema
			expect(() => JSON.stringify(schema)).not.toThrow()
			expect(JSON.stringify(schema)).not.toContain("$ref")
			expect(schema.properties.root).toEqual({
				type: "object",
				properties: {
					value: { type: "string" },
					next: {},
				},
				required: ["value"],
			})
		})

		it("should strip expanded JSON Schema compatibility keys while preserving matching property names", async () => {
			const handler = new GeminiHandler({ apiProvider: "gemini" } as ApiHandlerOptions)
			const stub = vi.fn().mockReturnValue((async function* () {})())
			handler["client"].models.generateContentStream = stub

			await handler
				.createMessage("test", [] as any, {
					taskId: "test-task",
					tools: [
						{
							type: "function",
							function: {
								name: "extended_schema_tool",
								description: "Tool with JSON Schema Draft 2020-12 keywords",
								parameters: {
									type: "object",
									const: "x",
									examples: [{}],
									$comment: "note",
									exclusiveMinimum: 0,
									exclusiveMaximum: 10,
									patternProperties: { "^x-": { type: "string" } },
									propertyNames: { type: "string" },
									if: { properties: { kind: { const: "a" } } },
									then: { required: ["a"] },
									else: { required: ["b"] },
									unevaluatedProperties: false,
									properties: {
										const: { type: "string", const: "v" },
										examples: { type: "array", examples: [["a"]] },
										$comment: { type: "string" },
										exclusiveMinimum: { type: "number" },
										exclusiveMaximum: { type: "number" },
										patternProperties: { type: "object" },
										propertyNames: { type: "string" },
										if: { type: "string" },
										then: { type: "string" },
										else: { type: "string" },
										unevaluatedProperties: { type: "boolean" },
									},
								},
							},
						},
					],
				})
				.next()

			const schema = stub.mock.calls[0][0].config.tools[0].functionDeclarations[0].parametersJsonSchema
			expect(schema).toEqual({
				type: "object",
				properties: {
					const: { type: "string" },
					examples: { type: "array" },
					$comment: { type: "string" },
					exclusiveMinimum: { type: "number" },
					exclusiveMaximum: { type: "number" },
					patternProperties: { type: "object" },
					propertyNames: { type: "string" },
					if: { type: "string" },
					then: { type: "string" },
					else: { type: "string" },
					unevaluatedProperties: { type: "boolean" },
				},
			})
		})

		it("should preserve parameter names that collide with stripped schema keywords", async () => {
			const options = { apiProvider: "gemini" } as ApiHandlerOptions
			const handler = new GeminiHandler(options)
			const stub = vi.fn().mockReturnValue((async function* () {})())
			handler["client"].models.generateContentStream = stub

			await handler
				.createMessage("test", [] as any, {
					taskId: "test-task",
					tools: [
						{
							type: "function",
							function: {
								name: "keyword_param_tool",
								description: "Tool whose parameter names match JSON Schema keywords",
								parameters: {
									type: "object",
									properties: {
										default: { type: "string" },
										additionalProperties: { type: "boolean" },
										$schema: { type: "string" },
										normal: { type: "integer" },
									},
									required: ["default", "additionalProperties"],
								},
							},
						},
					],
				})
				.next()

			const schema = stub.mock.calls[0][0].config.tools[0].functionDeclarations[0].parametersJsonSchema
			expect(schema.properties).toEqual({
				default: { type: "string" },
				additionalProperties: { type: "boolean" },
				$schema: { type: "string" },
				normal: { type: "integer" },
			})
			expect(schema.required).toEqual(expect.arrayContaining(["default", "additionalProperties"]))
		})
	})

	it("clears previous turn thought signatures and response id when the next turn fails", async () => {
		const handler = new GeminiHandler({
			apiProvider: "gemini",
			apiModelId: "gemini-3.1-pro-preview",
		} as ApiHandlerOptions)
		handler["client"].models.generateContentStream = vi
			.fn()
			.mockResolvedValueOnce({
				async *[Symbol.asyncIterator]() {
					yield {
						responseId: "resp_turn1",
						candidates: [
							{
								finishReason: "STOP",
								content: { parts: [{ text: "ok", thoughtSignature: "sig_1" }] },
							},
						],
					}
				},
			})
			.mockRejectedValueOnce(new Error("boom"))

		for await (const _chunk of handler.createMessage("sys", [] as any)) {
			// drain turn 1
		}
		expect(handler.getResponseId()).toBe("resp_turn1")
		expect(handler.getThoughtSignatures()).toEqual([{ type: "thoughtSignature", thoughtSignature: "sig_1" }])

		await expect(handler.createMessage("sys", [] as any).next()).rejects.toThrow()
		expect(handler.getResponseId()).toBeUndefined()
		expect(handler.getThoughtSignatures()).toEqual([])
	})
})
