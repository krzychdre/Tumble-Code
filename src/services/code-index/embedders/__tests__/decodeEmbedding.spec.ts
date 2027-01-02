import { describe, it, expect } from "vitest"

import { decodeEmbedding } from "../base-http-embedder"

describe("decodeEmbedding", () => {
	it("decodes base64 little-endian floats even when buffer.byteOffset is unaligned", () => {
		const original = [1.5, -2.25, 3.0]
		const floats = new Float32Array(original)
		const base64 = Buffer.from(floats.buffer).toString("base64")

		// Force pooled allocations at odd offsets (Buffer.from uses the shared 8KB pool).
		Buffer.from("a")
		expect(decodeEmbedding(base64)).toEqual(original)
	})

	it("throws when decoded base64 byte length is not a multiple of 4", () => {
		const bad = Buffer.from([1, 2, 3]).toString("base64")
		expect(() => decodeEmbedding(bad)).toThrow(/multiple of 4/)
	})

	it("returns number arrays as-is", () => {
		const vector = [0.1, 0.2]
		expect(decodeEmbedding(vector)).toBe(vector)
	})
})
