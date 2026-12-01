import fs from "fs"
import path from "path"
import { fileURLToPath } from "url"

import { getCliPackageRoot } from "./cli-root.js"

// The CLI's own manifest, read from the package root (from source with tsx and
// from the bundle alike).
function findVersion(): string {
	const manifest = path.join(getCliPackageRoot(path.dirname(fileURLToPath(import.meta.url))), "package.json")
	return JSON.parse(fs.readFileSync(manifest, "utf-8")).version
}

export const VERSION = findVersion()
