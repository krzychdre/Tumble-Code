import { promises as dns } from "dns"
import { isIP, type LookupFunction } from "net"

import TurndownService from "turndown"
import { Agent, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from "undici"

import { readCliRuntimeEnv, WEB_TOOLS_DEFAULTS, type ResolvedWebToolsConfig } from "@tumble-code/types"

import { assertPublicHttpUrl, blockedAddressReason, isIpLiteral } from "./addressGuard"

/**
 * Raised when the fetch cannot produce readable text (bad URL, blocked target,
 * unreachable host, non-2xx, binary payload). The message is already phrased as
 * corrective text for the model, so callers push it as a tool error verbatim.
 */
export class WebFetchError extends Error {
	constructor(message: string) {
		super(message)
		this.name = "WebFetchError"
	}
}

/** Result of a successful fetch. */
export interface WebFetchResult {
	/** Final URL after redirects; the requested URL when crawl4ai read the page. */
	url: string
	/** Converted markdown, already capped at the configured byte budget. */
	markdown: string
	/** Whether anything was cut: either the body read or the markdown, or both. */
	truncated: boolean
	/** Size of the converted markdown before truncation, in bytes. */
	totalBytes: number
}

/** The tool error for a target web_fetch must not reach. */
function refusal(url: URL, reason: string): WebFetchError {
	return new WebFetchError(
		`web_fetch refused "${url.toString()}": ${reason}. web_fetch only reaches public internet addresses. Ask the user to fetch this themselves, or continue without it.`,
	)
}

/** Maximum redirect hops followed manually before giving up. */
const MAX_REDIRECT_HOPS = 5

/**
 * Sent on every request so sites answer as they would to a desktop Chrome.
 * Node's `fetch` signs itself as `node`, which some hosts refuse outright
 * (crates.io answers 403); a model cannot set headers, so it has no way around
 * that refusal on its own.
 */
const BROWSER_USER_AGENT =
	"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36"

/** HTTP status codes that carry a `Location` header. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

/**
 * Content types that can be turned into readable text. Anything else (PDF,
 * images, archives, octet-stream) is rejected with a clear error rather than
 * dumped into the conversation as mojibake.
 */
const HTML_CONTENT_TYPES = ["text/html", "application/xhtml+xml", "application/xhtml"]

const isHtmlContentType = (contentType: string): boolean =>
	HTML_CONTENT_TYPES.some((type) => contentType.startsWith(type))

const isTextContentType = (contentType: string): boolean =>
	contentType.startsWith("text/") ||
	contentType.startsWith("application/json") ||
	contentType.startsWith("application/xml")

/**
 * Cheap sniff for a response that arrived without a `content-type` header.
 * A leading `<!doctype html`, `<html` or `<?xml` means markup; anything with
 * NUL bytes in the first kilobyte is binary and gets rejected like a declared
 * binary type would be.
 */
export function sniffBodyKind(body: string): "html" | "text" | "binary" {
	const head = body.slice(0, 1024)

	if (head.includes("\u0000") || head.includes("\uFFFD")) {
		return "binary"
	}

	if (/^\s*(<!doctype\s+html|<html[\s>]|<\?xml[\s?]|<svg[\s>])/i.test(head)) {
		return "html"
	}

	// A document that opens with any tag at all is close enough to markup that
	// running it through turndown is safer than dumping raw angle brackets.
	return /^\s*</.test(head) ? "html" : "text"
}

/**
 * Shared HTML-to-markdown converter. `turndown` is already a dependency of the
 * extension (it backed the removed @url mention path), so no new dependency is
 * introduced. One instance is enough: turndown is stateless per `turndown()`
 * call.
 */
const STRIPPED_TAGS = new Set(["script", "style", "noscript", "iframe", "svg", "form", "nav", "footer"])

let turndown: TurndownService | undefined

function getTurndown(): TurndownService {
	if (!turndown) {
		turndown = new TurndownService({
			headingStyle: "atx",
			codeBlockStyle: "fenced",
			bulletListMarker: "-",
		})
		// Chrome, styling and page furniture carry no information for the model
		// and cost a lot of tokens. A function filter is used because turndown's
		// tag-name filter type only covers HTML tags, and `svg` is not one.
		turndown.remove((node) => STRIPPED_TAGS.has(node.nodeName.toLowerCase()))
	}
	return turndown
}

/**
 * Converts an HTML document to markdown, collapsing the runs of blank lines
 * that page markup usually produces.
 */
export function htmlToMarkdown(html: string): string {
	const markdown = getTurndown().turndown(html)
	return markdown.replace(/\n{3,}/g, "\n\n").trim()
}

/**
 * Truncates text to a byte budget on a UTF-8 boundary and appends a notice so
 * the model knows the tail is missing rather than absent.
 *
 * `forceNotice` marks output that fits the budget but is still incomplete
 * because the body read stopped early. Without it a 900 KB page whose visible
 * text happens to compress to 3 KB of markdown would look complete.
 */
export function truncateToBytes(
	text: string,
	maxBytes: number,
	forceNotice = false,
): { text: string; truncated: boolean; bytes: number } {
	const buffer = Buffer.from(text, "utf8")

	if (buffer.byteLength <= maxBytes) {
		if (!forceNotice) {
			return { text, truncated: false, bytes: buffer.byteLength }
		}

		const notice = `\n\n[Truncated: the page was larger than web_fetch reads, so this is only the beginning of it. Fetch a more specific URL if you need the rest.]`
		return { text: `${text}${notice}`, truncated: true, bytes: buffer.byteLength }
	}

	// `toString` on a slice that ends mid-codepoint yields a replacement
	// character; dropping the trailing partial sequence avoids that.
	const sliced = buffer.subarray(0, maxBytes).toString("utf8").replace(/�$/, "")

	const notice = `\n\n[Truncated: showing the first ${maxBytes} of ${buffer.byteLength} bytes. Fetch a more specific URL if you need the rest.]`

	return { text: `${sliced}${notice}`, truncated: true, bytes: buffer.byteLength }
}

/** What `readUpTo` managed to read, and whether it gave up early. */
interface BodyReadResult {
	text: string
	/** True when the read budget was hit before the server said "done". */
	stoppedEarly: boolean
}

/**
 * Reads the response body, stopping once the raw bytes reach `budget` and
 * reporting whether it stopped early. Falls back to `response.text()` when the
 * body is not a readable stream (some fetch mocks and polyfills).
 */
async function readUpTo(response: Response, budget: number): Promise<BodyReadResult> {
	const body = response.body

	if (!body || typeof body.getReader !== "function") {
		const text = await response.text()
		const buffer = Buffer.from(text, "utf8")

		if (buffer.byteLength <= budget) {
			return { text, stoppedEarly: false }
		}

		return {
			text: buffer.subarray(0, budget).toString("utf8").replace(/�$/, ""),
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
				// caller can add a truncation notice even if the converted
				// markdown ends up smaller than the budget.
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

	return {
		text: Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8"),
		stoppedEarly,
	}
}

const isAbort = (error: unknown): boolean =>
	error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")

/** "timed out after 10 s" or "failed (<reason>)", for the transport error texts. */
const describeFailure = (error: unknown): string =>
	isAbort(error)
		? `timed out after ${WEB_TOOLS_DEFAULTS.REQUEST_TIMEOUT_MS / 1000} s`
		: `failed (${error instanceof Error ? error.message : String(error)})`

/**
 * Hard cap on a crawl4ai reply. The page markdown arrives inside JSON, which
 * cannot be parsed once cut, so a bigger reply is an error, not a truncation.
 */
const MAX_CRAWL4AI_REPLY_BYTES = 8 * 1024 * 1024

/**
 * Corrective text when the crawl4ai backend cannot be used as configured, or
 * undefined when it can (or is not selected). Checked before approval.
 */
export function webFetchConfigError(config: ResolvedWebToolsConfig): string | undefined {
	if (config.fetchBackend !== "crawl4ai") {
		return undefined
	}
	if (!config.crawl4aiBaseUrl) {
		return "web_fetch is set to read pages through crawl4ai, but no crawl4ai server URL is configured; ask the user to set the crawl4ai server URL in Settings > Web tools, or continue without the page contents"
	}
	if (!/^https?:\/\//i.test(config.crawl4aiBaseUrl)) {
		return `web_fetch crawl4ai server URL "${config.crawl4aiBaseUrl}" is not an http(s) URL; ask the user to set the crawl4ai server URL in Settings > Web tools, or continue without the page contents`
	}
	return undefined
}

/** The first line of a FastAPI `{"detail": "..."}` error body, or "" when there is none. */
function firstDetailLine(body: string): string {
	try {
		const detail = (JSON.parse(body) as { detail?: unknown }).detail
		return typeof detail === "string" ? detail.split("\n")[0].trim() : ""
	} catch {
		// A proxy in front of the server answers with HTML.
		return ""
	}
}

/**
 * Fetches a single URL and converts it to markdown.
 *
 * Guards, in order: URL must be absolute http(s) pointing at a public address;
 * every redirect hop is re-validated; one abort signal covers the request AND
 * the body read, so a slow-drip server cannot hang the tool; the content type
 * must be text-like (sniffed when the header is missing); the body read stops
 * at twice the markdown budget; the markdown is capped at the configured
 * budget with a truncation notice.
 */
/** Every address a hostname resolves to. */
export type ResolveHost = (hostname: string) => Promise<string[]>

const resolveWithSystemDns: ResolveHost = async (hostname) =>
	(await dns.lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address)

/**
 * Sends one request hop. `addresses` are what the guard vetted for the URL's
 * host: empty for an IP literal or a name that did not resolve.
 */
export type SendRequest = (url: string, init: RequestInit, addresses: string[]) => Promise<Response>

/** VS Code: its proxy-agent fetch patch drops a custom dispatcher, so the name is resolved again. */
const sendUnpinned: SendRequest = (url, init) => fetch(url, init)

/** A `lookup` that answers with the vetted addresses and never asks DNS again. */
function lookupFrom(addresses: string[]): LookupFunction {
	return (hostname, options, callback) => {
		if (addresses.length === 0) {
			callback(Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND" }), "", 0)
			return
		}
		const entries = addresses.map((address) => ({ address, family: isIP(address) }))
		if (options.all) {
			callback(null, entries)
		} else {
			callback(null, entries[0].address, entries[0].family)
		}
	}
}

/**
 * CLI: connects to the vetted addresses, so a DNS server that answers
 * differently the second time (rebinding) cannot redirect the request. Host
 * and TLS server name stay the URL's hostname.
 */
export const sendPinned: SendRequest = async (url, init, addresses) => {
	const dispatcher = new Agent({ connect: { lookup: lookupFrom(addresses) } })
	try {
		const response = await undiciFetch(url, { ...(init as UndiciRequestInit), dispatcher })
		return response as unknown as Response
	} finally {
		// Graceful: waits until the body has been read or cancelled.
		void dispatcher.close()
	}
}

export class WebFetchService {
	constructor(
		private readonly config: ResolvedWebToolsConfig,
		private readonly resolveHost: ResolveHost = resolveWithSystemDns,
		private readonly send: SendRequest = readCliRuntimeEnv(process.env).isCliRuntime ? sendPinned : sendUnpinned,
	) {}

	async fetch(rawUrl: string): Promise<WebFetchResult> {
		const url = this.parseUrl(rawUrl)

		// ONE controller and ONE timer for the whole operation. The timer is
		// cleared only after the body has been read, so a server that sends
		// headers instantly and then drips the body still hits the deadline.
		const controller = new AbortController()
		const timer = setTimeout(() => controller.abort(), WEB_TOOLS_DEFAULTS.REQUEST_TIMEOUT_MS)

		try {
			return this.config.fetchBackend === "crawl4ai"
				? await this.fetchWithCrawl4ai(url, controller.signal)
				: await this.fetchDirect(url, controller.signal)
		} catch (error) {
			throw this.asToolError(error, url)
		} finally {
			clearTimeout(timer)
		}
	}

	/**
	 * Asks the crawl4ai server for the page's main content as markdown. The
	 * server fetches and renders the page itself, so no DNS check or redirect
	 * handling happens here, and the server URL (usually on the LAN) is not
	 * subject to the public-address guard.
	 */
	private async fetchWithCrawl4ai(url: string, signal: AbortSignal): Promise<WebFetchResult> {
		const base = this.config.crawl4aiBaseUrl.replace(/\/+$/, "")
		const token = this.config.crawl4aiApiToken

		let response: Response
		let reply: BodyReadResult
		try {
			response = await fetch(`${base}/md`, {
				method: "POST",
				signal,
				headers: {
					"Content-Type": "application/json",
					Accept: "application/json",
					...(token ? { Authorization: `Bearer ${token}` } : {}),
				},
				body: JSON.stringify({ url, f: "fit" }),
			})
			reply = await readUpTo(response, MAX_CRAWL4AI_REPLY_BYTES)
		} catch (error) {
			throw new WebFetchError(
				`web_fetch failed: the crawl4ai server at ${base} did not answer for ${url}, the request ${describeFailure(error)}; tell the user or continue without the page contents`,
			)
		}

		if (response.status === 401) {
			throw new WebFetchError(
				`web_fetch failed: the crawl4ai server at ${base} rejected the API token (HTTP 401); ask the user to check the crawl4ai token in Settings > Web tools, or continue without the page contents`,
			)
		}

		if (!response.ok) {
			const detail = firstDetailLine(reply.text)
			throw new WebFetchError(
				`web_fetch failed: the crawl4ai server at ${base} answered HTTP ${response.status} for ${url}${detail ? ` (${detail})` : ""}; tell the user or continue without the page contents`,
			)
		}

		if (reply.stoppedEarly) {
			throw new WebFetchError(
				`web_fetch failed: the crawl4ai server at ${base} sent more than ${MAX_CRAWL4AI_REPLY_BYTES} bytes for ${url}; fetch a more specific URL or continue without it`,
			)
		}

		let markdown: unknown
		try {
			markdown = (JSON.parse(reply.text) as { markdown?: unknown }).markdown
		} catch {
			// Reported below together with a JSON reply of the wrong shape.
		}
		if (typeof markdown !== "string") {
			throw new WebFetchError(
				`web_fetch failed: ${base} did not answer like a crawl4ai server (no page markdown in the reply); ask the user to check the crawl4ai server URL in Settings > Web tools, or continue without the page contents`,
			)
		}

		const { text, truncated, bytes } = truncateToBytes(markdown, this.config.maxFetchBytes)
		return { url, markdown: text, truncated, totalBytes: bytes }
	}

	/** Downloads the page itself and converts the HTML to markdown. */
	private async fetchDirect(url: string, signal: AbortSignal): Promise<WebFetchResult> {
		const { response, finalUrl } = await this.requestFollowingRedirects(url, signal)

		if (!response.ok) {
			throw new WebFetchError(
				`web_fetch got HTTP ${response.status} for ${finalUrl}; check the URL or continue without the page contents`,
			)
		}

		const contentType = (response.headers.get("content-type") ?? "").toLowerCase().split(";")[0].trim()

		if (contentType && !isHtmlContentType(contentType) && !isTextContentType(contentType)) {
			throw new WebFetchError(
				`web_fetch cannot read "${contentType}" content at ${finalUrl}: only HTML and text responses are supported. Find an HTML version of this resource or continue without it.`,
			)
		}

		const { text: body, stoppedEarly } = await this.readBody(response, finalUrl)

		// A missing content-type is not a free pass: sniff the payload and
		// reject it exactly like a declared binary type would be.
		let treatAsHtml = isHtmlContentType(contentType)

		if (!contentType) {
			const kind = sniffBodyKind(body)
			if (kind === "binary") {
				throw new WebFetchError(
					`web_fetch got binary data with no content-type at ${finalUrl}: only HTML and text responses are supported. Find an HTML version of this resource or continue without it.`,
				)
			}
			treatAsHtml = kind === "html"
		}

		const markdown = treatAsHtml ? htmlToMarkdown(body) : body.trim()

		const { text, truncated, bytes } = truncateToBytes(markdown, this.config.maxFetchBytes, stoppedEarly)

		return { url: finalUrl, markdown: text, truncated, totalBytes: bytes }
	}

	/**
	 * Normalizes anything thrown during the fetch into a `WebFetchError` whose
	 * message is corrective text. Aborts become the timeout message regardless
	 * of whether they happened during the request or the body read.
	 */
	private asToolError(error: unknown, url: string): WebFetchError {
		if (error instanceof WebFetchError) {
			return error
		}

		return new WebFetchError(
			`web_fetch ${describeFailure(error)} for ${url}; tell the user or continue without the page contents`,
		)
	}

	/** Validates and normalizes the model-supplied URL. */
	private parseUrl(rawUrl: string): string {
		const trimmed = rawUrl.trim()

		let parsed: URL
		try {
			parsed = new URL(trimmed)
		} catch {
			throw new WebFetchError(
				`web_fetch needs an absolute http(s) URL; "${trimmed}" is not one. Retry with a full URL such as https://example.com/page.`,
			)
		}

		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			throw new WebFetchError(
				`web_fetch only supports http and https; "${trimmed}" uses "${parsed.protocol}". Retry with an http(s) URL.`,
			)
		}

		const blocked = assertPublicHttpUrl(parsed)
		if (blocked) {
			throw refusal(parsed, blocked)
		}

		return parsed.toString()
	}

	/**
	 * Rejects targets on the local machine or a private network, by name and by
	 * every address the name resolves to, and returns those vetted addresses.
	 * Rethrows the guard's reason as a `WebFetchError` so the model gets
	 * corrective text. A name that does not resolve gives no addresses and is
	 * left to the request, which then fails on its own.
	 */
	private async assertAllowedTarget(parsed: URL): Promise<string[]> {
		const blocked = assertPublicHttpUrl(parsed)
		if (blocked) {
			throw refusal(parsed, blocked)
		}
		if (isIpLiteral(parsed.hostname)) {
			return []
		}

		let addresses: string[]
		try {
			addresses = await this.resolveHost(parsed.hostname)
		} catch {
			return []
		}
		for (const address of addresses) {
			const reason = blockedAddressReason(address)
			if (reason) {
				throw refusal(parsed, `"${parsed.hostname}" resolves to ${address}, and ${reason}`)
			}
		}
		return addresses
	}

	/**
	 * Performs the request with `redirect: "manual"` so every hop is visible
	 * and can be re-validated. Following redirects inside `fetch` would let a
	 * public URL bounce to `169.254.169.254` without the guard ever seeing it.
	 */
	private async requestFollowingRedirects(
		startUrl: string,
		signal: AbortSignal,
	): Promise<{ response: Response; finalUrl: string }> {
		let currentUrl = startUrl

		for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
			const addresses = await this.assertAllowedTarget(new URL(currentUrl))
			const init: RequestInit = {
				signal,
				redirect: "manual",
				headers: {
					Accept: "text/html,application/xhtml+xml,text/plain;q=0.8,*/*;q=0.5",
					"User-Agent": BROWSER_USER_AGENT,
				},
			}
			const response = await this.send(currentUrl, init, addresses)

			const location = REDIRECT_STATUSES.has(response.status) ? response.headers.get("location") : null

			if (!location) {
				// `response.url` is empty under `redirect: "manual"` in some
				// runtimes, so the URL we actually requested is the truth.
				return { response, finalUrl: currentUrl }
			}

			let next: URL
			try {
				next = new URL(location, currentUrl)
			} catch {
				throw new WebFetchError(
					`web_fetch got an unusable redirect target "${location}" from ${currentUrl}; check the URL or continue without the page contents`,
				)
			}

			if (next.protocol !== "http:" && next.protocol !== "https:") {
				throw new WebFetchError(
					`web_fetch refused a redirect from ${currentUrl} to "${next.toString()}": only http and https are supported. Continue without the page contents.`,
				)
			}

			const blocked = assertPublicHttpUrl(next)
			if (blocked) {
				throw refusal(next, blocked)
			}

			currentUrl = next.toString()
		}

		throw new WebFetchError(
			`web_fetch gave up after ${MAX_REDIRECT_HOPS} redirects starting at ${startUrl}; the URL probably loops. Try a direct link or continue without it.`,
		)
	}

	/** Reads the page body up to twice the markdown budget, refusing a declared size far beyond it. */
	private async readBody(response: Response, url: string): Promise<BodyReadResult> {
		const readBudget = this.config.maxFetchBytes * 2
		const declaredLength = Number(response.headers.get("content-length") ?? "")

		if (Number.isFinite(declaredLength) && declaredLength > readBudget * 4) {
			throw new WebFetchError(
				`web_fetch refused ${url}: the page is ${declaredLength} bytes, far beyond the ${this.config.maxFetchBytes} byte budget. Fetch a more specific URL or continue without it.`,
			)
		}

		return readUpTo(response, readBudget)
	}
}
