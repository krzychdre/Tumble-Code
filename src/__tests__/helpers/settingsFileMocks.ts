/**
 * Mock factory parts for specs that stub the file system but run the real
 * ProviderSettingsManager, whose profiles live in the settings file (a
 * per-test-file temporary path, see vitest.setup.ts). vitest hoists vi.mock
 * above every import, so a factory pulls these in with a dynamic import:
 *
 *   vi.mock("fs/promises", async (importOriginal) => {
 *   	const { fsPromisesMock } = await import("../../../__tests__/helpers/settingsFileMocks")
 *   	return fsPromisesMock(await importOriginal(), { readFile: vi.fn().mockResolvedValue("") })
 *   })
 */

import path from "path"

import { SETTINGS_PATH } from "../../core/config/profilesFile"

type FsPromises = typeof import("fs/promises")

/**
 * `fs/promises` whose calls on a path in the settings file's folder go to the
 * real file system, and every other call to the spec's stub (or to the real
 * function when the spec stubs none).
 */
export function fsPromisesMock(actual: FsPromises, stubs: Partial<Record<keyof FsPromises, unknown>>) {
	const settingsFolder = path.dirname(SETTINGS_PATH)
	const isSettingsPath = (file: unknown) => typeof file === "string" && file.startsWith(settingsFolder)
	const api: Record<string, unknown> = { ...actual }
	for (const [name, stub] of Object.entries(stubs)) {
		const real = actual[name as keyof FsPromises] as (...args: unknown[]) => unknown
		api[name] = vi.fn((file: unknown, ...rest: unknown[]) =>
			isSettingsPath(file) ? real(file, ...rest) : (stub as (...args: unknown[]) => unknown)(file, ...rest),
		)
	}
	return { ...api, default: api }
}

/** `withLockedJsonTransaction` that runs the settings file's transactions for real and the others on the spec's stub. */
export function withRealSettingsTransactions(
	actual: typeof import("@tumble-code/core/fs"),
	stub: typeof import("@tumble-code/core/fs").withLockedJsonTransaction,
) {
	return vi.fn(((lockTarget, destination, transaction) =>
		destination === SETTINGS_PATH
			? actual.withLockedJsonTransaction(lockTarget, destination, transaction)
			: stub(lockTarget, destination, transaction)) as typeof stub)
}
