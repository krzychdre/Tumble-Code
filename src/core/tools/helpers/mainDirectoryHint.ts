import * as fs from "fs/promises"
import * as path from "path"

import { RooIgnoreController } from "../../ignore/RooIgnoreController"
import type { Task } from "../../task/Task"
import { fileExistsAtPath } from "../../../utils/fs"
import { isPathWithin } from "../../../utils/pathUtils"

/**
 * What to add to the error of a path that is missing in a parallel subagent's
 * worktree but exists in its parent's directory (git ignores it, or it was not
 * committed): the exact call that reads it there. Empty in every other case.
 */
export async function mainDirectoryHint(task: Pick<Task, "cwd" | "historyLineage">, toolPath: string): Promise<string> {
	const mainDirectory = task.historyLineage?.workspace
	const missingPath = path.resolve(task.cwd, toolPath)
	if (!mainDirectory || !isPathWithin(missingPath, task.cwd) || (await fileExistsAtPath(missingPath))) {
		return ""
	}

	const mainPath = path.join(mainDirectory, path.relative(task.cwd, missingPath))
	const stats = await fs.stat(mainPath).catch(() => undefined)
	if (!stats || (await isHiddenByRooIgnore(mainDirectory, mainPath, stats.isDirectory()))) {
		return ""
	}

	const tool = stats.isDirectory() ? "list_files" : "read_file"
	return `\nYour working directory is a separate copy of the project without this path, but the main project directory has it. Next step: call ${tool} with path "${mainPath.toPosix()}".`
}

/** The parent's own .rooignore decides: the worktree lacks one that is not committed. */
async function isHiddenByRooIgnore(mainDirectory: string, mainPath: string, isDirectory: boolean): Promise<boolean> {
	const controller = new RooIgnoreController(mainDirectory)
	try {
		await controller.initialize()
		// A pattern such as `secrets/` or `secrets/**` matches what is in the directory, not its bare name.
		const inside = path.join(mainPath, "file")
		return !controller.validateAccess(mainPath) || (isDirectory && !controller.validateAccess(inside))
	} finally {
		controller.dispose()
	}
}
