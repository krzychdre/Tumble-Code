import { useSyncExternalStore } from "react"

import type { ShikiThemeName } from "@src/utils/highlighter"

const resolveShikiTheme = (): ShikiThemeName =>
	typeof document !== "undefined" && document.body.className.toLowerCase().includes("light")
		? "github-light"
		: "github-dark"

// Single shared MutationObserver on <body> across all CodeBlock and DiffView
// instances. Ref-counted so it attaches when the first consumer mounts and
// disconnects when the last unmounts.
const shikiThemeListeners = new Set<() => void>()
let shikiThemeObserver: MutationObserver | null = null
let shikiThemeSnapshot: ShikiThemeName = resolveShikiTheme()

const subscribeShikiTheme = (listener: () => void) => {
	shikiThemeListeners.add(listener)
	if (shikiThemeListeners.size === 1 && typeof document !== "undefined" && typeof MutationObserver !== "undefined") {
		shikiThemeSnapshot = resolveShikiTheme()
		shikiThemeObserver = new MutationObserver(() => {
			const next = resolveShikiTheme()
			if (next !== shikiThemeSnapshot) {
				shikiThemeSnapshot = next
				shikiThemeListeners.forEach((cb) => cb())
			}
		})
		shikiThemeObserver.observe(document.body, { attributes: true, attributeFilter: ["class"] })
	}
	return () => {
		shikiThemeListeners.delete(listener)
		if (shikiThemeListeners.size === 0 && shikiThemeObserver) {
			shikiThemeObserver.disconnect()
			shikiThemeObserver = null
		}
	}
}

const getShikiThemeSnapshot = (): ShikiThemeName => {
	// Re-read when no observer is active (e.g. first render before subscribe fires).
	const current = resolveShikiTheme()
	if (!shikiThemeObserver) {
		shikiThemeSnapshot = current
	}
	return shikiThemeSnapshot
}

// Token colors are baked inline into the highlighted JSX, so a theme switch on
// <body> must re-run highlighting. Shared via useSyncExternalStore so mounting
// N blocks attaches at most one MutationObserver.
export const useShikiTheme = (): ShikiThemeName =>
	useSyncExternalStore(subscribeShikiTheme, getShikiThemeSnapshot, getShikiThemeSnapshot)
