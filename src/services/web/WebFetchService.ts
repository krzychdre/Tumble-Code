import { promises as dns } from "dns"
import { isIP, type LookupFunction } from "net"
import { extname } from "path"

import TurndownService from "turndown"
import { Agent, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from "undici"

import { readCliRuntimeEnv, WEB_TOOLS_DEFAULTS, type ResolvedWebToolsConfig } from "@tumble-code/types"

import { getDocumentTextExtractor } from "../../integrations/misc/extract-text"

import { assertPublicHttpUrl, blockedAddressReason, isIpLiteral } from "./addressGuard"
import { declaredCharset, readBodyCapped, readBytesCapped, type BodyReadResult } from "./boundedBody"
import { unpacksToMoreThan } from "./unpackedSize"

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

/** crawl4ai answered that it could not read the target. */
class Crawl4aiReadError extends WebFetchError {
	constructor(
		message: string,
		readonly httpStatus?: number,
	) {
		super(message)
	}
}

/** Result of a successful fetch. */
export interface WebFetchResult {
	/** Final URL after redirects; the requested URL when crawl4ai read the page. */
	url: string
	/** The whole converted markdown; the tool-result spill policy decides what stays inline. */
	markdown: string
}

/** The tool error for a target web_fetch must not reach. */
function refusal(url: URL, reason: string): WebFetchError {
	return new WebFetchError(
		`web_fetch refused "${url.toString()}": ${reason}. web_fetch only reaches public internet addresses. Ask the user to fetch this themselves, or continue without it.`,
	)
}

/** The tool error for a target that answered with an error status. */
function httpStatusError(status: number, url: string): WebFetchError {
	return new WebFetchError(
		`web_fetch got HTTP ${status} for ${url}; check the URL or continue without the page contents`,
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
 * Content types that can be turned into readable text, next to the documents
 * below. Anything else (images, archives) is rejected with a clear error rather
 * than dumped into the conversation as mojibake.
 */
const HTML_CONTENT_TYPES = ["text/html", "application/xhtml+xml", "application/xhtml"]

const isHtmlContentType = (contentType: string): boolean =>
	HTML_CONTENT_TYPES.some((type) => contentType.startsWith(type))

const isTextContentType = (contentType: string): boolean =>
	contentType.startsWith("text/") ||
	contentType.startsWith("application/json") ||
	contentType.startsWith("application/xml")

const isNonHtmlText = (contentType: string): boolean =>
	isTextContentType(contentType) && !isHtmlContentType(contentType)

/** Statuses that say the page does not exist, whoever asks for it. */
const MISSING_PAGE_STATUSES = new Set([404, 410])

/** crawl4ai error statuses for which a direct HTML read is tried as a fallback. */
const CRAWL4AI_FALLBACK_STATUSES = new Set([502, 503, 504])

/** The file extension that names the text extractor of each document type. */
const DOCUMENT_EXTENSIONS: Record<string, string | undefined> = {
	"application/pdf": ".pdf",
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
}

const urlExtension = (url: string): string => extname(new URL(url).pathname).toLowerCase()

/** The response's content type without parameters, or "" when the header is missing. */
const mediaType = (response: Response): string =>
	(response.headers.get("content-type") ?? "").toLowerCase().split(";")[0].trim()

/** How to read a document response. */
interface DocumentType {
	extractText: (data: Buffer) => Promise<string>
	/** Word and Excel files are ZIP archives. */
	isArchive: boolean
}

/**
 * The document type of a PDF, Word or Excel response, or undefined for
 * anything else. File hosts (GitHub raw, S3) often serve documents as a generic
 * octet-stream; then the URL's extension decides.
 */
function documentTypeOf(response: Response, url: string): DocumentType | undefined {
	const contentType = mediaType(response)
	const extension = contentType.endsWith("/octet-stream")
		? urlExtension(url)
		: (DOCUMENT_EXTENSIONS[contentType] ?? "")
	const extractText = getDocumentTextExtractor(extension)
	return extractText && { extractText, isArchive: extension !== ".pdf" }
}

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
 * Hard cap on the raw body the direct path downloads, so a huge or endless
 * response cannot exhaust memory. Equal to the artifact store's
 * `MAX_ARTIFACT_BYTES`: a spilled result never keeps more than that anyway.
 */
const MAX_DIRECT_BODY_BYTES = 10 * 1024 * 1024

/**
 * Hard cap on a downloaded document. Higher than the page cap: most of a PDF is
 * images and fonts, and only its text is kept.
 */
const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024

/**
 * Hard cap on what a Word or Excel file unpacks to, so a small hostile archive
 * cannot exhaust memory. Reading a 200 MB workbook peaks near 3 GB.
 */
const MAX_UNPACKED_DOCUMENT_BYTES = 200 * 1024 * 1024

const megabytes = (bytes: number): string => `${bytes / (1024 * 1024)} MB`

/** Ends the markdown of a page whose download stopped at the cap. */
const DOWNLOAD_CAP_NOTICE = `\n\n[Truncated: the page is larger than the ${megabytes(MAX_DIRECT_BODY_BYTES)} web_fetch downloads, so this is only its beginning. Fetch a more specific URL if you need the rest.]`

const isAbort = (error: unknown): boolean =>
	error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")

/** "timed out after 90 s" or "failed (<reason>)", for the transport error texts. */
const describeFailure = (error: unknown): string =>
	isAbort(error)
		? `timed out after ${WEB_TOOLS_DEFAULTS.FETCH_TIMEOUT_MS / 1000} s`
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

/**
 * File types crawl4ai's page reader (`/md`) refuses to open, with the `/crawl`
 * options that read them. A PDF is parsed without the browser; XML opens in a
 * browser without `text_mode`, which blocks it by extension.
 */
const CRAWL4AI_FILE_OPTIONS: Record<string, object | undefined> = {
	".pdf": {
		crawler_config: {
			type: "CrawlerRunConfig",
			params: { scraping_strategy: { type: "PDFContentScrapingStrategy", params: {} } },
		},
	},
	".xml": { browser_config: { type: "BrowserConfig", params: { text_mode: false } } },
}

/**
 * One entry of a crawl4ai `/crawl` reply, reduced to what a file read needs.
 * `status_code` is the target's own; it is null for a failed PDF download.
 * `success` says only that text was read, also when it is the text of a 404 page.
 */
type Crawl4aiFileResult = { status_code: number | null; redirected_status_code?: number | null } & (
	{ success: true; markdown: { raw_markdown: string } } | { success: false; error_message: string }
)

/** The `Error: ...` line of a crawl4ai traceback, or the first line of a plain message. */
const crawlErrorReason = (message: string): string => /^Error: (.*)$/m.exec(message)?.[1] ?? message.split("\n")[0]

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

/**
 * Fetches a single URL and converts it to markdown.
 *
 * Guards, in order: URL must be absolute http(s) pointing at a public address;
 * every redirect hop is re-validated; one abort signal covers the request AND
 * the body read, so a slow-drip server cannot hang the tool; the content type
 * must be text-like (sniffed when the header is missing) or a PDF, Word or
 * Excel document; a page body read stops at `MAX_DIRECT_BODY_BYTES` and the
 * markdown then ends with a notice.
 */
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
		const timer = setTimeout(() => controller.abort(), WEB_TOOLS_DEFAULTS.FETCH_TIMEOUT_MS)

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
	 * Reads the URL through the crawl4ai server. The initial target passes the
	 * same guard as a direct read, but server-side redirects are followed by
	 * `crawl4ai` itself because `/md` does not report where the browser ended up.
	 * Operators MUST constrain server-side redirects/egress at the `crawl4ai`
	 * proxy or network layer (e.g. firewall rules blocking loopback, RFC 1918,
	 * and link-local/metadata ranges). The server URL (usually on the LAN) is
	 * not subject to the guard.
	 */
	private async fetchWithCrawl4ai(url: string, signal: AbortSignal): Promise<WebFetchResult> {
		await this.assertAllowedTarget(new URL(url))

		const fileOptions = CRAWL4AI_FILE_OPTIONS[urlExtension(url)]
		try {
			return {
				url,
				markdown: fileOptions
					? await this.readFileWithCrawl4ai(url, fileOptions, signal)
					: await this.readPageWithCrawl4ai(url, signal),
			}
		} catch (error) {
			if (error instanceof Crawl4aiReadError) {
				return await this.fetchDirectAfter(error, url, signal)
			}
			throw error
		}
	}

	/**
	 * crawl4ai reports several readable or missing targets like any failed page:
	 * its browser cannot open a document (Word, Excel, a PDF whose URL does not
	 * say so), and it takes a very short text, also the body of a 404, for a
	 * block page. Asks the target itself: reads a document or plain text here,
	 * reports a missing page as such, and rethrows `pageError` for anything else.
	 */
	private async fetchDirectAfter(
		pageError: Crawl4aiReadError,
		url: string,
		signal: AbortSignal,
	): Promise<WebFetchResult> {
		const { response, finalUrl } = await this.requestFollowingRedirects(url, signal).catch(() => {
			throw pageError
		})
		if (response.ok) {
			if (documentTypeOf(response, finalUrl) || isNonHtmlText(mediaType(response))) {
				return this.readResponse(response, finalUrl)
			}
			if (pageError.httpStatus !== undefined && CRAWL4AI_FALLBACK_STATUSES.has(pageError.httpStatus)) {
				const result = await this.readResponse(response, finalUrl)
				if (result.markdown.trim().length > 0) {
					return result
				}
				throw pageError
			}
		}
		await response.body?.cancel?.().catch(() => {})
		throw MISSING_PAGE_STATUSES.has(response.status) ? httpStatusError(response.status, finalUrl) : pageError
	}

	/** The main content of a page rendered in the server's browser. */
	private async readPageWithCrawl4ai(url: string, signal: AbortSignal): Promise<string> {
		const reply = (await this.postToCrawl4ai("/md", { url, f: "fit" }, url, signal)) as { markdown?: unknown }
		if (typeof reply.markdown !== "string") {
			throw this.notCrawl4aiError()
		}
		return reply.markdown
	}

	/**
	 * The text of a file `/md` cannot open. A failed read still answers HTTP 200,
	 * with `success: false`. Note: server-side redirects during the download are
	 * followed by `crawl4ai` and must be constrained at the `crawl4ai` proxy or
	 * network layer.
	 */
	private async readFileWithCrawl4ai(url: string, options: object, signal: AbortSignal): Promise<string> {
		const reply = (await this.postToCrawl4ai("/crawl", { urls: [url], ...options }, url, signal)) as {
			results?: Crawl4aiFileResult[]
		}
		const result = reply.results?.[0]
		if (!result) {
			throw this.notCrawl4aiError()
		}
		// After a redirect `status_code` is the first answer's (307); servers before 0.8.5 send nothing else.
		const status = result.redirected_status_code ?? result.status_code
		if (status && MISSING_PAGE_STATUSES.has(status)) {
			throw httpStatusError(status, url)
		}
		if (!result.success) {
			throw new WebFetchError(
				`web_fetch could not read the file at ${url} (${crawlErrorReason(result.error_message)}); check that the URL is a direct link to the file and not a page that shows it, or continue without it`,
			)
		}
		// `/crawl` leaves `fit_markdown` empty.
		return result.markdown.raw_markdown
	}

	/** Posts to the crawl4ai server and returns the parsed JSON reply; `url` is the target named in errors. */
	private async postToCrawl4ai(path: string, body: object, url: string, signal: AbortSignal): Promise<unknown> {
		const base = this.crawl4aiBase()
		const token = this.config.crawl4aiApiToken

		let response: Response
		let reply: BodyReadResult
		try {
			response = await fetch(`${base}${path}`, {
				method: "POST",
				signal,
				headers: {
					"Content-Type": "application/json",
					Accept: "application/json",
					...(token ? { Authorization: `Bearer ${token}` } : {}),
				},
				body: JSON.stringify(body),
			})
			reply = await readBodyCapped(response, MAX_CRAWL4AI_REPLY_BYTES)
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
			throw new Crawl4aiReadError(
				`web_fetch failed: the crawl4ai server at ${base} answered HTTP ${response.status} for ${url}${detail ? ` (${detail})` : ""}; tell the user or continue without the page contents`,
				response.status,
			)
		}

		if (reply.stoppedEarly) {
			throw new WebFetchError(
				`web_fetch failed: the crawl4ai server at ${base} sent more than ${MAX_CRAWL4AI_REPLY_BYTES} bytes for ${url}; fetch a more specific URL or continue without it`,
			)
		}

		try {
			return JSON.parse(reply.text)
		} catch {
			throw this.notCrawl4aiError()
		}
	}

	private crawl4aiBase(): string {
		return this.config.crawl4aiBaseUrl.replace(/\/+$/, "")
	}

	private notCrawl4aiError(): WebFetchError {
		return new WebFetchError(
			`web_fetch failed: ${this.crawl4aiBase()} did not answer like a crawl4ai server (no page markdown in the reply); ask the user to check the crawl4ai server URL in Settings > Web tools, or continue without the page contents`,
		)
	}

	/** Downloads the target itself and converts the HTML or the document to text. */
	private async fetchDirect(url: string, signal: AbortSignal): Promise<WebFetchResult> {
		const { response, finalUrl } = await this.requestFollowingRedirects(url, signal)

		if (!response.ok) {
			await response.body?.cancel?.().catch(() => {})
			throw httpStatusError(response.status, finalUrl)
		}

		return this.readResponse(response, finalUrl)
	}

	/** Converts the body of a successful response to text, by its content type. */
	private async readResponse(response: Response, finalUrl: string): Promise<WebFetchResult> {
		const documentType = documentTypeOf(response, finalUrl)
		if (documentType) {
			return { url: finalUrl, markdown: await this.readDocument(response, finalUrl, documentType) }
		}

		const contentType = mediaType(response)

		if (contentType && !isHtmlContentType(contentType) && !isTextContentType(contentType)) {
			await response.body?.cancel?.().catch(() => {})
			throw new WebFetchError(
				`web_fetch cannot read "${contentType}" content at ${finalUrl}: only HTML, text, PDF, .docx and .xlsx responses are supported. Find an HTML version of this resource or continue without it.`,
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
					`web_fetch got binary data with no content-type at ${finalUrl}: only HTML, text, PDF, .docx and .xlsx responses are supported. Find an HTML version of this resource or continue without it.`,
				)
			}
			treatAsHtml = kind === "html"
		}

		const markdown = treatAsHtml ? htmlToMarkdown(body) : body.trim()

		return { url: finalUrl, markdown: stoppedEarly ? `${markdown}${DOWNLOAD_CAP_NOTICE}` : markdown }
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

		return parsed.toString()
	}

	/**
	 * Rejects targets on the local machine or a private network, by name and by
	 * every address the name resolves to, and returns those vetted addresses.
	 * Rethrows the guard's reason as a `WebFetchError` so the model gets
	 * corrective text. Fails closed when DNS resolution fails so unverified
	 * targets can never slip through to an unpinned request.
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
		} catch (error) {
			throw new WebFetchError(
				`web_fetch could not resolve "${parsed.hostname}" (${error instanceof Error ? error.message : String(error)}); check the hostname or continue without the page contents.`,
			)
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

			await response.body?.cancel?.().catch(() => {})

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

	/** Refuses a response that declares more bytes than web_fetch downloads. */
	private async assertDeclaredSize(response: Response, url: string, cap: number): Promise<void> {
		const declaredLength = Number(response.headers.get("content-length") ?? "")

		if (Number.isFinite(declaredLength) && declaredLength > cap) {
			await response.body?.cancel?.().catch(() => {})
			throw this.tooLargeError(url, `${declaredLength} bytes, more than`, cap)
		}
	}

	private tooLargeError(url: string, size: string, cap: number): WebFetchError {
		return new WebFetchError(
			`web_fetch refused ${url}: the page is ${size} the ${megabytes(cap)} web_fetch downloads. Fetch a more specific URL or continue without it.`,
		)
	}

	/** Downloads a document whole, because a cut one cannot be parsed, and extracts its text. */
	private async readDocument(response: Response, url: string, type: DocumentType): Promise<string> {
		await this.assertDeclaredSize(response, url, MAX_DOCUMENT_BYTES)

		const { bytes, stoppedEarly } = await readBytesCapped(response, MAX_DOCUMENT_BYTES)
		if (stoppedEarly) {
			throw this.tooLargeError(url, "larger than", MAX_DOCUMENT_BYTES)
		}
		if (type.isArchive && (await unpacksToMoreThan(bytes, MAX_UNPACKED_DOCUMENT_BYTES))) {
			throw new WebFetchError(
				`web_fetch refused ${url}: the document unpacks to more than the ${megabytes(MAX_UNPACKED_DOCUMENT_BYTES)} web_fetch reads. Continue without it.`,
			)
		}
		return (await type.extractText(bytes)).trim()
	}

	/** Reads the page body up to the download cap, refusing a page that declares more. */
	private async readBody(response: Response, url: string): Promise<BodyReadResult> {
		await this.assertDeclaredSize(response, url, MAX_DIRECT_BODY_BYTES)

		// A page's declared charset is honoured: a Polish page served as
		// iso-8859-2 would otherwise reach the model as replacement characters.
		return readBodyCapped(response, MAX_DIRECT_BODY_BYTES, declaredCharset(response.headers.get("content-type")))
	}
}
