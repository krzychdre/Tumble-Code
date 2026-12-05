// GeminiEmbedder's request to the native batchEmbedContents endpoint and how it reads the answer;
// only `fetch` is faked. Retry, telemetry and the validation probe run for every embedder in
// embedder-contract.spec.ts.

vi.mock("@tumble-code/telemetry", () => ({
	TelemetryService: { instance: { captureEvent: vi.fn() } },
}))

vi.mock("../../../../i18n", () => ({
	t: (key: string) => key,
}))

import { GeminiEmbedder } from "../gemini"

const URL_OF = (model: string) => `https://generativelanguage.googleapis.com/v1beta/models/${model}:batchEmbedContents`

let captured: { url: string; init: RequestInit }[] = []

beforeEach(() => {
	captured = []
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init: RequestInit) => {
			captured.push({ url, init })
			const { requests } = JSON.parse(String(init.body))
			return Response.json({
				embeddings: requests.map((_: unknown, index: number) => ({ values: [index, 0.5] })),
				usageMetadata: { promptTokenCount: 7 },
			})
		}),
	)
})

afterEach(() => {
	vi.unstubAllGlobals()
})

const sentTexts = () =>
	captured.map(({ init }) => JSON.parse(String(init.body)).requests.map((r: any) => r.content.parts[0].text))

describe("GeminiEmbedder", () => {
	it.each([
		["the default model", undefined, "gemini-embedding-001", ["a", "b"]],
		["the retired text-embedding-004 as its replacement", "text-embedding-004", "gemini-embedding-001", ["a", "b"]],
		[
			"gemini-embedding-2, with its document prefix",
			"gemini-embedding-2",
			"gemini-embedding-2",
			["title: none | text: a", "title: none | text: b"],
		],
	])("sends %s, one request per text, and reads the vectors in order", async (_, modelId, model, texts) => {
		const result = await new GeminiEmbedder("g-key", modelId).createEmbeddings(["a", "b"])

		expect(captured).toHaveLength(1)
		expect(captured[0].url).toBe(URL_OF(model))
		expect(captured[0].init.method).toBe("POST")
		expect(captured[0].init.headers).toEqual({ "Content-Type": "application/json", "x-goog-api-key": "g-key" })
		expect(JSON.parse(String(captured[0].init.body))).toEqual({
			requests: texts.map((text) => ({ model: `models/${model}`, content: { parts: [{ text }] } })),
		})
		expect(result).toEqual({
			embeddings: [
				[0, 0.5],
				[1, 0.5],
			],
			usage: { promptTokens: 7, totalTokens: 7 },
		})
	})

	it("sends at most 100 texts per request", async () => {
		const texts = Array.from({ length: 150 }, (_, i) => `t${i}`)

		const result = await new GeminiEmbedder("g-key").createEmbeddings(texts)

		expect(sentTexts()).toEqual([texts.slice(0, 100), texts.slice(100)])
		expect(result.embeddings).toHaveLength(150)
	})
})
