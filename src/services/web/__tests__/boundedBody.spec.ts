// npx vitest run services/web/__tests__/boundedBody.spec.ts

import { declaredCharset, readBodyCapped } from "../boundedBody"

/** A Response-like object whose body streams the given byte chunks. */
function streamResponse(chunks: Buffer[]): Response {
	let next = 0

	return {
		body: {
			getReader: () => ({
				read: async () =>
					next < chunks.length
						? { done: false, value: new Uint8Array(chunks[next++]) }
						: { done: true, value: undefined },
				cancel: async () => undefined,
			}),
		},
	} as unknown as Response
}

/** A Response-like object without a readable body, so `readBodyCapped` takes the fallback. */
function bufferedResponse(bytes: Buffer, contentType: string): Response {
	return {
		headers: { get: (name: string) => (name.toLowerCase() === "content-type" ? contentType : null) },
		text: async () => bytes.toString("utf8"),
		arrayBuffer: async () => new Uint8Array(bytes),
	} as unknown as Response
}

describe("readBodyCapped", () => {
	it.each([
		["exactly the budget, in one chunk", [Buffer.from("12345678", "utf8")], "12345678", false],
		["exactly the budget, in two chunks", [Buffer.from("1234"), Buffer.from("5678")], "12345678", false],
		["more than the budget", [Buffer.from("12345678"), Buffer.from("9")], "12345678", true],
		["a single chunk past the budget", [Buffer.from("123456789")], "123456789", true],
	])("reports a body %s with the right stoppedEarly", async (_name, chunks, text, stoppedEarly) => {
		const budget = 8

		const result = await readBodyCapped(streamResponse(chunks as Buffer[]), budget)

		expect(result).toEqual({ text, stoppedEarly })
	})

	it("decodes a non-UTF-8 body once with the declared charset in the no-stream fallback", async () => {
		// "Café" in ISO-8859-1: the trailing 0xE9 is not valid UTF-8.
		const bytes = Buffer.from([0x43, 0x61, 0x66, 0xe9])
		const response = bufferedResponse(bytes, "text/html; charset=iso-8859-1")

		const result = await readBodyCapped(response, 1024, declaredCharset(response.headers.get("content-type")))

		expect(result).toEqual({ text: "Café", stoppedEarly: false })
	})
})
