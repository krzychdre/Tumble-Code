import fs from "fs/promises"
import path from "path"

import type { CliSettings } from "@/types/index.js"

import { getConfigDir } from "./index.js"

export function getSettingsPath(): string {
	return path.join(getConfigDir(), "settings.json")
}

export async function loadSettings(): Promise<CliSettings> {
	try {
		const settingsPath = getSettingsPath()
		const data = await fs.readFile(settingsPath, "utf-8")
		return JSON.parse(data) as CliSettings
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return {}
		}

		throw error
	}
}

/**
 * True when the settings file can be read by users other than its owner. The
 * file may hold an API key, so the run warns in that case. Always false on
 * Windows, where POSIX mode bits do not describe access.
 */
export async function isSettingsFileReadableByOthers(): Promise<boolean> {
	if (process.platform === "win32") {
		return false
	}

	try {
		return ((await fs.stat(getSettingsPath())).mode & 0o077) !== 0
	} catch {
		return false
	}
}
