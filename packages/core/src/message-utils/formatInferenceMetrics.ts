import type { ClineApiReqInfo } from "@tumble-code/types"

export interface FormattedInferenceMetrics {
	label: string
	tooltip: string
}

const formatDuration = (ms: number): string => (ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`)

const formatSpeed = (tps: number): string => (tps >= 10 ? `${Math.round(tps)} tok/s` : `${tps.toFixed(1)} tok/s`)

export function formatInferenceMetrics(info: ClineApiReqInfo | undefined): FormattedInferenceMetrics | undefined {
	if (!info) {
		return undefined
	}

	const labelParts: string[] = []
	const tooltipParts: string[] = []

	const rawDecodeMs =
		info.ttftMs !== undefined && info.durationMs !== undefined ? info.durationMs - info.ttftMs : undefined
	// Single-chunk / non-streaming turns can have durationMs - ttftMs of 1–5 ms,
	// which would produce bogus tok/s spikes; fall back to total durationMs below 50 ms.
	const decodeMs = rawDecodeMs !== undefined && rawDecodeMs >= 50 ? rawDecodeMs : info.durationMs

	if (info.tokensOut !== undefined && info.tokensOut > 0 && decodeMs !== undefined && decodeMs >= 10) {
		const speed = formatSpeed(info.tokensOut / (decodeMs / 1000))
		labelParts.push(speed)
		tooltipParts.push(speed)
	}

	if (info.ttftMs !== undefined && info.ttftMs >= 0) {
		const ttft = formatDuration(info.ttftMs)
		labelParts.push(ttft)
		tooltipParts.push(`TTFT ${ttft}`)
	}

	const cacheHitPct =
		info.tokensIn !== undefined && info.tokensIn > 0 && info.cacheReads !== undefined && info.cacheReads > 0
			? Math.min(100, Math.round((info.cacheReads / info.tokensIn) * 100))
			: undefined

	if (cacheHitPct !== undefined) {
		labelParts.push(`${cacheHitPct}% cache`)
	}

	if (labelParts.length === 0) {
		return undefined
	}

	if (info.durationMs !== undefined && info.durationMs > 0) {
		tooltipParts.push(`Total ${formatDuration(info.durationMs)}`)
	}

	const tokenParts: string[] = []
	if (info.tokensIn !== undefined && info.tokensIn > 0) {
		tokenParts.push(`${info.tokensIn} in`)
	}
	if (info.tokensOut !== undefined && info.tokensOut > 0) {
		tokenParts.push(`${info.tokensOut} out`)
	}
	if (tokenParts.length > 0) {
		tooltipParts.push(tokenParts.join(" / "))
	}

	if (info.cacheReads !== undefined && info.cacheReads > 0) {
		tooltipParts.push(
			cacheHitPct !== undefined
				? `Cache read ${info.cacheReads} (${cacheHitPct}%)`
				: `Cache read ${info.cacheReads}`,
		)
	}

	return {
		label: labelParts.join(" · "),
		tooltip: tooltipParts.join(" · "),
	}
}
