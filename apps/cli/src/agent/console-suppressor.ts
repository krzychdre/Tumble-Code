/**
 * Suppresses noisy console output and Node warnings while the extension host
 * runs inside the CLI process.
 *
 * `console.error` is forwarded to `onError` (used by ExtensionHost to write
 * diagnostics to the file-based debug log instead of Ink's terminal output).
 */

interface SavedConsoleMethods {
	log: typeof console.log
	warn: typeof console.warn
	error: typeof console.error
	debug: typeof console.debug
	info: typeof console.info
}

export class ConsoleSuppressor {
	private originalConsole: SavedConsoleMethods | null = null
	private originalProcessEmitWarning: typeof process.emitWarning | null = null
	private warningListener: (() => void) | null = null

	constructor(private readonly onError?: (...args: unknown[]) => void) {}

	/** Suppress console methods and Node warnings. Idempotent. */
	enable(): void {
		if (this.originalConsole) {
			return
		}

		this.originalProcessEmitWarning = process.emitWarning
		process.emitWarning = () => {}
		this.warningListener = () => {}
		process.on("warning", this.warningListener)

		this.originalConsole = {
			log: console.log,
			warn: console.warn,
			error: console.error,
			debug: console.debug,
			info: console.info,
		}

		console.log = () => {}
		console.warn = () => {}
		console.debug = () => {}
		console.info = () => {}
		const onError = this.onError
		console.error = (...args: unknown[]) => {
			onError?.(...args)
		}
	}

	/** Restore original console methods and Node warning behavior. Idempotent. */
	restore(): void {
		if (!this.originalConsole) {
			return
		}

		console.log = this.originalConsole.log
		console.warn = this.originalConsole.warn
		console.error = this.originalConsole.error
		console.debug = this.originalConsole.debug
		console.info = this.originalConsole.info
		this.originalConsole = null

		if (this.warningListener) {
			process.off("warning", this.warningListener)
			this.warningListener = null
		}

		if (this.originalProcessEmitWarning) {
			process.emitWarning = this.originalProcessEmitWarning
			this.originalProcessEmitWarning = null
		}
	}
}
