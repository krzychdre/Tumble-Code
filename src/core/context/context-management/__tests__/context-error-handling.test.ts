import { APIError } from "openai"

import { checkContextWindowExceededError } from "../context-error-handling"

describe("checkContextWindowExceededError", () => {
	describe("OpenAI errors", () => {
		it("should detect real OpenAI APIError with status 400 and code context_length_exceeded", () => {
			const error = Object.create(APIError.prototype)
			Object.assign(error, {
				status: 400,
				code: "context_length_exceeded",
				message: "This model's maximum context length is 4096 tokens",
				error: {
					message: "This model's maximum context length is 4096 tokens",
					type: "invalid_request_error",
					param: null,
					code: "context_length_exceeded",
				},
			})

			expect(checkContextWindowExceededError(error)).toBe(true)
		})

		it("should detect OpenAI APIError when code is null and message matches", () => {
			const error = Object.create(APIError.prototype)
			Object.assign(error, {
				status: 400,
				code: null,
				message: "This model's maximum context length is 4096 tokens",
			})

			expect(checkContextWindowExceededError(error)).toBe(true)
		})

		it("should detect nested error.code context_length_exceeded", () => {
			const error = {
				status: 400,
				message: "Request rejected by upstream",
				error: {
					code: "context_length_exceeded",
				},
			}

			expect(checkContextWindowExceededError(error)).toBe(true)
		})

		it("should detect plain Error wrapped by handleProviderError with status and code", () => {
			const error = Object.assign(
				new Error("OpenAI completion error: This model's maximum context length is 32768 tokens"),
				{
					status: 400,
					code: "context_length_exceeded",
				},
			)

			expect(checkContextWindowExceededError(error)).toBe(true)
		})

		it("should detect plain Error wrapped by handleProviderError with status 400 and null code", () => {
			const error = Object.assign(
				new Error(
					"OpenAI completion error: request (45000 tokens) exceeds the available context size (32768 tokens)",
				),
				{
					status: 400,
					code: null,
				},
			)

			expect(checkContextWindowExceededError(error)).toBe(true)
		})

		it("should detect OpenAI LengthFinishReasonError", () => {
			const error = {
				name: "LengthFinishReasonError",
				message: "The response was cut off due to length",
			}

			expect(checkContextWindowExceededError(error)).toBe(true)
		})

		it("should not detect non-context OpenAI errors", () => {
			const error = Object.create(APIError.prototype)
			Object.assign(error, {
				status: 400,
				code: "invalid_api_key",
				message: "Invalid API key",
				error: {
					message: "Invalid API key",
					type: "invalid_request_error",
					param: null,
					code: "invalid_api_key",
				},
			})

			expect(checkContextWindowExceededError(error)).toBe(false)
		})
	})

	describe("Local model server errors (llama.cpp, vLLM, LM Studio, SGLang)", () => {
		it.each([
			[400, "the request exceeds the available context size, try increasing it"],
			[400, "request (45000 tokens) exceeds the available context size (32768 tokens)"],
			[400, "Cannot truncate prompt with n_keep (2048) >= n_ctx (1024)"],
			[400, "prompt size (5000) exceeds n_ctx (4096)"],
			[400, "decoder prompt (length 45000) is longer than the maximum model length of 32768"],
			[
				400,
				"Trying to keep the first 1000 tokens when context the overflows. However, the model is loaded with context length of only 4096 tokens, which is not enough.",
			],
			[400, "The number of tokens to keep from the initial prompt is greater than the context length"],
			[400, "The input (45000 tokens) is longer than the model's context length (32768 tokens)."],
			[413, "request (45000 tokens) exceeds the available context size (32768 tokens)"],
			[422, "decoder prompt (length 45000) is longer than the maximum model length of 32768"],
		])("should detect status %s: %s", (status, message) => {
			const error = Object.assign(new Error(message), { status })
			expect(checkContextWindowExceededError(error)).toBe(true)
		})

		it.each([
			[429, "Rate limit reached: too many tokens per minute"],
			[400, "Rate limit reached for gpt-4 on TPM: Limit 30000, Requested 45000"],
			[400, "You exceeded your current quota: too many tokens"],
			[401, "context length exceeded"],
			[403, "context length exceeded"],
			[500, "context length exceeded"],
			[400, "Invalid token in JSON body"],
			[400, "Invalid parameter 'context_length'"],
			[413, "Request entity too large"],
			[422, "Unprocessable entity: invalid temperature"],
		])("should not detect status %s: %s", (status, message) => {
			const error = Object.assign(new Error(message), { status })
			expect(checkContextWindowExceededError(error)).toBe(false)
		})

		it("should not detect rate-limit errors even with context_length_exceeded code", () => {
			const error = Object.assign(new Error("Rate limit reached: TPM limit exceeded"), {
				status: 400,
				code: "context_length_exceeded",
			})
			expect(checkContextWindowExceededError(error)).toBe(false)
		})

		it("should not detect non-overflow status codes even with context_length_exceeded code", () => {
			for (const status of [401, 403, 429, 500]) {
				const error = Object.assign(new Error("upstream error"), {
					status,
					code: "context_length_exceeded",
				})
				expect(checkContextWindowExceededError(error)).toBe(false)
			}
		})
	})

	describe("OpenRouter errors", () => {
		it("should detect OpenRouter context window error with status 400", () => {
			const error = {
				status: 400,
				message: "Request exceeds maximum context length of 8192 tokens",
			}

			expect(checkContextWindowExceededError(error)).toBe(true)
		})

		it("should detect OpenRouter error with nested error structure", () => {
			const error = {
				error: {
					status: 400,
					message: "Input tokens exceed model limit",
				},
			}

			expect(checkContextWindowExceededError(error)).toBe(true)
		})

		it("should detect OpenRouter error with response status", () => {
			const error = {
				response: {
					status: 400,
				},
				message: "Too many tokens in the request",
			}

			expect(checkContextWindowExceededError(error)).toBe(true)
		})

		it("should detect various context error patterns", () => {
			const patterns = [
				"context length exceeded",
				"maximum context window",
				"input tokens exceed limit",
				"too many tokens",
			]

			patterns.forEach((pattern) => {
				const error = {
					status: 400,
					message: pattern,
				}
				expect(checkContextWindowExceededError(error)).toBe(true)
			})
		})

		it("should not detect non-context 400 errors", () => {
			const error = {
				status: 400,
				message: "Invalid request format",
			}

			expect(checkContextWindowExceededError(error)).toBe(false)
		})

		it("should not detect errors with different status codes", () => {
			const error = {
				status: 500,
				message: "context length exceeded",
			}

			expect(checkContextWindowExceededError(error)).toBe(false)
		})
	})

	describe("Anthropic errors", () => {
		it("should detect Anthropic context window error", () => {
			const error = {
				error: {
					error: {
						type: "invalid_request_error",
						message: "prompt is too long: 150000 tokens > 100000 maximum",
					},
				},
			}

			expect(checkContextWindowExceededError(error)).toBe(true)
		})

		it("should detect Anthropic error with context_length_exceeded code", () => {
			const error = {
				error: {
					error: {
						type: "invalid_request_error",
						code: "context_length_exceeded",
						message: "The request exceeds the maximum context window",
					},
				},
			}

			expect(checkContextWindowExceededError(error)).toBe(true)
		})

		it("should detect various Anthropic context error patterns", () => {
			const patterns = [
				"prompt is too long",
				"maximum 200000 tokens",
				"context is too long",
				"exceeds the context window",
				"token limit exceeded",
			]

			patterns.forEach((pattern) => {
				const error = {
					error: {
						error: {
							type: "invalid_request_error",
							message: pattern,
						},
					},
				}
				expect(checkContextWindowExceededError(error)).toBe(true)
			})
		})

		it("should not detect non-context Anthropic errors", () => {
			const error = {
				error: {
					error: {
						type: "invalid_request_error",
						message: "Invalid model specified",
					},
				},
			}

			expect(checkContextWindowExceededError(error)).toBe(false)
		})

		it("should not detect errors with different error types", () => {
			const error = {
				error: {
					error: {
						type: "authentication_error",
						message: "prompt is too long",
					},
				},
			}

			expect(checkContextWindowExceededError(error)).toBe(false)
		})
	})

	describe("Edge cases", () => {
		it("should handle null input", () => {
			expect(checkContextWindowExceededError(null)).toBe(false)
		})

		it("should handle undefined input", () => {
			expect(checkContextWindowExceededError(undefined)).toBe(false)
		})

		it("should handle empty object", () => {
			expect(checkContextWindowExceededError({})).toBe(false)
		})

		it("should handle string input", () => {
			expect(checkContextWindowExceededError("error")).toBe(false)
		})

		it("should handle number input", () => {
			expect(checkContextWindowExceededError(123)).toBe(false)
		})

		it("should handle array input", () => {
			expect(checkContextWindowExceededError([])).toBe(false)
		})

		it("should handle errors with circular references", () => {
			const error: any = { status: 400, message: "context length exceeded" }
			error.self = error // Create circular reference

			expect(checkContextWindowExceededError(error)).toBe(true)
		})

		it("should handle errors with deeply nested undefined values", () => {
			const error = {
				error: {
					error: {
						type: undefined,
						message: undefined,
					},
				},
			}

			expect(checkContextWindowExceededError(error)).toBe(false)
		})

		it("should handle errors that throw during property access", () => {
			const error = {
				get status() {
					throw new Error("Property access error")
				},
				message: "context length exceeded",
			}

			expect(checkContextWindowExceededError(error)).toBe(false)
		})

		it("should handle mixed provider error structures", () => {
			// Error that could match multiple providers
			const error = {
				status: 400,
				code: "context_length_exceeded",
				message: "context length exceeded",
				error: {
					error: {
						type: "invalid_request_error",
						message: "prompt is too long",
					},
				},
			}

			expect(checkContextWindowExceededError(error)).toBe(true)
		})
	})

	describe("Multiple provider detection", () => {
		it("should detect error if any provider check returns true", () => {
			// This error should be detected by OpenRouter check
			const error1 = {
				status: 400,
				message: "context window exceeded",
			}
			expect(checkContextWindowExceededError(error1)).toBe(true)

			// This error should be detected by Anthropic check
			const error2 = {
				error: {
					error: {
						type: "invalid_request_error",
						message: "prompt is too long",
					},
				},
			}
			expect(checkContextWindowExceededError(error2)).toBe(true)
		})
	})
})
