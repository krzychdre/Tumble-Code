import type { DiscoveredSkillPreview } from "@tumble-code/types"

import { withSkillSourceRoot } from "./skillArchive"
import { discoverSkillsInDirectory, toSkillPreview } from "./skillDiscovery"
import { parseSkillSourceUrl } from "./skillSourceUrl"

export { parseSkillSourceUrl, type ParsedSkillSource } from "./skillSourceUrl"
export {
	downloadGithubArchiveToTemp,
	MAX_ARCHIVE_BYTES,
	MAX_ARCHIVE_ENTRIES,
	MAX_EXTRACTED_BYTES,
} from "./skillArchive"
export {
	discoverSkillsInDirectory,
	extractOptionalSkillMetadata,
	parseSkillFrontmatter,
	type DiscoveredSkill,
} from "./skillDiscovery"
export {
	expandSkillRuntimeVariables,
	installSkillsFromSource,
	readSkillSourceSidecar,
	TUMBLE_SOURCE_FILENAME,
	type InstallSkillsFromSourceOptions,
	type InstallSkillsFromSourceResult,
	type TumbleSkillSourceMetadata,
} from "./skillInstaller"

export interface SkillSourcePreviewResult {
	url: string
	repoUrl: string
	ref: string
	sourceRepo?: string
	skills: DiscoveredSkillPreview[]
	error?: string
}

/**
 * Discovers skills at a remote GitHub URL (`owner/repo`, repo URL, `/tree/...`,
 * `/blob/.../SKILL.md`, raw URL) and returns lightweight previews without
 * installing anything.
 */
export async function previewSkillSource(
	urlOrPath: string,
	options?: { allowLocal?: boolean },
): Promise<SkillSourcePreviewResult> {
	const parsed = parseSkillSourceUrl(urlOrPath, options)

	try {
		return await withSkillSourceRoot(parsed, undefined, async ({ rootDir, ref }) => {
			const discovered = await discoverSkillsInDirectory(rootDir, {
				repoUrl: parsed.repoUrl,
				sourceRepo: parsed.sourceRepo,
				ref,
			})

			const filtered = parsed.subpath
				? discovered.filter(
						(s) => s.skillPath === parsed.subpath || s.skillPath.startsWith(`${parsed.subpath}/`),
					)
				: discovered

			return {
				url: urlOrPath,
				repoUrl: parsed.repoUrl,
				ref,
				...(parsed.sourceRepo ? { sourceRepo: parsed.sourceRepo } : {}),
				skills: filtered.map(toSkillPreview),
			}
		})
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		return {
			url: urlOrPath,
			repoUrl: parsed.repoUrl,
			ref: parsed.ref ?? "main",
			...(parsed.sourceRepo ? { sourceRepo: parsed.sourceRepo } : {}),
			skills: [],
			error: message,
		}
	}
}
