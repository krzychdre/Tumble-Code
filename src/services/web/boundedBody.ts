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
 * reporting whether it stopped early. Falls back to `response.text()` when the
 * body is not a readable stream (some fetch mocks and polyfills).
 */
export async function readBodyCapped(
	response: Response,
	budget: number,
	charset?: string,
): Promise<BodyReadResult> {
	const body = response.body

	if (!body || typeof body.getReader !== "function") {
		const text = await response.text()
		const buffer = Buffer.from(text, "utf8")

		if (buffer.byteLength <= budget) {
			return { text, stoppedEarly: false }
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

			if (received >= budget) {
				// The server still had more to send; record that so the
				// caller can say the page is incomplete.
				stoppedEarly = true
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
