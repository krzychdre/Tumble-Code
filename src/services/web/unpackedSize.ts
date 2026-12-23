import { Readable } from "stream"

import JSZip from "jszip"

/**
 * Whether a ZIP archive (a .docx or .xlsx file) unpacks to more than `limit`
 * bytes. Counts the bytes while unpacking and stops at the limit, because the
 * sizes an archive declares can be false.
 */
export async function unpacksToMoreThan(archive: Buffer, limit: number): Promise<boolean> {
	const { files } = await JSZip.loadAsync(archive)
	let unpacked = 0

	for (const entry of Object.values(files)) {
		// JSZip's own stream predates async iteration; `wrap` adds it.
		for await (const chunk of new Readable().wrap(entry.nodeStream())) {
			unpacked += (chunk as Buffer).byteLength
			if (unpacked > limit) {
				return true
			}
		}
	}

	return false
}
