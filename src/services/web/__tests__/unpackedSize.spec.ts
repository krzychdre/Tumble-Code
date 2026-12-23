// npx vitest run services/web/__tests__/unpackedSize.spec.ts

import JSZip from "jszip"

import { unpacksToMoreThan } from "../unpackedSize"

const MB = 1024 * 1024

async function archiveOf(...entrySizes: number[]): Promise<Buffer> {
	const zip = new JSZip()
	entrySizes.forEach((size, index) => zip.file(`entry${index}.xml`, Buffer.alloc(size)))
	return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" })
}

/** Rewrites the unpacked size declared in the archive's only directory entry. */
function declaringSize(archive: Buffer, size: number): Buffer {
	const directoryEntry = archive.indexOf("PK\u0001\u0002", 0, "latin1")
	archive.writeUInt32LE(size, directoryEntry + 24)
	return archive
}

describe("unpacksToMoreThan", () => {
	it("adds up all entries and allows exactly the limit", async () => {
		const archive = await archiveOf(2 * MB, MB)

		expect(await unpacksToMoreThan(archive, 3 * MB)).toBe(false)
		expect(await unpacksToMoreThan(archive, 3 * MB - 1)).toBe(true)
	})

	it("counts real bytes when the archive declares a false size", async () => {
		const archive = declaringSize(await archiveOf(4 * MB), 10)

		expect(await unpacksToMoreThan(archive, MB)).toBe(true)
	})
})
