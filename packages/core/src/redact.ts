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
const BROAD_SECRET_WORDS = new Set(["password", "passwd", "pwd", "credential", "credentials", "token", "secret"])

const SECRET_ENV_NAME_RE = /(?:SECRET|TOKEN|PASSWORD|PASSWD|PWD|API_?KEY|PRIVATE_KEY|ACCESS_KEY|CREDENTIALS?)/

const MAX_JSON_ESCAPE_DEPTH = 8
const DIGEST_AUTH_PREFIX_RE = /Authorization/gi
const DIGEST_PARAM_NAME_RE = /[A-Za-z0-9_-]+/y
const COOKIE_HEADER_PREFIX_RE = /(?:Set-)?Cookie/gi
const AUTH_SCHEME_VALUE_RE = /(?:Token|ApiKey|Bot|Negotiate)[^\S\r\n]+/iy
const DIGEST_SCHEME_RE = /Digest[^\S\r\n]+/iy
const SECRET_PAIR_KEY_RE =
	/(authorization|x-api-key|api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|secret[-_]?key|client[-_]?secret|private[-_]?key|access[-_]?key|password|passwd|pwd|credentials?|token|secret)/gi

const STANDALONE_SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
	[/eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[redacted-key]"],
	[/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/g, "Bearer [redacted]"],
	// Basic credentials are base64 of "user:pass", not a word like
	// "authentication": require a digit, symbol or capital after the first character.
	[
		/[Bb]asic\s+(?=[A-Za-z0-9+/]{8,}={0,2}(?![A-Za-z0-9+/=]))(?=[A-Za-z0-9+/][A-Za-z0-9+/]*[A-Z0-9+/=])[A-Za-z0-9+/]{8,}={0,2}/g,
		"Basic [redacted]",
	],
]

const PROVIDER_KEY_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
	[/sk-(?:ant-|proj-|or-)?[A-Za-z0-9_-]{8,}/g, "[redacted-key]"],
	[/AIza[0-9A-Za-z_-]{30,}/g, "[redacted-key]"],
	[/(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}/g, "[redacted-key]"],
	[/glpat-[A-Za-z0-9_-]{20,}/g, "[redacted-key]"],
	[/hf_[A-Za-z0-9]{30,}/g, "[redacted-key]"],
	[/xox[abposr]-[A-Za-z0-9-]{10,}/g, "[redacted-key]"],
	[/(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[redacted-key]"],
	[/npm_[A-Za-z0-9]{20,}/g, "[redacted-key]"],
	[/pypi-[A-Za-z0-9_-]{20,}/g, "[redacted-key]"],
	[/(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g, "[redacted-key]"],
	[/SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g, "[redacted-key]"],
]

function isWordCharCode(code: number): boolean {
	return (
		(code >= 48 && code <= 57) || // 0-9
		(code >= 65 && code <= 90) || // A-Z
		(code >= 97 && code <= 122) || // a-z
		code === 95 // _
	)
}

/** Return `[isNewline, backupBs]` for JSON-escaped `\r` / `\n` at `outerDepth`. */
function isEscapedNewline(ch: string, bs: number, outerDepth: number): [boolean, number] {
	if ((ch !== "r" && ch !== "n") || bs <= 0) {
		return [false, 0]
	}
	if (outerDepth <= 0) {
		return [bs % 2 === 1, 1]
	}
	const step = 1 << outerDepth
	if (bs % (step << 1) === step) {
		return [true, step]
	}
	return [false, 0]
}

/**
 * Return `[isNewline, backupBs]` for JSON-escaped `\r` / `\n` across `[minDepth..maxDepth]`.
 * Only widens beyond a single depth when the enclosing quote frame is an ambiguous `"` after `"`.
 */
function isEscapedNewlineInRange(ch: string, bs: number, minDepth: number, maxDepth: number): [boolean, number] {
	if ((ch !== "r" && ch !== "n") || bs <= 0) {
		return [false, 0]
	}
	const lo = Math.max(0, minDepth)
	const hi = Math.max(0, maxDepth)
	for (let d = hi; d >= lo; d--) {
		const [isNl, backup] = isEscapedNewline(ch, bs, d)
		if (isNl) {
			return [true, backup]
		}
	}
	return [false, 0]
}

/**
 * True when `index` starts a header/key boundary: start-of-string, non-word
 * character, or immediately after a JSON-escaped `\r` / `\n` at `[minDepth..outerDepth]`.
 */
function hasPrefixBoundary(text: string, index: number, outerDepth = 0, minDepth = outerDepth): boolean {
	if (index <= 0) {
		return true
	}
	const prev = text.charCodeAt(index - 1)
	if (!isWordCharCode(prev)) {
		return true
	}
	if (prev === 110 || prev === 114) {
		const bs = countBackslashesBefore(text, index - 1)
		return isEscapedNewlineInRange(text[index - 1]!, bs, minDepth, outerDepth)[0]
	}
	return false
}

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

type OuterQuote = '"' | "'" | null

/** Number of trailing 1-bits in `n` (capped to avoid large bitshifts). */
function trailingOnes(n: number): number {
	let d = 0
	while ((n & 1) !== 0 && d < MAX_JSON_ESCAPE_DEPTH) {
		d++
		n >>= 1
	}
	return d
}

/** Return `[modulus, remainder]` matching an unescaped quote at JSON-escape `depth`. */
function closeParams(depth: number): [number, number] {
	return [1 << (depth + 1), (1 << depth) - 1]
}

function countBackslashesBefore(text: string, index: number): number {
	let count = 0
	let pos = index - 1
	while (pos >= 0 && text[pos] === "\\") {
		count++
		pos--
	}
	return count
}

function isJsonLikeOpener(
	text: string,
	beforePos: number,
	parentIsJsonLike = false,
): [isJsonLike: boolean, isAmbiguous: boolean] {
	let pos = beforePos - 1
	while (pos >= 0 && (text[pos] === " " || text[pos] === "\t")) {
		pos--
	}
	if (pos < 0) {
		return [true, false]
	}
	const ch = text[pos]
	if (ch === ":" || ch === "," || ch === "[" || ch === "{" || ch === "=") {
		return [true, false]
	}
	if (parentIsJsonLike && ch === '"') {
		return [true, true]
	}
	return [false, false]
}

/** Monotonic O(n) tracker of enclosing `"` JSON-string nesting depth. */
class QuoteTracker {
	private pos = 0
	private bs = 0
	private readonly stack: Array<[depth: number, isJsonLike: boolean, isAmbiguous: boolean]> = []

	constructor(private readonly text: string) {}

	advanceTo(target: number): void {
		const text = this.text
		let i = this.pos
		let bs = this.bs
		const stack = this.stack
		while (i < target) {
			const ch = text[i]
			if (ch === "\r" || ch === "\n") {
				stack.length = 0
				bs = 0
			} else if (ch === "\\") {
				bs++
			} else if (ch === '"') {
				if (stack.length > 0) {
					const topD = stack[stack.length - 1]![0]
					const [mod, rem] = closeParams(topD)
					if (bs % mod === rem) {
						stack.pop()
					} else if (topD + 1 < MAX_JSON_ESCAPE_DEPTH) {
						const [inMod, inRem] = closeParams(topD + 1)
						if (bs % inMod === inRem) {
							const [isJsonLike, isAmbiguous] = isJsonLikeOpener(
								text,
								i - bs,
								stack[stack.length - 1]![1],
							)
							stack.push([topD + 1, isJsonLike, isAmbiguous])
						}
					}
				} else {
					const [isJsonLike, isAmbiguous] = isJsonLikeOpener(text, i - bs, false)
					stack.push([trailingOnes(bs), isJsonLike, isAmbiguous])
				}
				bs = 0
			} else {
				bs = 0
			}
			i++
		}
		this.pos = i
		this.bs = bs
	}

	/** Advance cursor past a redacted slice without re-parsing inner quotes. */
	skipTo(target: number): void {
		this.pos = target
		this.bs = 0
	}

	private currentMinDepth(): number {
		let k = this.stack.length - 1
		let minD = this.stack[k]![0]
		while (k > 0 && this.stack[k]![2] && this.stack[k - 1]![1]) {
			k--
			minD = this.stack[k]![0]
		}
		return minD
	}

	/** Return `[minDepth, maxDepth]` of the enclosing JSON `"` stack at the current cursor. */
	jsonDepthRange(): [minDepth: number, maxDepth: number] {
		if (this.stack.length > 0 && this.stack[this.stack.length - 1]![1]) {
			return [this.currentMinDepth(), this.stack[this.stack.length - 1]![0]]
		}
		return [-1, -1]
	}

	/**
	 * Return `[minDepth, maxDepth]` of the enclosing JSON `"` string for a
	 * keyed header whose key opens with `keyQuoteChar` at `keyDepth`.
	 * When the key's opening `"` sits on top of the stack above another frame,
	 * exclude it so inner `\"` inside a single-quoted value cannot stop redaction early.
	 */
	enclosingJsonRangeForKey(keyQuoteChar: '"' | "'", keyDepth: number): [minDepth: number, maxDepth: number] {
		const stack = this.stack
		let topIdx = stack.length - 1
		if (keyQuoteChar === '"' && topIdx >= 1 && stack[topIdx]![0] === keyDepth) {
			topIdx--
		}
		for (let i = topIdx; i >= 0; i--) {
			if (stack[i]![1]) {
				let minD = stack[i]![0]
				let k = i
				while (k > 0 && stack[k]![2] && stack[k - 1]![1]) {
					k--
					minD = stack[k]![0]
				}
				return [minD, stack[i]![0]]
			}
		}
		return [-1, -1]
	}

	/** Return `[outerQuoteChar, outerDepth, minDepth]` for a header starting at `start`. */
	contextAt(start: number): [OuterQuote, number, number] {
		this.advanceTo(start)
		if (start > 0 && this.text[start - 1] === "'") {
			const d = trailingOnes(countBackslashesBefore(this.text, start - 1))
			return ["'", d, d]
		}
		if (start > 0 && this.text[start - 1] === '"') {
			const d = trailingOnes(countBackslashesBefore(this.text, start - 1))
			const minD =
				this.stack.length > 0 && this.stack[this.stack.length - 1]![1] ? Math.min(d, this.currentMinDepth()) : d
			return ['"', d, minD]
		}
		if (this.stack.length > 0 && this.stack[this.stack.length - 1]![1]) {
			return ['"', this.stack[this.stack.length - 1]![0], this.currentMinDepth()]
		}
		return [null, -1, -1]
	}
}

function isOuterClose(ch: string, bs: number, outerQuote: OuterQuote, outerDepth: number): [boolean, number] {
	if (outerQuote === null || ch !== outerQuote) {
		return [false, 0]
	}
	const [mod, rem] = closeParams(outerDepth)
	if (bs % mod === rem) {
		return [true, rem]
	}
	return [false, 0]
}

function isOuterCloseInRange(
	ch: string,
	bs: number,
	outerQuote: OuterQuote,
	minDepth: number,
	maxDepth: number,
): [boolean, number] {
	if (outerQuote === null || ch !== outerQuote) {
		return [false, 0]
	}
	const lo = minDepth >= 0 ? minDepth : maxDepth
	for (let d = maxDepth; d >= lo; d--) {
		const [isClose, backup] = isOuterClose(ch, bs, outerQuote, d)
		if (isClose) {
			return [true, backup]
		}
	}
	return [false, 0]
}

function isInnerQuoteDelimiter(bs: number, quoteChar: '"' | "'", outerQuote: OuterQuote, outerDepth: number): boolean {
	if (quoteChar === "'") {
		return bs % 2 === 0
	}
	if (outerQuote === '"') {
		const [mod, rem] = closeParams(outerDepth + 1)
		return bs % mod === rem
	}
	return bs % 2 === 0
}

interface ParsedQuote {
	quoteChar: '"' | "'"
	bs: number
	start: number
	end: number
}

function parseOptionalQuote(text: string, pos: number): ParsedQuote | undefined {
	let bs = 0
	while (text[pos + bs] === "\\") {
		bs++
	}
	const ch = text[pos + bs]
	if (ch === '"' || ch === "'") {
		return { quoteChar: ch, bs, start: pos, end: pos + bs + 1 }
	}
	return undefined
}

function newlineEscapeRange(
	jsonMinDepth: number,
	jsonMaxDepth: number,
	valQuote?: ParsedQuote,
): [minDepth: number, maxDepth: number] {
	if (!valQuote) {
		return [jsonMinDepth, jsonMaxDepth]
	}
	const valDepth = trailingOnes(valQuote.bs)
	if (valQuote.quoteChar === "'" && jsonMaxDepth >= 0) {
		return [jsonMinDepth, jsonMaxDepth]
	}
	const maxDepth = jsonMaxDepth >= 0 ? Math.max(jsonMaxDepth, valDepth) : valDepth
	const minDepth = jsonMaxDepth >= 0 ? Math.min(jsonMinDepth, valDepth) : valDepth
	return [minDepth, maxDepth]
}

interface ParsedKeyValueHeader {
	keyQuote?: ParsedQuote
	valStart: number
	valQuote?: ParsedQuote
}

function parseKeyValueHeader(text: string, afterKey: number, allowEquals = true): ParsedKeyValueHeader | undefined {
	const n = text.length
	let i = afterKey
	const keyQuote = parseOptionalQuote(text, i)
	if (keyQuote) {
		i = keyQuote.end
	}
	while (i < n && (text[i] === " " || text[i] === "\t")) {
		i++
	}
	if (i >= n || (text[i] !== ":" && (!allowEquals || text[i] !== "="))) {
		return undefined
	}
	i++
	while (i < n && (text[i] === " " || text[i] === "\t")) {
		i++
	}
	const valQuote = parseOptionalQuote(text, i)
	if (valQuote) {
		return { keyQuote, valStart: valQuote.end, valQuote }
	}
	return { keyQuote, valStart: i }
}

function scanQuotedDigestValue(
	text: string,
	start: number,
	quoteChar: '"' | "'",
	outerQuote: OuterQuote,
	outerDepth: number,
	nlMinDepth = outerDepth,
	nlMaxDepth = outerDepth,
): number {
	const n = text.length
	let i = start
	let bs = 0
	while (i < n) {
		const ch = text[i]!
		if (ch === "\r" || ch === "\n") {
			return i
		}
		if (ch === "\\") {
			bs++
			i++
			continue
		}
		const [isNl, nlBackup] = isEscapedNewlineInRange(ch, bs, nlMinDepth, nlMaxDepth)
		if (isNl) {
			return i - nlBackup
		}
		if (ch === quoteChar || (outerQuote !== null && ch === outerQuote)) {
			const [isClose, backup] = isOuterClose(ch, bs, outerQuote, outerDepth)
			if (isClose) {
				return i - backup
			}
			if (ch === quoteChar && isInnerQuoteDelimiter(bs, quoteChar, outerQuote, outerDepth)) {
				return i + 1
			}
		}
		bs = 0
		i++
	}
	return n
}

function scanDigestParamsEnd(
	text: string,
	start: number,
	outerQuote: OuterQuote,
	outerDepth: number,
	nlMinDepth = outerDepth,
	nlMaxDepth = outerDepth,
	closeMinDepth = outerDepth,
): number {
	const n = text.length
	let i = start
	let parsedAny = false
	while (i < n) {
		while (i < n && (text[i] === " " || text[i] === "\t")) {
			i++
		}
		if (i >= n || text[i] === "\r" || text[i] === "\n") {
			break
		}
		if (outerQuote !== null && text[i] === outerQuote) {
			const [isClose, backup] = isOuterCloseInRange(text[i]!, 0, outerQuote, closeMinDepth, outerDepth)
			if (isClose) {
				i -= backup
				break
			}
		}
		DIGEST_PARAM_NAME_RE.lastIndex = i
		const nameMatch = DIGEST_PARAM_NAME_RE.exec(text)
		if (!nameMatch) {
			if (!parsedAny) {
				let bs = 0
				while (i < n && text[i] !== " " && text[i] !== "\t" && text[i] !== "\r" && text[i] !== "\n") {
					if (text[i] === "\\") {
						bs++
						i++
						continue
					}
					if (outerQuote !== null && text[i] === outerQuote) {
						const [isClose, backup] = isOuterCloseInRange(
							text[i]!,
							bs,
							outerQuote,
							closeMinDepth,
							outerDepth,
						)
						if (isClose) {
							i -= backup
							break
						}
					}
					const [isNl, nlBackup] = isEscapedNewlineInRange(text[i]!, bs, nlMinDepth, nlMaxDepth)
					if (isNl) {
						i -= nlBackup
						break
					}
					bs = 0
					i++
				}
				parsedAny = i > start
			}
			break
		}
		i = nameMatch.index + nameMatch[0].length
		parsedAny = true
		while (i < n && (text[i] === " " || text[i] === "\t")) {
			i++
		}
		if (i < n && text[i] === "=") {
			i++
			while (i < n && (text[i] === " " || text[i] === "\t")) {
				i++
			}
			if (i < n) {
				const bsStart = i
				while (i < n && text[i] === "\\") {
					i++
				}
				if (i < n && (text[i] === '"' || text[i] === "'")) {
					const q = text[i] as '"' | "'"
					const [isClose, backup] = isOuterCloseInRange(q, i - bsStart, outerQuote, closeMinDepth, outerDepth)
					if (isClose) {
						i -= backup
						break
					}
					i = scanQuotedDigestValue(text, i + 1, q, outerQuote, outerDepth, nlMinDepth, nlMaxDepth)
				} else {
					i = bsStart
					let bs = 0
					while (
						i < n &&
						text[i] !== "," &&
						text[i] !== " " &&
						text[i] !== "\t" &&
						text[i] !== "\r" &&
						text[i] !== "\n" &&
						text[i] !== ";"
					) {
						if (text[i] === "\\") {
							bs++
							i++
							continue
						}
						if (outerQuote !== null && text[i] === outerQuote) {
							const [isClose, backup] = isOuterCloseInRange(
								text[i]!,
								bs,
								outerQuote,
								closeMinDepth,
								outerDepth,
							)
							if (isClose) {
								i -= backup
								break
							}
						}
						const [isNl, nlBackup] = isEscapedNewlineInRange(text[i]!, bs, nlMinDepth, nlMaxDepth)
						if (isNl) {
							i -= nlBackup
							break
						}
						bs = 0
						i++
					}
				}
			}
		}
		let wsPos = i
		while (wsPos < n && (text[wsPos] === " " || text[wsPos] === "\t")) {
			wsPos++
		}
		if (wsPos < n && text[wsPos] === ",") {
			i = wsPos + 1
			continue
		}
		break
	}
	return i
}

function replaceDigestAuth(text: string): string {
	const out: string[] = []
	let emitPos = 0
	const tracker = new QuoteTracker(text)
	DIGEST_AUTH_PREFIX_RE.lastIndex = 0
	let match: RegExpExecArray | null
	while ((match = DIGEST_AUTH_PREFIX_RE.exec(text)) !== null) {
		const [ctxQuote, ctxDepth, ctxMinDepth] = tracker.contextAt(match.index)
		if (!hasPrefixBoundary(text, match.index, ctxDepth, ctxMinDepth)) {
			continue
		}
		const [jsonMinDepth, jsonMaxDepth] = tracker.jsonDepthRange()
		const header = parseKeyValueHeader(text, match.index + match[0].length)
		if (!header) {
			continue
		}
		DIGEST_SCHEME_RE.lastIndex = header.valStart
		const schemeMatch = DIGEST_SCHEME_RE.exec(text)
		if (!schemeMatch) {
			continue
		}
		const paramsStart = schemeMatch.index + schemeMatch[0].length
		let outerQuote: OuterQuote
		let outerDepth: number
		let closeMinDepth: number
		if (header.valQuote) {
			outerQuote = header.valQuote.quoteChar
			outerDepth = trailingOnes(header.valQuote.bs)
			closeMinDepth = outerDepth
			tracker.advanceTo(paramsStart)
		} else {
			outerQuote = ctxQuote
			outerDepth = ctxDepth
			closeMinDepth = ctxMinDepth
		}
		const [nlMinDepth, nlMaxDepth] = newlineEscapeRange(jsonMinDepth, jsonMaxDepth, header.valQuote)
		const end = scanDigestParamsEnd(
			text,
			paramsStart,
			outerQuote,
			outerDepth,
			nlMinDepth,
			nlMaxDepth,
			closeMinDepth,
		)
		if (end <= paramsStart) {
			DIGEST_AUTH_PREFIX_RE.lastIndex = paramsStart
			tracker.skipTo(paramsStart)
			continue
		}
		out.push(text.slice(emitPos, paramsStart), REDACTED)
		emitPos = end
		DIGEST_AUTH_PREFIX_RE.lastIndex = end
		tracker.skipTo(end)
	}
	if (out.length === 0) {
		return text
	}
	out.push(text.slice(emitPos))
	return out.join("")
}

function replaceAuthSchemeHeaders(text: string): string {
	const out: string[] = []
	let emitPos = 0
	const n = text.length
	const tracker = new QuoteTracker(text)
	DIGEST_AUTH_PREFIX_RE.lastIndex = 0
	let match: RegExpExecArray | null
	while ((match = DIGEST_AUTH_PREFIX_RE.exec(text)) !== null) {
		const [ctxQuote, ctxDepth, ctxMinDepth] = tracker.contextAt(match.index)
		if (!hasPrefixBoundary(text, match.index, ctxDepth, ctxMinDepth)) {
			continue
		}
		const [jsonMinDepth, jsonMaxDepth] = tracker.jsonDepthRange()
		const header = parseKeyValueHeader(text, match.index + match[0].length)
		if (!header) {
			continue
		}
		AUTH_SCHEME_VALUE_RE.lastIndex = header.valStart
		const schemeMatch = AUTH_SCHEME_VALUE_RE.exec(text)
		if (!schemeMatch) {
			continue
		}
		const tokStart = schemeMatch.index + schemeMatch[0].length
		let outerQuote: OuterQuote
		let outerDepth: number
		let closeMinDepth: number
		if (header.valQuote) {
			outerQuote = header.valQuote.quoteChar
			outerDepth = trailingOnes(header.valQuote.bs)
			closeMinDepth = outerDepth
			tracker.advanceTo(tokStart)
		} else {
			outerQuote = ctxQuote
			outerDepth = ctxDepth
			closeMinDepth = ctxMinDepth
		}
		const [nlMinDepth, nlMaxDepth] = newlineEscapeRange(jsonMinDepth, jsonMaxDepth, header.valQuote)
		let i = tokStart
		let bs = 0
		while (i < n) {
			const ch = text[i]!
			if (ch === "\r" || ch === "\n") {
				break
			}
			if (ch === "\\") {
				bs++
				i++
				continue
			}
			const [isNl, nlBackup] = isEscapedNewlineInRange(ch, bs, nlMinDepth, nlMaxDepth)
			if (isNl) {
				i -= nlBackup
				break
			}
			if (outerQuote !== null && ch === outerQuote) {
				const [isClose, backup] = isOuterCloseInRange(ch, bs, outerQuote, closeMinDepth, outerDepth)
				if (isClose) {
					i -= backup
					break
				}
			}
			if (
				bs === 0 &&
				(ch === " " || ch === "\t" || ch === '"' || ch === "'" || ch === "," || ch === "}" || ch === "&")
			) {
				break
			}
			if (bs > 0) {
				if (outerQuote === null && (ch === '"' || ch === "'")) {
					i -= bs
					break
				}
				bs = 0
			}
			i++
		}
		if (i <= tokStart) {
			DIGEST_AUTH_PREFIX_RE.lastIndex = tokStart
			tracker.skipTo(tokStart)
			continue
		}
		out.push(text.slice(emitPos, tokStart), REDACTED)
		emitPos = i
		DIGEST_AUTH_PREFIX_RE.lastIndex = i
		tracker.skipTo(i)
	}
	if (out.length === 0) {
		return text
	}
	out.push(text.slice(emitPos))
	return out.join("")
}

/**
 * If a secret-pair value at `valStart` starts with a closed delimited placeholder
 * (`<...>`, `[...]`, `${...}`, `{{...}}`), return the index just after its first
 * closing delimiter so callers can skip it in O(token_length) without scanning
 * to the end of the line/string. Returns `-1` for non-placeholders or unclosed
 * delimiters (including unquoted values that hit a boundary before closing).
 */
function findLeadingPlaceholderEnd(
	text: string,
	valStart: number,
	valQuote: ParsedQuote | undefined,
	outerQuote: OuterQuote,
	ctxMinDepth: number,
	ctxDepth: number,
	nlMinDepth: number,
	nlMaxDepth: number,
): number {
	const first = text[valStart]
	let openLen: number
	let closeChar: string
	let needDoubleClose = false
	if (first === "<") {
		openLen = 1
		closeChar = ">"
	} else if (first === "[") {
		openLen = 1
		closeChar = "]"
	} else if (first === "$" && text[valStart + 1] === "{") {
		openLen = 2
		closeChar = "}"
	} else if (first === "{" && text[valStart + 1] === "{") {
		openLen = 2
		closeChar = "}"
		needDoubleClose = true
	} else {
		return -1
	}

	const n = text.length
	const quoteChar = valQuote?.quoteChar ?? null
	const quoteDepth = valQuote ? trailingOnes(valQuote.bs) : 0
	const closeLen = needDoubleClose ? 2 : 1
	const minEnd = valStart + openLen + closeLen
	let i = valStart + openLen
	let bs = 0
	while (i < n) {
		const ch = text[i]!
		if (ch === "\r" || ch === "\n") {
			return -1
		}
		if (ch === "\\") {
			bs++
			i++
			continue
		}
		const [isNl] = isEscapedNewlineInRange(ch, bs, nlMinDepth, nlMaxDepth)
		if (isNl) {
			return -1
		}
		if (valQuote) {
			if (ch === quoteChar && isOuterClose(ch, bs, quoteChar, quoteDepth)[0]) {
				return -1
			}
			if (bs === 0 && ch === closeChar && (!needDoubleClose || text[i + 1] === "}")) {
				const end = i + closeLen
				return end > minEnd ? end : -1
			}
		} else {
			if (
				outerQuote !== null &&
				ch === outerQuote &&
				isOuterCloseInRange(ch, bs, outerQuote, ctxMinDepth, ctxDepth)[0]
			) {
				return -1
			}
			if (bs === 0) {
				if (ch === closeChar && (!needDoubleClose || text[i + 1] === "}")) {
					const end = i + closeLen
					return end > minEnd ? end : -1
				}
				if (ch === " " || ch === "\t" || ch === '"' || ch === "'" || ch === "," || ch === "}" || ch === "&") {
					return -1
				}
			} else if (outerQuote === null && (ch === '"' || ch === "'")) {
				return -1
			}
		}
		bs = 0
		i++
	}
	return -1
}

function replaceCookieHeaders(text: string): string {
	const out: string[] = []
	let emitPos = 0
	const n = text.length
	const tracker = new QuoteTracker(text)
	COOKIE_HEADER_PREFIX_RE.lastIndex = 0
	let match: RegExpExecArray | null
	while ((match = COOKIE_HEADER_PREFIX_RE.exec(text)) !== null) {
		const [ctxQuote, ctxDepth, ctxMinDepth] = tracker.contextAt(match.index)
		if (!hasPrefixBoundary(text, match.index, ctxDepth, ctxMinDepth)) {
			continue
		}
		const [jsonMinDepth, jsonMaxDepth] = tracker.jsonDepthRange()
		const header = parseKeyValueHeader(text, match.index + match[0].length, false)
		if (!header) {
			continue
		}
		// Only adopt header.valQuote as the enclosing delimiter for keyed forms (`"Cookie": "..."`,
		// `'Cookie': '...'`). Unkeyed forms (`Cookie: \"...`) keep the outer quote context so an
		// unclosed/escaped value quote cannot swallow sibling JSON keys.
		const adoptValQuote = header.keyQuote !== undefined && header.valQuote !== undefined
		const valStart = adoptValQuote ? header.valStart : header.valQuote ? header.valQuote.start : header.valStart
		let outerQuote: OuterQuote
		let outerDepth: number
		let closeMinDepth: number
		let nlMinDepth: number
		let nlMaxDepth: number
		let fallbackQuote: OuterQuote = null
		let fallbackMinDepth = -1
		let fallbackMaxDepth = -1
		if (adoptValQuote) {
			outerQuote = header.valQuote!.quoteChar
			outerDepth = trailingOnes(header.valQuote!.bs)
			closeMinDepth = outerDepth
			;[nlMinDepth, nlMaxDepth] = newlineEscapeRange(jsonMinDepth, jsonMaxDepth, header.valQuote)
			if (outerQuote !== '"') {
				;[fallbackMinDepth, fallbackMaxDepth] = tracker.enclosingJsonRangeForKey(
					header.keyQuote!.quoteChar,
					trailingOnes(header.keyQuote!.bs),
				)
				if (fallbackMaxDepth >= 0) {
					fallbackQuote = '"'
				}
			}
			tracker.advanceTo(valStart)
		} else {
			outerQuote = ctxQuote
			outerDepth = ctxDepth
			closeMinDepth = ctxMinDepth
			nlMinDepth = jsonMinDepth
			nlMaxDepth = jsonMaxDepth
		}
		let i = valStart
		let bs = 0
		while (i < n) {
			const ch = text[i]!
			if (ch === "\r" || ch === "\n") {
				break
			}
			if (ch === "\\") {
				bs++
				i++
				continue
			}
			const [isNl, nlBackup] = isEscapedNewlineInRange(ch, bs, nlMinDepth, nlMaxDepth)
			if (isNl) {
				i -= nlBackup
				break
			}
			if (outerQuote !== null && ch === outerQuote) {
				const [isClose, backup] = isOuterCloseInRange(ch, bs, outerQuote, closeMinDepth, outerDepth)
				if (isClose) {
					i -= backup
					break
				}
			}
			if (fallbackQuote !== null && ch === fallbackQuote) {
				const [isClose, backup] = isOuterCloseInRange(ch, bs, fallbackQuote, fallbackMinDepth, fallbackMaxDepth)
				if (isClose) {
					i -= backup
					break
				}
			}
			bs = 0
			i++
		}
		if (i <= valStart) {
			COOKIE_HEADER_PREFIX_RE.lastIndex = valStart
			tracker.skipTo(valStart)
			continue
		}
		out.push(text.slice(emitPos, valStart), REDACTED)
		emitPos = i
		COOKIE_HEADER_PREFIX_RE.lastIndex = i
		tracker.skipTo(i)
	}
	if (out.length === 0) {
		return text
	}
	out.push(text.slice(emitPos))
	return out.join("")
}

function replaceSecretPairs(text: string): string {
	const out: string[] = []
	let emitPos = 0
	const n = text.length
	const tracker = new QuoteTracker(text)
	SECRET_PAIR_KEY_RE.lastIndex = 0
	let match: RegExpExecArray | null
	while ((match = SECRET_PAIR_KEY_RE.exec(text)) !== null) {
		const [ctxQuote, ctxDepth, ctxMinDepth] = tracker.contextAt(match.index)
		if (!hasPrefixBoundary(text, match.index, ctxDepth, ctxMinDepth)) {
			continue
		}
		const [jsonMinDepth, jsonMaxDepth] = tracker.jsonDepthRange()
		const header = parseKeyValueHeader(text, match.index + match[0].length)
		if (!header) {
			continue
		}
		const isClosingOuterQuote =
			header.valQuote !== undefined &&
			!header.keyQuote &&
			ctxQuote !== null &&
			isOuterCloseInRange(header.valQuote.quoteChar, header.valQuote.bs, ctxQuote, ctxMinDepth, ctxDepth)[0]
		if (isClosingOuterQuote) {
			continue
		}
		const valStart = header.valStart
		const keyWord = match[1]!.toLowerCase()
		// Avoid double-redacting auth scheme prefixes (e.g. `Authorization: ApiKey [redacted]`,
		// `Authorization: Digest; ok`) before scanning the value, preventing O(n^2) rescans.
		if (keyWord === "authorization") {
			const leadingToken =
				text
					.slice(valStart, Math.min(n, valStart + 32))
					.split(/[\s;,"'\\]/, 1)[0]
					?.toLowerCase() ?? ""
			if (AUTH_SCHEME_WORDS.has(leadingToken)) {
				continue
			}
		}
		const [nlMinDepth, nlMaxDepth] = newlineEscapeRange(jsonMinDepth, jsonMaxDepth, header.valQuote)
		if (header.valQuote) {
			tracker.advanceTo(valStart)
		}
		// Fast path: skip a closed leading placeholder (`<...>`, `[...]`, `${...}`, `{{...}}`)
		// in O(token_length) before scanning to `valEnd`, preventing O(n^2) rescans on repeated
		// tokens like `"api_key:<foo>".repeat(4000)` and preserving QuoteTracker state via skipTo.
		const placeholderEnd = findLeadingPlaceholderEnd(
			text,
			valStart,
			header.valQuote,
			ctxQuote,
			ctxMinDepth,
			ctxDepth,
			nlMinDepth,
			nlMaxDepth,
		)
		if (placeholderEnd !== -1) {
			SECRET_PAIR_KEY_RE.lastIndex = placeholderEnd
			tracker.skipTo(placeholderEnd)
			continue
		}
		let valEnd = valStart
		if (header.valQuote) {
			const quoteChar = header.valQuote.quoteChar
			const depth = trailingOnes(header.valQuote.bs)
			let i = valStart
			let bs = 0
			while (i < n) {
				const ch = text[i]!
				if (ch === "\r" || ch === "\n") {
					break
				}
				if (ch === "\\") {
					bs++
					i++
					continue
				}
				const [isNl, nlBackup] = isEscapedNewlineInRange(ch, bs, nlMinDepth, nlMaxDepth)
				if (isNl) {
					i -= nlBackup
					break
				}
				if (ch === quoteChar) {
					const [isClose, backup] = isOuterClose(ch, bs, quoteChar, depth)
					if (isClose) {
						i -= backup
						break
					}
				}
				bs = 0
				i++
			}
			valEnd = i
		} else {
			const outerQuote = ctxQuote
			const outerDepth = ctxDepth
			let i = valStart
			let bs = 0
			while (i < n) {
				const ch = text[i]!
				if (ch === "\r" || ch === "\n") {
					break
				}
				if (ch === "\\") {
					bs++
					i++
					continue
				}
				const [isNl, nlBackup] = isEscapedNewlineInRange(ch, bs, nlMinDepth, nlMaxDepth)
				if (isNl) {
					i -= nlBackup
					break
				}
				if (outerQuote !== null && ch === outerQuote) {
					const [isClose, backup] = isOuterCloseInRange(ch, bs, outerQuote, ctxMinDepth, outerDepth)
					if (isClose) {
						i -= backup
						break
					}
				}
				if (
					bs === 0 &&
					(ch === " " || ch === "\t" || ch === '"' || ch === "'" || ch === "," || ch === "}" || ch === "&")
				) {
					break
				}
				if (bs > 0) {
					if (outerQuote === null && (ch === '"' || ch === "'")) {
						i -= bs
						break
					}
					bs = 0
				}
				i++
			}
			valEnd = i
		}
		if (valEnd - valStart < 4) {
			continue
		}
		const val = text.slice(valStart, valEnd)
		const isBroadWord = BROAD_SECRET_WORDS.has(keyWord)
		// Avoid corrupting TypeScript/prose declarations like `password: string` or `"token": "required"`.
		if ((!header.valQuote || isBroadWord) && TYPE_OR_PROSE_WORDS.has(val.toLowerCase())) {
			continue
		}
		if (PLACEHOLDER_RE.test(val)) {
			SECRET_PAIR_KEY_RE.lastIndex = valEnd
			tracker.skipTo(valEnd)
			continue
		}
		if (isBroadWord && !header.valQuote && !looksLikeSecretValue(val)) {
			continue
		}
		out.push(text.slice(emitPos, valStart), REDACTED)
		emitPos = valEnd
		SECRET_PAIR_KEY_RE.lastIndex = valEnd
		tracker.skipTo(valEnd)
	}
	if (out.length === 0) {
		return text
	}
	out.push(text.slice(emitPos))
	return out.join("")
}

function replaceWithBoundary(text: string, pattern: RegExp, replacement: string): string {
	pattern.lastIndex = 0
	let match = pattern.exec(text)
	if (!match) {
		return text
	}
	const out: string[] = []
	let emitPos = 0
	const tracker = new QuoteTracker(text)
	do {
		const [, ctxDepth, ctxMinDepth] = tracker.contextAt(match.index)
		if (hasPrefixBoundary(text, match.index, ctxDepth, ctxMinDepth)) {
			out.push(text.slice(emitPos, match.index), replacement)
			emitPos = match.index + match[0].length
			// Use advanceTo (not skipTo): Bearer\s+ / Basic\s+ can span literal \r/\n, which must reset the stack.
			tracker.advanceTo(emitPos)
		}
		match = pattern.exec(text)
	} while (match !== null)
	if (out.length === 0) {
		return text
	}
	out.push(text.slice(emitPos))
	return out.join("")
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

	let out = replacePrivateKeys(text)
	for (const [pattern, replacement] of STANDALONE_SECRET_PATTERNS) {
		out = replaceWithBoundary(out, pattern, replacement)
	}
	out = replaceCookieHeaders(out)
	out = out.replace(
		/^([^\S\n]*(?:export\s+)?([A-Z][A-Z0-9_]*)[^\S\n]*=[^\S\n]*)(["']?)([^\s"'#()[\]{}$]+)(\3)(?=\s|$)/gm,
		(match, prefix: string, name: string, quote: string, val: string) => {
			if (!SECRET_ENV_NAME_RE.test(name) || !looksLikeSecretValue(val)) {
				return match
			}
			return `${prefix}${quote}${REDACTED}${quote}`
		},
	)
	out = replaceDigestAuth(out)
	out = replaceAuthSchemeHeaders(out)
	out = replaceSecretPairs(out)
	out = out
		.replace(
			/\b([a-z][a-z0-9+.-]*:\/\/)(?:[^\s/?#@:"']+:[^\s/?#@"']*|[^\s/?#@:"']*:[^\s/?#@"']+)@/gi,
			"$1[redacted]@",
		)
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
	for (const [pattern, replacement] of PROVIDER_KEY_PATTERNS) {
		out = replaceWithBoundary(out, pattern, replacement)
	}
	return out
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
