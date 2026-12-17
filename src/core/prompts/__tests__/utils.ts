import * as fs from "fs/promises"
import { PathLike } from "fs"
import type OpenAI from "openai"

import type { buildNativeToolsArrayWithRestrictions } from "../../task/build-tools"

// Make a path take a unix-like form.  Useful for making path comparisons.
export function toPosix(filePath: PathLike | fs.FileHandle) {
	return filePath.toString().toPosix()
}

/** Every tool name the model is offered: the full schemas plus the deferred catalog. */
export function advertisedToolNames(
	result: Awaited<ReturnType<typeof buildNativeToolsArrayWithRestrictions>>,
): string[] {
	return [
		...result.tools.map((tool) => (tool as OpenAI.Chat.ChatCompletionFunctionTool).function.name),
		...result.deferredCatalog.entries.map((entry) => entry.name),
	]
}
