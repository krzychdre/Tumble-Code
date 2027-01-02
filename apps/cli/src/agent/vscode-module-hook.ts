/**
 * Redirects `require("vscode")` to the CLI's `@tumble-code/vscode-shim` API
 * object while the bundled extension is loaded and running.
 *
 * The hook stays installed until `restore()` is called (during disposal or on
 * load failure) because the extension also requires `"vscode"` lazily after
 * activation (for example on cloud sign-in), and Node's resolve cache does not
 * remember a module that was only ever served from `require.cache`.
 */

import { createRequire } from "module"

const VSCODE_MOCK_ID = "vscode-mock"

interface ModuleInternals {
	_resolveFilename: (request: string, parent: unknown, isMain: boolean, options: unknown) => string
}

export class VscodeModuleHook {
	private restoreFn: (() => void) | null = null
	private requireFn: NodeJS.Require | null = null

	/** Install the `require("vscode")` hook backed by `vscodeExports`. */
	install(vscodeExports: unknown): void {
		if (this.restoreFn) {
			this.restore()
		}

		const require = createRequire(import.meta.url)
		const Module = require("module") as ModuleInternals
		const originalResolve = Module._resolveFilename

		Module._resolveFilename = function (request: string, parent: unknown, isMain: boolean, options: unknown) {
			if (request === "vscode") return VSCODE_MOCK_ID
			return originalResolve.call(this, request, parent, isMain, options)
		}

		require.cache[VSCODE_MOCK_ID] = {
			id: VSCODE_MOCK_ID,
			filename: VSCODE_MOCK_ID,
			loaded: true,
			exports: vscodeExports,
			children: [],
			paths: [],
			path: "",
			isPreloading: false,
			parent: null,
			require,
		} as unknown as NodeJS.Module

		this.requireFn = require
		this.restoreFn = () => {
			Module._resolveFilename = originalResolve
			delete require.cache[VSCODE_MOCK_ID]
		}
	}

	/** Require a module through the hooked CommonJS loader. */
	requireModule<T>(modulePath: string): T {
		const loader = this.requireFn ?? createRequire(import.meta.url)
		return loader(modulePath) as T
	}

	/** Restore `Module._resolveFilename` and remove the `vscode-mock` cache entry. Idempotent. */
	restore(): void {
		const restore = this.restoreFn
		this.restoreFn = null
		this.requireFn = null
		restore?.()
	}
}
