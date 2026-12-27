// npx vitest services/code-index/processors/__tests__/point-utils.spec.ts

import * as path from "path"
import { v5 as uuidv5 } from "uuid"
import { QDRANT_CODE_BLOCK_NAMESPACE } from "../../constants"
import type { CodeBlock } from "../../interfaces"
import { buildCodeBlockPoints } from "../point-utils"

const makeBlock = (overrides: Partial<CodeBlock> = {}): CodeBlock => ({
	file_path: "/mock/workspace/src/example.ts",
	identifier: "example",
	type: "function",
	start_line: 10,
	end_line: 20,
	content: "  function example() { return 1 }  ",
	fileHash: "file-hash-1",
	segmentHash: "segment-hash-1",
	...overrides,
})

describe("buildCodeBlockPoints", () => {
	const workspacePath = "/mock/workspace"

	it("returns an empty array when given no blocks", () => {
		expect(buildCodeBlockPoints([], [], workspacePath)).toEqual([])
	})

	it("builds Qdrant points with uuidv5(segmentHash) IDs and exact payload fields", () => {
		const block = makeBlock()
		const embedding = [0.1, 0.2, 0.3]

		const points = buildCodeBlockPoints([block], [embedding], workspacePath)

		expect(points).toEqual([
			{
				id: uuidv5("segment-hash-1", QDRANT_CODE_BLOCK_NAMESPACE),
				vector: embedding,
				payload: {
					filePath: path.join("src", "example.ts"),
					codeChunk: "  function example() { return 1 }  ",
					startLine: 10,
					endLine: 20,
					segmentHash: "segment-hash-1",
				},
			},
		])
	})

	it("assigns distinct IDs to segments sharing the same file and start line", () => {
		const blocks = [
			makeBlock({ start_line: 7, end_line: 7, content: "first half", segmentHash: "hash-a" }),
			makeBlock({ start_line: 7, end_line: 7, content: "second half", segmentHash: "hash-b" }),
		]
		const embeddings = [
			[0.1, 0.2],
			[0.3, 0.4],
		]

		const points = buildCodeBlockPoints(blocks, embeddings, workspacePath)

		expect(points.map((p) => p.id)).toEqual([
			uuidv5("hash-a", QDRANT_CODE_BLOCK_NAMESPACE),
			uuidv5("hash-b", QDRANT_CODE_BLOCK_NAMESPACE),
		])
		expect(new Set(points.map((p) => p.id)).size).toBe(2)
		expect(points.map((p) => p.vector)).toEqual(embeddings)
		expect(points.map((p) => p.payload.segmentHash)).toEqual(["hash-a", "hash-b"])
	})

	it("normalizes relative and unnormalized file paths against the workspace root", () => {
		const blocks = [
			makeBlock({ file_path: "src/./nested/../rel.ts", segmentHash: "rel-hash" }),
			makeBlock({ file_path: "/mock/workspace/src//abs.ts", segmentHash: "abs-hash" }),
		]
		const embeddings = [[1], [2]]

		const points = buildCodeBlockPoints(blocks, embeddings, workspacePath)

		expect(points[0].payload.filePath).toBe(path.join("src", "rel.ts"))
		expect(points[1].payload.filePath).toBe(path.join("src", "abs.ts"))
	})
})
