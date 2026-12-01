// Reading a response body with a hard byte cap, shared by web_fetch and web_search.

/** What `readBodyCapped` managed to read, and whether it gave up early. */
export interface BodyReadResult {
	text: string
	/** True when the read budget was hit before the server said "done". */
	stoppedEarly: boolean
}

/** The charset a `content-type` header declares, or undefined when it declares none. */
export function declaredCharset(contentType: string | null): string | undefined {
	return /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(contentType ?? "")?.[1]
}

/** Decodes a body with its declared charset; a label the runtime does not know means UTF-8. */
function decodeBody(bytes: Buffer, charset: string | undefined): string {
	if (!charset || /^utf-?8$/i.test(charset)) {
		return bytes.toString("utf8")
	}
	try {
		return new TextDecoder(charset).decode(bytes)
	} catch {
		return bytes.toString("utf8")
	}
}

/**
 * Reads the response body, stopping once the raw bytes reach `budget` and
 * reporting whether it stopped early. A body of exactly `budget` bytes is whole,
 * not stopped: one more read tells the two cases apart. Falls back to
 * `response.arrayBuffer()` when the body is not a readable stream (some fetch
 * mocks and polyfills).
 */
export async function readBodyCapped(response: Response, budget: number, charset?: string): Promise<BodyReadResult> {
	const body = response.body

	if (!body || typeof body.getReader !== "function") {
		const buffer = Buffer.from(await response.arrayBuffer())

		if (buffer.byteLength <= budget) {
			return { text: decodeBody(buffer, charset), stoppedEarly: false }
		}

		return {
			text: decodeBody(buffer.subarray(0, budget), charset).replace(/\uFFFD$/, ""),
			stoppedEarly: true,
		}
	}

	const reader = body.getReader()
	const chunks: Uint8Array[] = []
	let received = 0
	let stoppedEarly = false

	try {
		for (;;) {
			const { done, value } = await reader.read()

			if (done) {
				break
			}

			if (value) {
				chunks.push(value)
				received += value.byteLength
			}

			if (received > budget) {
				// Already past the cap; the server had more to send.
				stoppedEarly = true
				break
			}

			if (received === budget) {
				// At the cap: only a further chunk means the server had more, so a
				// body of exactly `budget` bytes is reported whole. The probe chunk
				// is dropped, which keeps the text at the cap.
				stoppedEarly = !(await reader.read()).done
				break
			}
		}
	} finally {
		// Best-effort: an already-closed reader throws on cancel.
		try {
			await reader.cancel()
		} catch {
			// Ignore - the body is discarded either way.
		}
	}

	// Cutting the stream at the budget can split a multi-byte character.
	return {
		text: decodeBody(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))), charset).replace(/\uFFFD$/, ""),
		stoppedEarly,
	}
}
