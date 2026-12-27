import { v5 as uuidv5 } from "uuid"
import { QDRANT_CODE_BLOCK_NAMESPACE } from "../constants"
import type { CodeBlock, PointStruct } from "../interfaces"
import { generateNormalizedAbsolutePath, generateRelativeFilePath } from "../shared/get-relative-path"

/**
 * Builds Qdrant points for code blocks and their corresponding embeddings.
 * Shared by DirectoryScanner and FileWatcher so both write identical point IDs and payloads.
 */
export function buildCodeBlockPoints(
	blocks: CodeBlock[],
	embeddings: number[][],
	workspacePath: string,
): PointStruct[] {
	return blocks.map((block, index) => {
		const normalizedAbsolutePath = generateNormalizedAbsolutePath(block.file_path, workspacePath)
		// segmentHash, not "path:start_line": segments of one long line share a start line
		const pointId = uuidv5(block.segmentHash, QDRANT_CODE_BLOCK_NAMESPACE)

		return {
			id: pointId,
			vector: embeddings[index],
			payload: {
				filePath: generateRelativeFilePath(normalizedAbsolutePath, workspacePath),
				codeChunk: block.content,
				startLine: block.start_line,
				endLine: block.end_line,
				segmentHash: block.segmentHash,
			},
		}
	})
}
