/**
 * The dream's remembered answers: small JSON files next to the memories
 * (`.claim-checks.json`, `.dream-pairs.json`; the scan reads `.md` files
 * only), shaped `{ "version": 1, "checks": { <key>: <entry> } }`.
 */

import fs from "fs/promises"
import { join } from "path"

const DAY_MS = 86_400_000

/** The valid entries of a state file; a missing or corrupt file is an empty state. */
export async function readStateEntries<T>(
	memoryDir: string,
	file: string,
	isEntry: (entry: unknown) => entry is T,
): Promise<Record<string, T>> {
	const entries: Record<string, T> = {}
	try {
		const parsed = JSON.parse(await fs.readFile(join(memoryDir, file), "utf-8"))
		if (parsed?.version !== 1 || typeof parsed.checks !== "object" || parsed.checks === null) return entries
		for (const [key, entry] of Object.entries(parsed.checks as Record<string, unknown>)) {
			if (isEntry(entry)) entries[key] = entry
		}
	} catch {
		// Missing or unreadable: start empty.
	}
	return entries
}

export async function writeStateEntries<T>(memoryDir: string, file: string, entries: Record<string, T>): Promise<void> {
	await fs.writeFile(
		join(memoryDir, file),
		`${JSON.stringify({ version: 1, checks: entries }, null, "\t")}\n`,
		"utf-8",
	)
}

/** A `YYYY-MM-DD` day string. */
export function isDay(value: unknown): value is string {
	return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
}

export function daysBetween(from: string, to: string): number {
	return Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS)
}
