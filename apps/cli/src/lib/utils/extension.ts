import path from "path"
import fs from "fs"

import { readCliRuntimeEnv } from "@tumble-code/types"

import { getCliPackageRoot } from "./cli-root.js"

/**
 * Get the default path to the extension bundle.
 * This assumes the CLI is installed alongside the built extension.
 *
 * @param dirname - The __dirname equivalent for the calling module
 */
export function getDefaultExtensionPath(dirname: string): string {
	// Check for environment variable first (set by install script)
	const envPath = readCliRuntimeEnv(process.env).extensionPath

	if (envPath) {
		if (fs.existsSync(path.join(envPath, "extension.js"))) {
			return envPath
		}
	}

	// The extension is at ../../src/dist relative to the CLI package root (apps/cli).
	const monorepoPath = path.resolve(getCliPackageRoot(dirname), "../../src/dist")

	if (fs.existsSync(path.join(monorepoPath, "extension.js"))) {
		return monorepoPath
	}

	// Fallback: when installed via curl script, extension is at apps/cli/extension
	return path.resolve(getCliPackageRoot(dirname), "extension")
}
