/**
 * The one redactor for everything the extension sends to the cloud: telemetry
 * events, task messages (live bridge, sync, backfill), LLM exchanges and error
 * reports. The cloud must never receive a provider key or any other stored
 * secret, and error text is where they leak: an SDK names the bad header value
 * or the base URL with its credentials in the error it throws.
 */

/** Shorter configured values are not replaced, so short strings are not mangled everywhere. */
const MIN_SECRET_LENGTH = 8

const REDACTED = "[redacted]"

/** Pure base64 strings at least this long skip regex scrubbing (image payloads). */
const MIN_BASE64_SKIP_LENGTH = 1024

// Linear-time PEM private key markers: two sequential searches avoid quadratic
// backtracking when a text has many BEGIN lines without matching END lines.
const PRIVATE_KEY_BEGIN_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g
const PRIVATE_KEY_END_RE = /-----END [A-Z0-9 ]*PRIVATE KEY-----/g

const PLACEHOLDER_RE =
	/^(?:<.*>|\$\{.*\}|\{\{.*\}\}|x+|\*+|your[-_](?:key|token|secret|password|api[-_]?key|value|here)|changeme|example|test|testing|\[.*\])$/i

const TYPE_OR_PROSE_WORDS = new Set([
	"string",
	"number",
	"boolean",
	"undefined",
	"null",
	"unknown",
	"any",
	"object",
	"void",
	"never",
	"true",
	"false",
	"required",
	"optional",
	"empty",
	"none",
	"missing",
	"invalid",
	"placeholder",
	"secret",
	"password",
	"passwd",
	"token",
])

const AUTH_SCHEME_WORDS = new Set(["token", "apikey", "digest", "bot", "negotiate", "bearer", "basic"])

const SECRET_ENV_NAME_RE = /(?:SECRET|TOKEN|PASSWORD|PASSWD|PWD|API_?KEY|PRIVATE_KEY|ACCESS_KEY|CREDENTIALS?)/

/** Returns true if every character is standard base64 (`[A-Za-z0-9+/=\r\n]`). */
function isStandardBase64Chars(text: string, startIndex = 0): boolean {
	if (startIndex >= text.length) {
		return false
	}
	for (let i = startIndex; i < text.length; i++) {
		const c = text.charCodeAt(i)
		const ok =
			(c >= 65 && c <= 90) || // A-Z
			(c >= 97 && c <= 122) || // a-z
			(c >= 48 && c <= 57) || // 0-9
			c === 43 || // +
			c === 47 || // /
			c === 61 || // =
			c === 10 || // \n
			c === 13 // \r
		if (!ok) {
			return false
		}
	}
	return true
}

/** True for `data:image/...;base64,...` URIs and large pure-base64 blobs. */
function isSkippableBase64(text: string): boolean {
	if (text.startsWith("data:image/")) {
		const marker = text.indexOf(";base64,")
		if (marker !== -1 && isStandardBase64Chars(text, marker + 8)) {
			return true
		}
	}
	return text.length >= MIN_BASE64_SKIP_LENGTH && isStandardBase64Chars(text, 0)
}

function replacePrivateKeys(text: string): string {
	if (!text.includes("PRIVATE KEY-----")) {
		return text
	}
	const out: string[] = []
	let pos = 0
	while (pos < text.length) {
		PRIVATE_KEY_BEGIN_RE.lastIndex = pos
		const begin = PRIVATE_KEY_BEGIN_RE.exec(text)
		if (!begin) {
			break
		}
		PRIVATE_KEY_END_RE.lastIndex = begin.index + begin[0].length
		const end = PRIVATE_KEY_END_RE.exec(text)
		if (!end) {
			out.push(text.slice(pos, begin.index), "[redacted-private-key]")
			pos = text.length
			break
		}
		out.push(text.slice(pos, begin.index), "[redacted-private-key]")
		pos = end.index + end[0].length
	}
	if (out.length === 0) {
		return text
	}
	out.push(text.slice(pos))
	return out.join("")
}

function looksLikeSecretValue(value: string): boolean {
	if (PLACEHOLDER_RE.test(value)) {
		return false
	}
	if (TYPE_OR_PROSE_WORDS.has(value.toLowerCase())) {
		return false
	}
	return (value.length >= 8 && /\d/.test(value) && /[A-Za-z]/.test(value)) || value.length >= 16
}

function findDoubleEscapedClose(rest: string, delim: '"' | "'"): number {
	let i = 0
	while (i < rest.length) {
		const ch = rest[i]
		if (ch === "\r" || ch === "\n") {
			return i
		}
		if (ch === "\\") {
			let bs = 1
			while (rest[i + bs] === "\\") {
				bs++
			}
			const next = rest[i + bs]
			if (next === delim) {
				// 4n + 1 backslashes before delim = escaped backslashes + closing \" / \'.
				if (bs % 4 === 1) {
					return i + bs - 1
				}
				i += bs + 1
				continue
			}
			if (bs % 2 === 1 && next !== undefined && next !== "\r" && next !== "\n") {
				i += bs + 1
				continue
			}
			i += bs
			continue
		}
		i++
	}
	return rest.length
}

/**
 * Removes the obvious secrets from a text: PEM private keys, JWTs, bearer/basic
 * tokens, Cookie/Set-Cookie headers, `api_key: ...`-style pairs, `.env` lines,
 * credentials in URLs, key/token query parameters and the common provider key shapes.
 * Conversation content goes through it too, so a key the user pasted into a chat is not
 * sent either.
 */
function scrubSecrets(text: string): string {
	// Skip regex scanning on image data URIs and large pure-base64 payloads.
	if (isSkippableBase64(text)) {
		return text
	}

	// Basic credentials are base64 of "user:pass", not a word like
	// "authentication": require a digit, symbol or capital after the first character.
	return replacePrivateKeys(text)
		.replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[redacted-key]")
		.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g, "Bearer [redacted]")
		.replace(
			/\b[Bb]asic\s+(?=[A-Za-z0-9+/]{8,}={0,2}(?![A-Za-z0-9+/=]))(?=[A-Za-z0-9+/][A-Za-z0-9+/]*[A-Z0-9+/=])[A-Za-z0-9+/]{8,}={0,2}/g,
			"Basic [redacted]",
		)
		.replace(/\b((?:Set-)?Cookie\s*:\s*)([^\r\n]+)/gi, "$1[redacted]")
		.replace(
			/^([^\S\n]*(?:export\s+)?([A-Z][A-Z0-9_]*)[^\S\n]*=[^\S\n]*)(["']?)([^\s"'#()[\]{}$]+)(\3)(?=\s|$)/gm,
			(match, prefix: string, name: string, quote: string, val: string) => {
				if (!SECRET_ENV_NAME_RE.test(name) || !looksLikeSecretValue(val)) {
					return match
				}
				return `${prefix}${quote}${REDACTED}${quote}`
			},
		)
		.replace(
			/((?:\\?["'])?authorization(?:\\?["'])?[^\S\n]*[:=][^\S\n]*)((?:\\?["'])?)(Digest)[^\S\n]+([^\r\n]*)/gi,
			(_match, prefix: string, quote: string, scheme: string, rest: string) => {
				if (quote === '"') {
					const m = /^((?:\\.|[^"\\\r\n])*)/.exec(rest)
					const valueLen = m?.[1]?.length ?? rest.length
					return `${prefix}${quote}${scheme} ${REDACTED}${rest.slice(valueLen)}`
				}
				if (quote === "'") {
					const m = /^((?:\\.|[^'\\\r\n])*)/.exec(rest)
					const valueLen = m?.[1]?.length ?? rest.length
					return `${prefix}${quote}${scheme} ${REDACTED}${rest.slice(valueLen)}`
				}
				if (quote === '\\"') {
					const endIdx = findDoubleEscapedClose(rest, '"')
					return `${prefix}${quote}${scheme} ${REDACTED}${rest.slice(endIdx)}`
				}
				if (quote === "\\'") {
					const endIdx = findDoubleEscapedClose(rest, "'")
					return `${prefix}${quote}${scheme} ${REDACTED}${rest.slice(endIdx)}`
				}
				return `${prefix}${scheme} ${REDACTED}`
			},
		)
		.replace(
			/((?:\\?["'])?authorization(?:\\?["'])?[^\S\n]*[:=][^\S\n]*(?:\\?["'])?(?:Token|ApiKey|Bot|Negotiate)[^\S\n]+)((?:\\\\|\\[^"'\r\n\\]|[^\s"',}&\\])+)/gi,
			"$1[redacted]",
		)
		.replace(
			/((?:\\?["'])?(?:authorization|x-api-key|api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|secret[-_]?key|client[-_]?secret|private[-_]?key|access[-_]?key|password|passwd|pwd|credentials?|token|secret)(?:\\?["'])?[^\S\n]*[:=][^\S\n]*)((?:\\?["'])?)((?:\\\\|\\[^"'\r\n\\]|[^\s"',}&\\]){4,})/gi,
			(match, prefix: string, quote: string, val: string) => {
				const lowerPrefix = prefix.toLowerCase()
				const keyWord = lowerPrefix.replace(/['":=\s\\]/g, "")
				// Avoid double-redacting auth scheme prefixes (e.g. `Authorization: ApiKey [redacted]`).
				if (keyWord === "authorization" && AUTH_SCHEME_WORDS.has(val.toLowerCase())) {
					return match
				}
				const isBroadWord =
					/\b(?:password|passwd|pwd|credentials?|token|secret)(?:\\?["'])?[^\S\n]*[:=]/.test(lowerPrefix) &&
					!/[-_]/.test(keyWord)
				// Avoid corrupting TypeScript/prose declarations like `password: string` or `"token": "required"`.
				if ((!quote || isBroadWord) && TYPE_OR_PROSE_WORDS.has(val.toLowerCase())) {
					return match
				}
				if (PLACEHOLDER_RE.test(val)) {
					return match
				}
				if (isBroadWord && !quote && !looksLikeSecretValue(val)) {
					return match
				}
				return `${prefix}${quote}${REDACTED}`
			},
		)
		.replace(/\b([a-z][a-z0-9+.-]*:\/\/)(?:[^\s/?#@:]+:[^\s/?#@]*|[^\s/?#@:]*:[^\s/?#@]+)@/gi, "$1[redacted]@")
		.replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^\s/?#@:"']+)@/gi, (match, scheme: string, cred: string) => {
			if (cred === REDACTED || /^(?:git|anonymous|user)$/i.test(cred)) {
				return match
			}
			return `${scheme}${REDACTED}@`
		})
		.replace(
			/([?&](?:key|api[-_]?key|token|access_token|auth|sig|signature|password|passwd)=)[^&\s"'#]+/gi,
			"$1[redacted]",
		)
		.replace(/\bsk-(?:ant-|proj-|or-)?[A-Za-z0-9_-]{8,}/g, "[redacted-key]")
		.replace(/\bAIza[0-9A-Za-z_-]{30,}/g, "[redacted-key]")
		.replace(/\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}/g, "[redacted-key]")
		.replace(/\bglpat-[A-Za-z0-9_-]{20,}/g, "[redacted-key]")
		.replace(/\bhf_[A-Za-z0-9]{30,}/g, "[redacted-key]")
		.replace(/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, "[redacted-key]")
		.replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[redacted-key]")
		.replace(/\bnpm_[A-Za-z0-9]{20,}/g, "[redacted-key]")
		.replace(/\bpypi-[A-Za-z0-9_-]{20,}/g, "[redacted-key]")
		.replace(/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g, "[redacted-key]")
		.replace(/\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g, "[redacted-key]")
}

function redactText(text: string, secrets: readonly string[]): string {
	if (isSkippableBase64(text)) {
		return text
	}
	let redacted = text
	for (const secret of secrets) {
		redacted = redacted.replaceAll(secret, REDACTED)
	}
	return scrubSecrets(redacted)
}

function redactDeep<T>(value: T, secrets: readonly string[], seen: WeakSet<object>): T {
	if (typeof value === "string") {
		return redactText(value, secrets) as T
	}
	if (!value || typeof value !== "object") {
		return value
	}
	if (seen.has(value)) {
		return "[circular]" as T
	}
	seen.add(value)
	try {
		if (Array.isArray(value)) {
			let copy: unknown[] | undefined
			for (let i = 0; i < value.length; i++) {
				const item = value[i]
				const next = redactDeep(item, secrets, seen)
				if (next !== item) {
					copy ??= value.slice()
					copy[i] = next
				}
			}
			return (copy ?? value) as T
		}

		const record = value as Record<string, unknown>
		const isImageBase64Block =
			record.type === "base64" && typeof record.media_type === "string" && record.media_type.startsWith("image/")
		let copy: Record<string, unknown> | undefined
		for (const key of Object.keys(record)) {
			const item = record[key]
			// Preserve image base64 payloads untouched to avoid expensive regex scans.
			if (isImageBase64Block && key === "data" && typeof item === "string" && isStandardBase64Chars(item)) {
				continue
			}
			const next = redactDeep(item, secrets, seen)
			if (next !== item) {
				copy ??= { ...record }
				copy[key] = next
			}
		}
		return (copy ?? value) as T
	} finally {
		seen.delete(value)
	}
}

/**
 * A copy of a JSON-like value with every string redacted: each configured secret value
 * (the stored provider keys, custom header values and code-index keys) replaced wherever
 * it appears, then the pattern rules of {@link scrubSecrets}. Object keys are never
 * redacted. Returns the original reference when nothing changed (copy-on-write).
 * A value is matched as stored and trimmed, longest first, so a key saved with a stray
 * newline is still found.
 */
export function redactSecrets<T>(value: T, secretValues: readonly string[]): T {
	const secrets = [...new Set(secretValues.flatMap((secret) => [secret, secret.trim()]))]
		.filter((secret) => secret.length >= MIN_SECRET_LENGTH)
		.sort((a, b) => b.length - a.length)
	return redactDeep(value, secrets, new WeakSet<object>())
}
