/*
 * Lightweight read-only renderer for a Tumble Code task conversation.
 *
 * Input: a ClineMessage[] (packages/types/src/message.ts) embedded as JSON in
 * #messages-data. Each message is a {type:"ask"|"say", ask?, say?, text?, ...}.
 * We render a vertical list of rows — the same flow as the extension chat —
 * classifying each message into a role for styling. Markdown is rendered with
 * marked and sanitized with DOMPurify (content can come from public shares).
 */
;(function () {
	"use strict"

	marked.setOptions({ breaks: true, gfm: true })

	function md(text) {
		if (!text) return ""
		if (String(text).length > MAX_MARKDOWN_CHARS) return plainText(text)
		const math = extractMath(String(text))
		// Counted with the formulas taken out: TeX is all backslashes.
		if (inlineMarksExceed(math.text, MAX_INLINE_MARKS)) return plainText(text)
		const html = marked.parse(math.text).replace(MATH_PLACEHOLDER_RE, function (_, i) {
			return mathHtml(math.formulas[Number(i)])
		})
		// Raw HTML in a message passes through marked; thousands of unclosed tags
		// nest that deep, and sanitizing such a tree takes the page seconds per
		// row. No real answer nests like that: show it as the text it is.
		if (htmlNestsDeeperThan(html, MAX_HTML_DEPTH)) return plainText(text)
		return DOMPurify.sanitize(html).replace(MERMAID_BLOCK_RE, mermaidHtml)
	}

	// A row marked would take seconds to format is shown as the text it is.
	// marked's emphasis, escape and raw-HTML handling cost grows with the
	// square of the marks in one run of inline text ("*a " 8 000 times in one
	// paragraph: 5 s), so the marks of each paragraph, table row and list item
	// are counted first; real answers stay far below the limit.
	const MAX_MARKDOWN_CHARS = 512 * 1024
	const MAX_INLINE_MARKS = 200
	const INLINE_MARK_RE = /[*_\\]|<(?=[A-Za-z/!])/g
	const BLOCK_START_RE = /^\s*(?:$|\||[-*+] |\d+[.)] |#)/
	const FENCE_RE = /^ {0,3}(```|~~~)/

	function inlineMarksExceed(text, limit) {
		let fence = null
		let marks = 0
		for (const line of text.split("\n")) {
			const opened = FENCE_RE.exec(line)
			if (opened) {
				fence = fence === null ? opened[1] : fence === opened[1] ? null : fence
				marks = 0
				continue
			}
			if (fence !== null) continue
			if (BLOCK_START_RE.test(line)) marks = 0
			const found = line.match(INLINE_MARK_RE)
			if (found && (marks += found.length) > limit) return true
		}
		return false
	}

	// One line of Markdown (a suggested answer), with the same guards as md().
	const MAX_INLINE_CHARS = 4096

	function mdInline(text) {
		const s = String(text || "")
		if (s.length > MAX_INLINE_CHARS || inlineMarksExceed(s, MAX_INLINE_MARKS)) return escapeHtml(s)
		return DOMPurify.sanitize(marked.parseInline(s))
	}

	function plainText(text) {
		return '<pre class="plain-text"><code>' + escapeHtml(text) + "</code></pre>"
	}

	const MAX_HTML_DEPTH = 256
	const HTML_TAG_RE = /<(\/?)([a-zA-Z][\w:-]*)[^<>]*?(\/?)>/g
	const VOID_ELEMENTS = new Set([
		"area",
		"base",
		"br",
		"col",
		"embed",
		"hr",
		"img",
		"input",
		"link",
		"meta",
		"source",
		"track",
		"wbr",
	])

	// Whether the elements of html, counted as the browser would open them,
	// nest deeper than limit. One pass over the tags.
	function htmlNestsDeeperThan(html, limit) {
		let depth = 0
		HTML_TAG_RE.lastIndex = 0
		let m
		while ((m = HTML_TAG_RE.exec(html)) !== null) {
			if (m[1]) depth = Math.max(0, depth - 1)
			else if (!m[3] && !VOID_ELEMENTS.has(m[2].toLowerCase()) && ++depth > limit) return true
		}
		return false
	}

	// Mermaid (plan: 2026-10-12 cloud web mermaid). A ```mermaid fence is drawn
	// as an <img> of the SVG mermaid lays out, not as inline SVG: the SVG carries
	// a <style> element, which the panel's CSP (style-src 'self') refuses, while
	// an image is its own document that runs no script. mermaid.min.js (5 MB)
	// loads on the first diagram. Drawing is asynchronous, so md() shows the
	// source until the diagram is ready, then the rows showing that source are
	// updated; later renders of the same source take it from the cache, which
	// keeps a streaming row's HTML stable between chunks.
	const MERMAID_BLOCK_RE = /<pre><code class="language-mermaid">([\s\S]*?)<\/code><\/pre>/g
	const MERMAID_URL = (function () {
		const src = document.currentScript && document.currentScript.src
		return src ? src.replace(/render\.js(\?|$)/, "vendor/mermaid/mermaid.min.js$1") : null
	})()
	const diagrams = {} // theme + "\n" + source -> { img } | { failed: true }
	const diagramQueue = []
	let mermaidLoad = null
	let drawing = false

	function decodeHtml(html) {
		const t = document.createElement("textarea")
		t.innerHTML = html
		return t.value
	}

	function pageTheme() {
		const set = document.documentElement.getAttribute("data-theme")
		if (set) return set === "light" ? "default" : "dark"
		return window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches ? "default" : "dark"
	}

	function mermaidHtml(block, escaped) {
		const source = decodeHtml(escaped).trim()
		const done = diagrams[pageTheme() + "\n" + source]
		if (done && done.img) return '<div class="mermaid-diagram">' + done.img + "</div>"
		if (!done && source) queueDiagram(source)
		return block
	}

	function queueDiagram(source) {
		if (!MERMAID_URL || diagramQueue.indexOf(source) !== -1) return
		diagramQueue.push(source)
		if (!mermaidLoad) {
			mermaidLoad = new Promise(function (resolve, reject) {
				const s = document.createElement("script")
				s.src = MERMAID_URL
				s.onload = resolve
				s.onerror = reject
				document.head.appendChild(s)
			})
		}
		mermaidLoad.then(drawNext, function () {
			diagramQueue.length = 0
		})
	}

	// One diagram at a time (mermaid keeps global state while it lays out), and
	// only sources still on the page: a streaming fence queues every chunk.
	function drawNext() {
		if (drawing || !diagramQueue.length) return
		const source = diagramQueue.shift()
		const blocks = Array.prototype.filter.call(
			document.querySelectorAll("pre > code.language-mermaid"),
			function (c) {
				return c.textContent.trim() === source
			},
		)
		if (!blocks.length) {
			drawNext()
			return
		}
		drawing = true
		const theme = pageTheme()
		mermaid.initialize({
			startOnLoad: false,
			securityLevel: "strict",
			theme: theme,
			htmlLabels: false,
			flowchart: { htmlLabels: false },
		})
		const id = "mermaid-" + Math.random().toString(36).slice(2)
		// parse() first: render() of a bad diagram leaves its "Syntax error"
		// picture at the end of <body>.
		Promise.resolve(mermaid.parse(source, { suppressErrors: true }))
			.then(function (valid) {
				if (!valid) throw new Error("not a diagram")
				return mermaid.render(id, source)
			})
			.then(
				function (out) {
					const img = diagramImg(out.svg)
					diagrams[theme + "\n" + source] = { img: img }
					blocks.forEach(function (c) {
						const wrap = document.createElement("div")
						wrap.className = "mermaid-diagram"
						wrap.innerHTML = img
						c.parentNode.replaceWith(wrap)
					})
				},
				function () {
					// Not a valid diagram (or one still streaming): the source stays.
					diagrams[theme + "\n" + source] = { failed: true }
				},
			)
			.then(function () {
				const leftover = document.getElementById("d" + id)
				if (leftover) leftover.remove()
				drawing = false
				drawNext()
			})
	}

	// The SVG's size from its viewBox: mermaid writes width="100%", which an
	// image cannot resolve, so it would shrink to a default 300x150.
	function diagramImg(svg) {
		const box = /viewBox="[-\d.]+ [-\d.]+ ([\d.]+) ([\d.]+)"/.exec(svg)
		let sized = svg
		if (box) {
			sized = svg.replace(/<svg([^>]*?) width="100%"/, '<svg$1 width="' + box[1] + '" height="' + box[2] + '"')
		}
		return (
			'<img class="mermaid-img" alt="Mermaid diagram" src="data:image/svg+xml;charset=utf-8,' +
			encodeURIComponent(sized) +
			'">'
		)
	}

	// Images a message points to by workspace path (plan: 2026-10-12 cloud web
	// task images). `![chart](monitoring/x.png)` names a file on the user's
	// machine; the client uploads it, and the page asks the server for it by the
	// message's ts and the path as written (decodeURI of what marked put in src).
	// The base comes from #conversation's data-image-base: the owner page and
	// the shared page answer under different URLs. A src with a scheme
	// (http:, data:, blob:, ...), a protocol-relative one and the panel's own
	// URLs are left alone; anything else, absolute filesystem paths included,
	// is the model's local path. A drive letter ("C:\x.png") is a path too.
	const PANEL_URL_RE = /^\/(app|shared|static)\//
	const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/
	const DRIVE_RE = /^[a-zA-Z]:[\\/]/
	const REMOTE_RE = /^\s*(https?:)?\/\//i
	const IMAGE_RETRY_MS = 3000

	function localImagePath(src) {
		const s = String(src || "").trim()
		if (!s || s.charAt(0) === "#" || s.startsWith("//") || PANEL_URL_RE.test(s)) return null
		if (SCHEME_RE.test(s) && !DRIVE_RE.test(s)) return null
		try {
			return decodeURI(s)
		} catch (e) {
			return s
		}
	}

	// Rewrites the <img> of a rendered (already sanitized) body. Works on an
	// inert <template>, so no image loads from the old src. A remote image
	// becomes a link (the CSP's img-src refuses other hosts, which would
	// otherwise learn who reads the page). A local one gets a src built from
	// encoded parts, and its path is kept in data-local-path for the
	// placeholder below.
	const SAFE_IMAGE_BASE_RE = /^\/(?:app\/tasks|shared)\/([A-Za-z0-9._~%-]+)\/images$/

	function safeImageBase(base) {
		const s = String(base || "")
		const m = SAFE_IMAGE_BASE_RE.exec(s)
		if (!m) return null
		const id = m[1].toLowerCase()
		if (id === "." || id === ".." || id === "%2e" || id === "%2e%2e" || id === ".%2e" || id === "%2e.") return null
		return s
	}

	function bodyImages(html, base, ts) {
		if (!html || html.indexOf("<img") === -1) return html
		const safeBase = safeImageBase(base)
		const t = document.createElement("template")
		t.innerHTML = html
		let changed = false
		t.content.querySelectorAll("img").forEach(function (img) {
			const src = img.getAttribute("src") || ""
			if (REMOTE_RE.test(src)) {
				const link = document.createElement("a")
				link.setAttribute("href", src)
				link.textContent = img.getAttribute("alt") || src
				img.replaceWith(link)
				changed = true
				return
			}
			if (!safeBase || ts == null) return
			const path = localImagePath(src)
			if (path == null) return
			img.setAttribute(
				"src",
				safeBase + "?ts=" + encodeURIComponent(String(ts)) + "&path=" + encodeURIComponent(path),
			)
			img.setAttribute("data-local-path", path)
			img.setAttribute("loading", "lazy")
			img.setAttribute("decoding", "async")
			img.classList.add("local-img")
			changed = true
		})
		return changed ? DOMPurify.sanitize(t.innerHTML) : html
	}

	// A local image that does not load: the upload may still be on its way (a
	// live row is drawn as soon as the message arrives), so it is tried once
	// more, then replaced by a line naming the path. One capture-phase listener
	// for the whole page (error does not bubble; the CSP forbids inline handlers).
	document.addEventListener(
		"error",
		function (e) {
			const img = e.target
			if (!img || img.tagName !== "IMG" || !img.hasAttribute("data-local-path")) return
			if (!img.hasAttribute("data-retried")) {
				img.setAttribute("data-retried", "1")
				setTimeout(function () {
					if (img.isConnected) img.setAttribute("src", img.getAttribute("src") + "&retry=" + Date.now())
				}, IMAGE_RETRY_MS)
				return
			}
			const note = document.createElement("span")
			note.className = "img-missing"
			note.textContent = "image not uploaded: " + img.getAttribute("data-local-path")
			img.replaceWith(note)
		},
		true,
	)

	// Math (plan: 2026-10-12 cloud web math), the same delimiters as the
	// extension and the CLI: $$...$$ and \[...\] are display math when they
	// fill their lines, \(...\) and $...$ (Pandoc's rule: no space inside the
	// dollars, no digit after the closing one, no backtick inside, so "$5 and
	// $10" stays text) are inline. Code spans and fences are skipped. Each
	// formula is swapped for a placeholder before marked runs, so marked never
	// eats its _ * \ or |, and rendered by KaTeX afterwards; DOMPurify still
	// sees the result.
	//
	// A formula's body cannot contain its own opener: otherwise every opener
	// without a closer ("\\[" written 80 000 times) scans to the end of the
	// text, and one message holds the page for seconds or minutes.
	const MATH_RE =
		/(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]+`)|\$\$((?:(?!\$\$)[\s\S])+?)\$\$|\\\[((?:(?!\\\[)[\s\S])+?)\\\]|\\\(((?:(?!\\\()[\s\S])+?)\\\)|\$(?=[^\s$])((?:\\.|[^$\\\n`])+?)(?<=\S)\$(?!\d)/g
	const MATH_PLACEHOLDER_RE = /TUMBLEMATH(\d+)X/g
	// KaTeX takes a fraction of a millisecond per formula; past this many in
	// one row the rest stay as written.
	const MAX_FORMULAS = 2000
	// "\[1\]" is an escaped "[1]", not math: the bracket forms need TeX inside.
	const LOOKS_LIKE_TEX = /\\[a-zA-Z]+|[\^_=<>+]/

	function extractMath(text) {
		const formulas = []
		if (typeof katex === "undefined") return { text: text, formulas: formulas }
		const out = text.replace(MATH_RE, function (whole, code, dollars, brackets, parens, dollar, offset) {
			if (code !== undefined || formulas.length >= MAX_FORMULAS) return whole
			const tex = dollars ?? brackets ?? parens ?? dollar
			if ((brackets !== undefined || parens !== undefined) && !LOOKS_LIKE_TEX.test(tex)) return whole
			const display =
				(dollars !== undefined || brackets !== undefined) &&
				blankUntilLineEdge(text, offset - 1, -1) &&
				blankUntilLineEdge(text, offset + whole.length, 1)
			formulas.push({ tex: tex, display: display, source: whole })
			return "TUMBLEMATH" + (formulas.length - 1) + "X"
		})
		return { text: out, formulas: formulas }
	}

	// Whether only spaces and tabs lie between index i and the line's edge in
	// direction step (-1: back to the line start, 1: on to its end). Walks the
	// characters instead of slicing the text, which cost the whole text per formula.
	function blankUntilLineEdge(text, i, step) {
		while (i >= 0 && i < text.length && (text[i] === " " || text[i] === "\t")) i += step
		return i < 0 || i >= text.length || text[i] === "\n"
	}

	function mathHtml(formula) {
		if (!formula) return ""
		try {
			return katex.renderToString(formula.tex, {
				displayMode: formula.display,
				throwOnError: false,
				strict: "ignore",
			})
		} catch (e) {
			return escapeHtml(formula.source)
		}
	}

	// Tumble Code's first user turn (and resumed turns) can arrive wrapped: the typed
	// text inside <user_message>/<task>/<feedback>, trailed by a machine-built
	// <environment_details> block (current mode, open tabs, file tree, cost…).
	// Render the human query; tuck the environment block into a collapsed fold so
	// the full original is still one click away. Plain text passes through as-is.
	function userContentHtml(text) {
		if (!text) return ""
		let body = String(text)
		let env = ""
		const envMatch = body.match(/<environment_details>([\s\S]*?)(?:<\/environment_details>|$)/)
		if (envMatch) {
			env = envMatch[1].trim()
			body = body.slice(0, envMatch.index) + body.slice(envMatch.index + envMatch[0].length)
		}
		const wrapped = firstWrapped(body)
		if (wrapped !== null) body = wrapped
		let html = md(body.trim())
		if (env) {
			html +=
				'<details class="env-details"><summary>Environment details</summary>' +
				"<pre><code>" +
				escapeHtml(env) +
				"</code></pre></details>"
		}
		return html
	}

	// The text inside the first <user_message>, <task> or <feedback> that is
	// closed, or null. Done with indexOf rather than one lazy regex, which
	// rescans to the end of the text for each opener without a closer.
	function firstWrapped(text) {
		const opener = /<(user_message|task|feedback)>/g
		const lastClose = {}
		let m
		while ((m = opener.exec(text)) !== null) {
			const tag = m[1]
			if (lastClose[tag] === undefined) lastClose[tag] = text.lastIndexOf("</" + tag + ">")
			const start = m.index + m[0].length
			if (lastClose[tag] >= start) return text.slice(start, text.indexOf("</" + tag + ">", start))
		}
		return null
	}

	function escapeHtml(s) {
		// Also escape " and ' so output is safe inside quoted attributes
		// (CodeQL #8/#11: values were interpolated into src/title attributes).
		return String(s == null ? "" : s)
			.replace(/&/g, "&amp;")
			.replace(/</g, "&lt;")
			.replace(/>/g, "&gt;")
			.replace(/"/g, "&quot;")
			.replace(/'/g, "&#39;")
	}

	// The date and the time apart, as markup, so a narrow screen can drop the
	// date (app.css): on a phone the full stamp alone took half of every row.
	// Together they read exactly as toLocaleString() did.
	function timeHtml(ts) {
		const d = new Date(Number(ts))
		if (isNaN(d)) return ""
		return (
			'<span class="msg-day">' +
			escapeHtml(d.toLocaleDateString()) +
			", </span>" +
			escapeHtml(d.toLocaleTimeString())
		)
	}

	function fmtDuration(ms) {
		if (ms == null || ms < 0) return ""
		if (ms < 1000) return Math.round(ms) + "ms"
		const s = ms / 1000
		if (s < 60) return (s < 10 ? s.toFixed(1) : Math.round(s)) + "s"
		const m = Math.floor(s / 60)
		const r = Math.round(s % 60)
		return m + "m " + r + "s"
	}

	function firstLine(text, max) {
		const line = String(text == null ? "" : text).split("\n")[0]
		return line.length > max ? line.slice(0, max - 1) + "…" : line
	}

	function tryParse(text) {
		if (typeof text !== "string") return null
		const t = text.trim()
		if (!t.startsWith("{") && !t.startsWith("[")) return null
		try {
			return JSON.parse(t)
		} catch (e) {
			return null
		}
	}

	function codeBlock(content, lang) {
		return "<pre><code>" + escapeHtml(content) + "</code></pre>"
	}

	// Returns { role, label, detail?, body(html) } or null to skip the message.
	//
	// `label` is the ROLE word and is set in uppercase mono, like a panel label.
	// `detail` is content — a shell command, a file path, a token count — and is
	// kept verbatim. They are separate fields because the two are typeset
	// differently: uppercasing a `label + " · " + content` string mangled real
	// commands and paths ("uv run pytest" rendered as "UV RUN PYTEST").
	function classify(m) {
		const kind = m.say || m.ask || m.type

		// Messages with no renderable payload.
		if (kind === "api_req_finished") return null

		switch (kind) {
			case "user_feedback":
			case "user_feedback_diff":
				return { role: "user", label: "You", body: userContentHtml(m.text) }

			case "text":
				if (!m.text && !(m.images && m.images.length)) return null
				return {
					role: "assistant",
					label: "Assistant",
					body: userContentHtml(m.text) + images(m),
					activity: "Responding…",
				}

			case "reasoning":
				if (!m.text && !m.reasoning) return null
				return {
					role: "reasoning",
					label: "Reasoning",
					body: md(m.text || m.reasoning),
					activity: "Thinking…",
				}

			case "completion_result":
				// The result `say` carries the text; the trailing empty `ask` would
				// otherwise render a redundant "Task completed." row — drop it.
				if (!m.text) return null
				return { role: "completion", label: "Result", body: md(m.text) }

			case "command":
				return {
					role: "command",
					label: "Command",
					detail: firstLine(m.text, 80),
					body: codeBlock(m.text || ""),
					activity: "Running command…",
				}

			case "command_output":
				if (!m.text) return null
				return { role: "output", label: "Output", body: codeBlock(m.text) }

			case "error":
			case "diff_error":
			case "rooignore_error":
			case "mistake_limit_reached":
			case "api_req_failed":
				return { role: "error", label: "Error", body: md(m.text) || "<em>An error occurred.</em>" }

			case "api_req_started":
				return apiReq(m)

			case "tool":
				return toolMsg(m)

			case "followup":
				return followup(m)

			case "use_mcp_server":
			case "mcp_server_request_started":
			case "mcp_server_response":
				if (!m.text) return null
				return { role: "mcp", label: "MCP", body: renderMaybeJson(m.text) }

			case "checkpoint_saved":
				return {
					role: "system",
					label: "Checkpoint",
					body: "<span class='kv'>Checkpoint saved</span>",
				}

			case "condense_context":
				return {
					role: "system",
					label: "Context condensed",
					body:
						m.contextCondense && m.contextCondense.summary
							? md(m.contextCondense.summary)
							: "<span class='kv'>Conversation context was summarized.</span>",
				}

			case "subtask_result":
				return { role: "completion", label: "Subtask result", body: md(m.text) }

			case "image":
				return { role: "assistant", label: "Image", body: images(m) }

			default:
				if (!m.text) return null
				return { role: "system", label: kind || "Message", body: renderMaybeJson(m.text) }
		}
	}

	// A message as Markdown, for "Copy Markdown" on its row and for the
	// conversation download (plan: 2026-10-12 cloud web copy and download).
	// The text the model or the user wrote, as written; commands, output and
	// tool payloads in code fences. "" for rows with nothing to copy.
	function messageMarkdown(m) {
		if (!m) return ""
		const kind = m.say || m.ask || m.type
		switch (kind) {
			case "text":
			case "user_feedback":
			case "user_feedback_diff":
				return userMarkdown(m.text)
			case "reasoning":
				return String(m.text || m.reasoning || "")
			case "command":
				return fence(m.text || "", "sh")
			case "command_output":
				return m.text ? fence(m.text, "") : ""
			case "condense_context":
				return (m.contextCondense && m.contextCondense.summary) || ""
			case "api_req_started":
			case "api_req_finished":
			case "checkpoint_saved":
				return ""
			case "tool": {
				const obj = tryParse(m.text)
				if (!obj) return String(m.text || "")
				const path = obj.path ? "`" + obj.path + "`\n\n" : ""
				if (obj.diff) return path + fence(obj.diff, "diff")
				if (obj.content) return path + fence(obj.content, "")
				return path + fence(JSON.stringify(obj, null, 2), "json")
			}
			case "followup": {
				const obj = tryParse(m.text)
				if (!obj || !obj.question) return String(m.text || "")
				const sug = obj.suggest || obj.suggestions
				const list = Array.isArray(sug)
					? sug
							.map(function (s) {
								return "- " + (typeof s === "string" ? s : (s && s.answer) || "")
							})
							.join("\n")
					: ""
				return obj.question + (list ? "\n\n" + list : "")
			}
			default: {
				if (!m.text) return ""
				const obj = tryParse(m.text)
				return obj ? fence(JSON.stringify(obj, null, 2), "json") : String(m.text)
			}
		}
	}

	// The typed text of a user turn, without the machine-built
	// <environment_details> and the <task>/<feedback> wrapper (userContentHtml).
	function userMarkdown(text) {
		let body = String(text || "")
		body = body.replace(/<environment_details>[\s\S]*?(?:<\/environment_details>|$)/, "")
		const wrapped = firstWrapped(body)
		return (wrapped !== null ? wrapped : body).trim()
	}

	// A fence longer than any backtick run inside, so the content cannot close it.
	function fence(text, lang) {
		const runs = String(text).match(/`{3,}/g) || []
		const longest = runs.reduce(function (n, r) {
			return Math.max(n, r.length + 1)
		}, 3)
		const ticks = "`".repeat(longest)
		return ticks + lang + "\n" + String(text).replace(/\n$/, "") + "\n" + ticks
	}

	function copyToClipboard(text) {
		if (window.TumbleClipboard) return window.TumbleClipboard.copyText(text)
		if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text)
		return Promise.reject(new Error("no clipboard"))
	}

	function images(m) {
		if (!m.images || !m.images.length) return ""
		return (
			'<div class="img-msg">' +
			m.images
				.map(function (src) {
					return '<img alt="attachment" src="' + escapeHtml(src) + '">'
				})
				.join("") +
			"</div>"
		)
	}

	function renderMaybeJson(text) {
		const obj = tryParse(text)
		if (obj) return codeBlock(JSON.stringify(obj, null, 2))
		return md(text)
	}

	// message ts -> {model, mode}: which model answered each request. The stored
	// api_req_started payload carries tokens and cost but no model, so the server
	// joins it against LLM Completion telemetry and hands the result over
	// separately (see services/model_attribution). Empty for a live row whose
	// completion event has not landed yet — a request with no known model shows
	// no badge rather than a guessed one.
	let requestModels = {}

	function modelOf(m) {
		if (m == null || m.ts == null) return null
		const hit = requestModels[String(m.ts)]
		return hit && hit.model ? hit : null
	}

	function apiReq(m) {
		const obj = tryParse(m.text) || {}
		const bits = []
		if (obj.tokensIn != null || obj.tokensOut != null) {
			bits.push("↑" + (obj.tokensIn || 0) + " ↓" + (obj.tokensOut || 0))
		}
		if (obj.cost != null) bits.push(window.TumbleFormat.cost(obj.cost))
		// One-liner: the figures ride in the row's detail; the body holds only the
		// optional folded request prompt. No cost yet → the request is in flight.
		const body = obj.request ? md(obj.request) : ""
		const failed = obj.cancelReason != null || obj.streamingFailedMessage != null
		const active = obj.cost == null && !failed
		const attribution = modelOf(m)
		return {
			role: "api",
			label: "API",
			// The model reads before the figures: on a run that switched models
			// mid-task, *what* answered is what the eye is scanning the column for.
			badge: attribution ? attribution.model : "",
			badgeTitle: attribution && attribution.mode ? attribution.model + " · " + attribution.mode : "",
			detail: bits.join("  "),
			body: body,
			active: active,
			activity: "Calling API…",
			// For the timeline (static/timeline.js): what the request cost, and
			// whether it failed.
			cost: typeof obj.cost === "number" ? obj.cost : null,
			failed: failed,
		}
	}

	function toolMsg(m) {
		const obj = tryParse(m.text)
		if (!obj)
			return {
				role: "tool",
				label: "Tool",
				body: md(m.text),
				activity: "Running tool…",
			}
		const name = obj.tool || "tool"
		let inner = ""
		if (obj.path) inner += '<div class="path">' + escapeHtml(obj.path) + "</div>"
		if (obj.diff) inner += codeBlock(obj.diff, "diff")
		else if (obj.content) inner += codeBlock(obj.content)
		else if (obj.query) inner += '<div class="kv">query: ' + escapeHtml(obj.query) + "</div>"
		if (!inner) inner = codeBlock(JSON.stringify(obj, null, 2))
		return {
			role: "tool",
			label: name,
			detail: obj.path || "",
			body: inner,
			activity: "Running tool…",
		}
	}

	function followup(m) {
		const obj = tryParse(m.text)
		let body
		if (obj && obj.question) {
			body = md(obj.question)
			const sug = obj.suggest || obj.suggestions
			if (Array.isArray(sug) && sug.length) {
				body +=
					"<ul>" +
					sug
						.map(function (s) {
							const txt = typeof s === "string" ? s : (s && s.answer) || ""
							return "<li>" + escapeHtml(txt) + "</li>"
						})
						.join("") +
					"</ul>"
			}
		} else {
			body = md(m.text)
		}
		return { role: "assistant", label: "Question", body: body }
	}

	// Which roles start expanded.
	//
	// The rule is the reader's job, not the message kind: a first pass through a
	// conversation follows the narrative — what you asked, what the assistant
	// answered, what came out, and what broke. Everything else is machinery
	// (reasoning traces, tool payloads, command output, API envelopes) and is
	// there to be opened on demand, not to be scrolled past.
	const OPEN_BY_DEFAULT = {
		user: true,
		assistant: true,
		completion: true,
		error: true,
	}

	// Every role classify() can return. Fixed set, so the stylesheet can carry
	// static per-role visibility rules and the toolbar can label its filters.
	const ROLE_LABELS = {
		user: "You",
		assistant: "Assistant",
		reasoning: "Reasoning",
		completion: "Result",
		command: "Commands",
		output: "Output",
		tool: "Tools",
		mcp: "MCP",
		api: "API",
		error: "Errors",
		system: "System",
	}

	function rowEl(info, ts, active, openState) {
		const el = document.createElement("div")
		// EVERY row that has a body folds. This used to be a per-kind flag that
		// only some branches set, so a user message, a result, an error, a
		// condensed-context summary or a subtask result could never be collapsed
		// no matter how long it ran.
		const foldable = !!info.body
		el.className = "msg role-" + info.role + (active ? " running" : "") + (foldable ? " foldable" : "")
		if (ts != null) el.setAttribute("data-ts", String(ts))
		if (info.kind) el.setAttribute("data-kind", info.kind)
		if (info.cost != null) el.setAttribute("data-cost", String(info.cost))
		if (info.failed) el.setAttribute("data-failed", "1")
		const spinner = active ? '<span class="spinner" aria-hidden="true"></span>' : ""
		// Right-aligned meta: absolute time (+ step duration, backfilled later).
		const time = ts != null ? '<span class="msg-time">' + timeHtml(ts) + "</span>" : ""
		const meta = '<span class="msg-meta">' + time + '<span class="msg-dur"></span></span>'
		// Role word and content are separate elements so the stylesheet can set
		// the first as a panel label (uppercase, tracked) without mangling the
		// second, which is a verbatim command, path or figure.
		const detail = info.detail ? '<span class="msg-detail">' + escapeHtml(info.detail) + "</span>" : ""
		// Provenance, not content: styled as a badge so it never reads as part of
		// the verbatim command/path/figure the detail carries.
		const badge = info.badge
			? '<span class="msg-model"' +
				(info.badgeTitle ? ' title="' + escapeHtml(info.badgeTitle) + '"' : "") +
				">" +
				escapeHtml(info.badge) +
				"</span>"
			: ""
		const headInner =
			'<span class="msg-role">' + escapeHtml(info.label) + "</span>" + badge + detail + spinner + meta

		if (foldable) {
			const open = openState == null ? !!OPEN_BY_DEFAULT[info.role] : openState
			// The summary IS the header — one collapsible line that expands in place,
			// instead of a header row stacked on a redundant "Show…" summary.
			el.innerHTML =
				"<details" +
				(open ? " open" : "") +
				'><summary class="msg-head">' +
				headInner +
				"</summary>" +
				'<div class="msg-body">' +
				info.body +
				"</div></details>"
		} else {
			// A true one-liner: nothing to reveal (e.g. an in-flight API request).
			el.innerHTML = '<div class="msg-head">' + headInner + "</div>"
		}
		return el
	}

	// Bring an existing row up to date from a freshly built one, keeping the
	// existing elements. A streaming message is relayed chunk by chunk, many
	// times a second; swapping the whole row each time restarted the spinner
	// and the running tick (a new element starts its CSS animation from zero)
	// and swallowed clicks on the header (the summary under the mouse on
	// mousedown was gone by mouseup, so no click and no toggle). Only what
	// changed is rewritten. Returns false when the shape differs (a body
	// appeared or vanished), and the caller then swaps the row as before.
	function patchRow(el, fresh) {
		const head = el.querySelector(":scope > details > summary, :scope > .msg-head")
		const freshHead = fresh.querySelector(":scope > details > summary, :scope > .msg-head")
		if (!head || !freshHead || head.tagName !== freshHead.tagName) return false
		// Classes the row picked up after rendering (a pending ask) are not in
		// the fresh row; keep them.
		const keep = el.classList.contains("ask-pending") ? " ask-pending" : ""
		if (el.className !== fresh.className + keep) el.className = fresh.className + keep
		;["data-ts", "data-kind", "data-cost", "data-failed"].forEach(function (name) {
			const v = fresh.getAttribute(name)
			if (v == null) el.removeAttribute(name)
			else if (el.getAttribute(name) !== v) el.setAttribute(name, v)
		})
		// The header up to the meta block (role, badge, detail, spinner). The
		// meta block itself carries the step duration and the ask resolution,
		// which are filled in after rendering, so it stays as it is.
		const lead = function (h) {
			const out = []
			for (let n = h.firstChild; n && !(n.classList && n.classList.contains("msg-meta")); n = n.nextSibling) {
				out.push(n)
			}
			return out
		}
		const oldLead = lead(head)
		const newLead = lead(freshHead)
		const html = function (nodes) {
			return nodes
				.map(function (n) {
					return n.outerHTML != null ? n.outerHTML : n.textContent
				})
				.join("")
		}
		if (html(oldLead) !== html(newLead)) {
			const meta = head.querySelector(":scope > .msg-meta")
			oldLead.forEach(function (n) {
				n.remove()
			})
			newLead.forEach(function (n) {
				head.insertBefore(n, meta)
			})
		}
		const body = el.querySelector(":scope > details > .msg-body")
		const freshBody = fresh.querySelector(":scope > details > .msg-body")
		if (body && freshBody && body.innerHTML !== freshBody.innerHTML) body.innerHTML = freshBody.innerHTML
		return true
	}

	function foldStateOf(el) {
		const d = el && el.querySelector(":scope > details")
		return d ? d.open : null
	}

	// Badge an answered ask row so the reader can see the decision after the fact.
	const RESOLUTION_TEXT = { approved: "✓ Approved", denied: "✗ Denied", answered: "✓ Answered" }
	const ANSWER_PREVIEW_CHARS = 40

	function resolutionBadge(resolution) {
		const span = document.createElement("span")
		span.className = "ask-resolution " + resolution.decision
		let text = RESOLUTION_TEXT[resolution.decision]
		const answer = resolution.answer
		if (answer) {
			text += ": " + (answer.length > ANSWER_PREVIEW_CHARS ? answer.slice(0, ANSWER_PREVIEW_CHARS) + "…" : answer)
			span.title = answer
		}
		span.textContent = text
		return span
	}

	// A live-updatable conversation: renders rows keyed by message `ts` so a
	// streaming message (created → partial → final, all one ts) replaces its row
	// in place instead of appending duplicates — mirroring the live VS Code view.
	// `onRow`, when given, hears every row drawn or redrawn (the phone's session
	// view builds its chat from them, static/session.js).
	function mountConversation(container, onRow) {
		const byTs = {}
		const rawByTs = {} // key -> latest raw message, for token/cost metrics
		const activeByTs = {} // key -> { ts, label }, for the "executing now" indicator
		const resolvedByTs = {} // key -> { decision, answer }, survives row replacement
		const foldByTs = {} // key -> bool: a fold the reader set, kept across upserts
		const imageBase = container.getAttribute("data-image-base") || ""
		const rolesSeen = {} // role -> true, for building the filter chips
		let activeAskTs = null // the pending ask; live.js docks its actions
		let tail = null // { ts, key, el } — last row in document order, for step duration
		let count = 0
		let lastCommandTs = null // owning command for trailing command_output rows
		let firstKey = null // key of the first row: the task's own instruction
		const order = [] // keys in document order, for the conversation download
		const headingByKey = {} // key -> "You", "Command · `uv run pytest`", ...
		// Set by "expand all" / "collapse all". While set it also decides how rows
		// arriving *afterwards* open, so a live task keeps obeying the choice
		// instead of reverting to the per-role default on the next message.
		let foldOverride = null

		// Row-identity key. Normally the message ts, but every `command_output` that
		// follows one `command` is ONE logical output block: the streaming tool emits
		// an orphaned partial say + a finalized say with different ts (an interleaved
		// command_output *ask* splits the say stream — see the ai_plan). Keying them to
		// the owning command collapses both onto one row (latest wins), mirroring the
		// VS Code chat's consolidateCommands. `ts` stays numeric for duration math.
		function keyOf(m) {
			const kind = m.say || m.ask || m.type
			if (kind === "command") {
				lastCommandTs = m.ts
				return m.ts
			}
			if (kind === "command_output") {
				return "cmdout@" + (lastCommandTs != null ? lastCommandTs : m.ts)
			}
			return m.ts
		}

		function clearPlaceholder() {
			const empty = container.querySelector(".empty, .loading")
			if (empty) empty.remove()
			container.removeAttribute("aria-busy")
		}

		function metaOf(el) {
			return el && (el.querySelector(".msg-meta") || el.querySelector(".msg-head"))
		}

		function applyResolution(el, resolution) {
			if (!el || el.querySelector(".ask-resolution")) return
			const meta = metaOf(el)
			if (meta) meta.appendChild(resolutionBadge(resolution))
		}

		function setDuration(el, ms) {
			const d = el && el.querySelector(".msg-dur")
			if (d && !d.textContent) d.textContent = " · " + fmtDuration(ms)
		}

		function copyDuration(from, to) {
			const a = from && from.querySelector(".msg-dur")
			const b = to && to.querySelector(".msg-dur")
			if (a && b && a.textContent) b.textContent = a.textContent
		}

		// The pending ask's own row is highlighted; its actions are in the dock
		// above the composer (live.js), so they stay in reach in a long run.
		function decorateAsk(el) {
			if (!el || resolvedByTs[el.getAttribute("data-ts")]) return
			el.classList.add("ask-pending")
		}

		function undecorateAsk(el) {
			if (el) el.classList.remove("ask-pending")
		}

		function upsert(m, opts) {
			if (!m || typeof m !== "object") return
			if (m.partial && !m.text && !(m.images && m.images.length)) return
			let info = classify(m)
			if (!info) return
			info.kind = m.say || m.ask || m.type
			clearPlaceholder()
			const ts = m.ts
			const key = keyOf(m)
			if (count === 0 && (key == null || !byTs[key])) firstKey = key
			// The task itself: the instruction is stored as a plain "text" say, the
			// same kind as an assistant answer, so only its place as the first row
			// tells it apart. It is what you asked, so it reads as yours.
			if (key != null && key === firstKey && info.kind === "text") {
				info = { role: "user", label: "You", body: info.body, kind: info.kind }
			}
			info.body = bodyImages(info.body, imageBase, ts)
			// A row is "running" while its message streams (partial) or, for an API
			// request, until it reports a cost. The in-place upsert of the final
			// message clears it automatically. Initial history replay (opts.history)
			// is a point-in-time snapshot, not a live stream — never animate it, or a
			// partial row persisted mid-stream would spin forever. A later live event
			// for the same key re-activates it and the finalize clears it.
			const active = !(opts && opts.history) && (!!m.partial || !!info.active)
			if (key != null) {
				rawByTs[key] = m
				if (active) activeByTs[key] = { ts: ts, label: info.activity || info.label }
				else delete activeByTs[key]
			}
			rolesSeen[info.role] = true
			const existing = key != null ? byTs[key] : null
			// Fold state belongs to the reader, not to the message. A streaming
			// message is re-rendered on every partial, so without carrying the
			// current state across the swap a row the reader opened would slam
			// shut on the next chunk. Precedence: what this row is showing right
			// now, then a fold the reader set on it earlier, then any global
			// expand/collapse, then the per-role default.
			const carried = existing ? foldStateOf(existing) : null
			const remembered = key != null && key in foldByTs ? foldByTs[key] : null
			const openState = carried != null ? carried : remembered != null ? remembered : foldOverride
			let fresh = rowEl(info, ts, active, openState)
			let patched = false
			if (existing && existing.parentNode && patchRow(existing, fresh)) {
				fresh = existing
				patched = true
			} else if (existing && existing.parentNode) {
				copyDuration(existing, fresh)
				existing.parentNode.replaceChild(fresh, existing)
				if (tail && tail.key === key) tail.el = fresh
			} else {
				// New step: the previous tail's duration is now known (gap to this ts).
				if (tail && tail.ts != null && ts != null && ts >= tail.ts) {
					setDuration(tail.el, ts - tail.ts)
				}
				container.appendChild(fresh)
				count++
				if (ts != null) tail = { ts: ts, key: key, el: fresh }
				if (key != null) order.push(key)
			}
			if (key != null) {
				byTs[key] = fresh
				headingByKey[key] = info.label + (info.detail ? " · `" + info.detail + "`" : "")
				addCopyButton(fresh, key)
				if (resolvedByTs[key]) applyResolution(fresh, resolvedByTs[key])
				else if (activeAskTs === key) decorateAsk(fresh)
				// Remember a fold the reader sets, so it survives the next upsert.
				// A patched row kept its element, and with it the listener.
				const details = fresh.querySelector(":scope > details")
				if (details && !patched) {
					details.addEventListener("toggle", function () {
						foldByTs[key] = details.open
					})
				}
			}
			if (onRow) {
				onRow({
					key: key,
					ts: ts,
					role: info.role,
					label: info.label,
					detail: info.detail || "",
					body: info.body,
					active: active,
					failed: !!info.failed,
					message: m,
				})
			}
		}

		// "Copy Markdown" in the row's meta, which patchRow keeps across live
		// updates; it reads the latest message for the key when clicked. Inside
		// the <summary>, so the click must not also fold the row.
		function addCopyButton(el, key) {
			const meta = el.querySelector(":scope > details > summary > .msg-meta")
			if (!meta || meta.querySelector(".msg-copy") || !messageMarkdown(rawByTs[key])) return
			const b = document.createElement("button")
			b.type = "button"
			b.className = "msg-copy"
			b.textContent = "Copy"
			b.title = "Copy this message as Markdown"
			b.addEventListener("click", function (e) {
				e.preventDefault()
				e.stopPropagation()
				copyToClipboard(messageMarkdown(rawByTs[key])).then(
					function () {
						flash(b, "Copied")
					},
					function () {
						flash(b, "Copy failed")
					},
				)
			})
			meta.insertBefore(b, meta.firstChild)
		}

		function flash(button, text) {
			button.textContent = text
			setTimeout(function () {
				button.textContent = "Copy"
			}, 1500)
		}

		// The whole conversation as one Markdown document: a heading per row
		// (role, detail, local time) and the row's Markdown. API rows carry only
		// figures and are left out.
		function toMarkdown(title) {
			const parts = ["# " + (title || "Tumble Code task")]
			order.forEach(function (key) {
				const m = rawByTs[key]
				const text = messageMarkdown(m)
				if (!text) return
				const when = m && m.ts != null ? " · " + new Date(m.ts).toLocaleString() : ""
				parts.push("## " + headingByKey[key] + when + "\n\n" + text)
			})
			return parts.join("\n\n") + "\n"
		}

		// The raw messages, in order, as the task stored them.
		function toMessages() {
			return order.map(function (key) {
				return rawByTs[key]
			})
		}

		// Open or close every foldable row at once, and make the choice stick for
		// rows that arrive later (a live task keeps streaming while you read).
		function setAllFolds(open) {
			foldOverride = open
			Object.keys(byTs).forEach(function (key) {
				const details = byTs[key].querySelector(":scope > details")
				if (details) {
					details.open = open
					foldByTs[key] = open
				}
			})
		}

		function roles() {
			return Object.keys(rolesSeen)
		}

		function setActiveAsk(ts) {
			if (activeAskTs !== ts) clearActiveAsk()
			if (ts == null || resolvedByTs[ts]) return
			activeAskTs = ts
			decorateAsk(byTs[ts])
		}

		function clearActiveAsk() {
			if (activeAskTs != null) undecorateAsk(byTs[activeAskTs])
			activeAskTs = null
		}

		// Mark an answered ask so the decision (and a typed answer) stays visible.
		function markResolved(ts, decision, answer) {
			if (ts == null) return
			resolvedByTs[ts] = { decision: decision, answer: answer || "" }
			delete activeByTs[ts]
			if (activeAskTs === ts) activeAskTs = null
			undecorateAsk(byTs[ts])
			applyResolution(byTs[ts], resolvedByTs[ts])
		}

		// Scroll a message's row into view; false when it is not on the page.
		function revealRow(ts) {
			const el = byTs[ts]
			if (!el) return false
			el.scrollIntoView({ block: "center" })
			return true
		}

		// Token/cost summary derived from the persisted conversation — the same
		// aggregation the VS Code view uses (consolidateTokenUsage): sum tokens/cost
		// over api_req_started (+ condense_context cost); contextTokens is the last
		// request's tokensIn+tokensOut (tokensIn already includes cache tokens).
		function getMetrics() {
			const m = { totalTokensIn: 0, totalTokensOut: 0, totalCost: 0, contextTokens: 0 }
			const tss = Object.keys(rawByTs)
				.map(Number)
				.sort(function (a, b) {
					return a - b
				})
			tss.forEach(function (ts) {
				const msg = rawByTs[ts]
				if (!msg || msg.type !== "say") return
				if (msg.say === "api_req_started" && msg.text) {
					const o = tryParse(msg.text)
					if (!o) return
					if (typeof o.tokensIn === "number") m.totalTokensIn += o.tokensIn
					if (typeof o.tokensOut === "number") m.totalTokensOut += o.tokensOut
					if (typeof o.cost === "number") m.totalCost += o.cost
				} else if (msg.say === "condense_context" && msg.contextCondense) {
					m.totalCost += msg.contextCondense.cost || 0
				}
			})
			for (let i = tss.length - 1; i >= 0; i--) {
				const msg = rawByTs[tss[i]]
				if (!msg || msg.type !== "say") continue
				if (msg.say === "api_req_started" && msg.text) {
					const o = tryParse(msg.text)
					if (o) {
						m.contextTokens = (o.tokensIn || 0) + (o.tokensOut || 0)
					}
				} else if (msg.say === "condense_context" && msg.contextCondense) {
					m.contextTokens = msg.contextCondense.newContextTokens || 0
				}
				if (m.contextTokens) break
			}
			return m
		}

		// Label of the newest still-active row, or null when idle.
		function getActivity() {
			let bestTs = null
			let label = null
			Object.keys(activeByTs).forEach(function (k) {
				const a = activeByTs[k]
				const t = a && a.ts
				if (t != null && (bestTs == null || t > bestTs)) {
					bestTs = t
					label = a.label
				}
			})
			return label
		}

		function renderAll(messages) {
			;(messages || []).forEach(function (m) {
				upsert(m, { history: true })
			})
			if (count === 0) {
				container.innerHTML = '<div class="empty">This task has no messages.</div>'
			}
		}

		return {
			upsert: upsert,
			renderAll: renderAll,
			markResolved: markResolved,
			setActiveAsk: setActiveAsk,
			clearActiveAsk: clearActiveAsk,
			revealRow: revealRow,
			getActivity: getActivity,
			getMetrics: getMetrics,
			setAllFolds: setAllFolds,
			roles: roles,
			toMarkdown: toMarkdown,
			toMessages: toMessages,
			get count() {
				return count
			},
		}
	}

	// Exposed so the live controller (live.js) can reuse the exact same rendering.
	window.TumbleConversation = { mount: mountConversation, markdown: md, inlineMarkdown: mdInline }

	// Controls above the conversation: expand/collapse everything, and mute a
	// whole kind of row. Built here rather than in the template because the
	// filter chips should only offer the kinds this particular task actually
	// contains — a conversation with no MCP calls should not advertise an MCP
	// filter. Order follows ROLE_LABELS so the strip reads the same everywhere.
	function mountToolbar(host, container, convo) {
		const present = convo.roles()
		if (!present.length) return

		const bar = document.createElement("div")
		bar.className = "convo-toolbar"

		const filters = document.createElement("div")
		filters.className = "convo-filters"
		Object.keys(ROLE_LABELS).forEach(function (role) {
			if (present.indexOf(role) === -1) return
			const chip = document.createElement("button")
			chip.type = "button"
			chip.className = "chip role-" + role + " on"
			chip.textContent = ROLE_LABELS[role]
			chip.setAttribute("aria-pressed", "true")
			chip.addEventListener("click", function () {
				const showing = chip.classList.toggle("on")
				chip.setAttribute("aria-pressed", String(showing))
				container.classList.toggle("hide-" + role, !showing)
			})
			filters.appendChild(chip)
		})

		const folds = document.createElement("div")
		folds.className = "convo-folds"
		;[
			["Expand all", true],
			["Collapse all", false],
		].forEach(function (spec) {
			const b = document.createElement("button")
			b.type = "button"
			b.className = "btn ghost small btn-fold"
			b.textContent = spec[0]
			b.addEventListener("click", function () {
				convo.setAllFolds(spec[1])
			})
			folds.appendChild(b)
		})

		// The whole conversation, built when clicked, so a live task's download
		// has every message that arrived so far.
		const title = (document.querySelector(".page-title") || {}).textContent || ""
		;[
			["Download .md", "text/markdown", "md"],
			["Download .json", "application/json", "json"],
		].forEach(function (spec) {
			const b = document.createElement("button")
			b.type = "button"
			b.className = "btn ghost small btn-download"
			b.textContent = spec[0]
			b.addEventListener("click", function () {
				const text =
					spec[2] === "md"
						? convo.toMarkdown(title.trim())
						: JSON.stringify(convo.toMessages(), null, 2) + "\n"
				download(fileName(title, spec[2]), text, spec[1])
			})
			folds.appendChild(b)
		})

		bar.appendChild(filters)

		// Client-side in-conversation search filtering .msg rows.
		const search = document.createElement("input")
		search.type = "search"
		search.className = "convo-search"
		search.placeholder = "Search messages…"
		search.setAttribute("aria-label", "Search conversation messages")
		let searchTimer = null
		function applySearch() {
			const q = search.value.trim().toLowerCase()
			Array.prototype.slice.call(container.querySelectorAll(":scope > .msg")).forEach(function (row) {
				if (!q) {
					row.hidden = false
					return
				}
				const match = (row.textContent || "").toLowerCase().indexOf(q) !== -1
				row.hidden = !match
			})
		}
		search.addEventListener("input", function () {
			clearTimeout(searchTimer)
			searchTimer = setTimeout(applySearch, 120)
		})
		search.addEventListener("search", applySearch)
		folds.insertBefore(search, folds.firstChild)

		bar.appendChild(folds)
		host.insertBefore(bar, container)

		// Wire header Export .md / .json buttons to the same download helpers.
		Array.prototype.slice.call(document.querySelectorAll("[data-export]")).forEach(function (btn) {
			const ext = btn.getAttribute("data-export")
			if (ext !== "md" && ext !== "json") return
			btn.hidden = false
			btn.addEventListener("click", function () {
				const text =
					ext === "md" ? convo.toMarkdown(title.trim()) : JSON.stringify(convo.toMessages(), null, 2) + "\n"
				download(fileName(title, ext), text, ext === "md" ? "text/markdown" : "application/json")
			})
		})
	}

	function fileName(title, ext) {
		const slug = String(title)
			.trim()
			.replace(/[^\p{L}\p{N}]+/gu, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 60)
		return (slug || "tumble-task") + "." + ext
	}

	function download(name, text, type) {
		const url = URL.createObjectURL(new Blob([text], { type: type + ";charset=utf-8" }))
		const a = document.createElement("a")
		a.href = url
		a.download = name
		document.body.appendChild(a)
		a.click()
		a.remove()
		setTimeout(function () {
			URL.revokeObjectURL(url)
		}, 1000)
	}

	// The file names and the Markdown of one message (also for the browser
	// checks), and the download the phone's menu offers (static/session.js).
	window.TumbleExport = { fileName: fileName, messageMarkdown: messageMarkdown, download: download }

	function init() {
		const container = document.getElementById("conversation")
		const dataEl = document.getElementById("messages-data")
		if (!container || !dataEl) return

		let messages = []
		try {
			messages = JSON.parse(dataEl.textContent || "[]")
		} catch (e) {
			container.innerHTML = '<div class="empty">Could not load this conversation.</div>'
			return
		}

		// Attribution is optional decoration — a conversation still renders in
		// full without it, so a missing or malformed island is not an error.
		const modelsEl = document.getElementById("request-models")
		if (modelsEl) {
			try {
				const parsed = JSON.parse(modelsEl.textContent || "{}")
				if (parsed && typeof parsed === "object") requestModels = parsed
			} catch (e) {
				/* leave it empty */
			}
		}

		container.innerHTML = ""
		const convo = mountConversation(container, window.TumbleSession ? window.TumbleSession.onRow : null)
		convo.renderAll(messages)
		if (convo.count > 0 && container.parentNode) {
			mountToolbar(container.parentNode, container, convo)
		}

		// Hand the live controller (if loaded) the same conversation instance so
		// relayed events append to the history already on screen.
		window.__tumbleConversation = convo
		if (typeof window.TumbleLiveInit === "function") {
			try {
				window.TumbleLiveInit(convo)
			} catch (e) {
				/* live is best-effort */
			}
		}
	}

	if (document.readyState === "loading") {
		document.addEventListener("DOMContentLoaded", init)
	} else {
		init()
	}
})()
