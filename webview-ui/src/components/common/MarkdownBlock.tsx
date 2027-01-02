import React, { memo, useEffect, useMemo, useSyncExternalStore } from "react"
import ReactMarkdown, { type Components, type Options } from "react-markdown"
import { visit } from "unist-util-visit"
import remarkMath from "remark-math"
import remarkGfm from "remark-gfm"

import { vscode } from "@src/utils/vscode"
import {
	type AlertType,
	isFileLink,
	isLocalImageSrc,
	isSafeRasterDataImageUri,
	markdownUrlTransform,
	normalizeMathDelimiters,
	remarkDisplayMathParagraphs,
	remarkGithubAlerts,
	remarkSingleDollarMath,
} from "@src/utils/markdown"
import { decodeFilePath, toOpenFileLinkText } from "@src/utils/windows-file-links"

import CodeBlock from "./CodeBlock"
import { MarkdownLocalImage } from "./MarkdownLocalImage"
import MermaidBlock from "./MermaidBlock"

// Codicon glyphs used as the leading icon for each GitHub-style alert type.
const ALERT_ICONS: Record<AlertType, string> = {
	note: "codicon-info",
	tip: "codicon-lightbulb",
	important: "codicon-report",
	warning: "codicon-warning",
	caution: "codicon-flame",
}

// Human-readable label shown in the alert header.
const ALERT_LABELS: Record<AlertType, string> = {
	note: "Note",
	tip: "Tip",
	important: "Important",
	warning: "Warning",
	caution: "Caution",
}

// KaTeX (through rehype-katex) and its stylesheet are imported the first time
// a message may contain math, so both stay out of the startup bundle (the CSS
// used to ride the eager index.css import). remark-math still parses "$...$"
// eagerly; until the plugin has loaded, a formula shows as its TeX source.
type RehypeKatex = (typeof import("rehype-katex"))["default"]

let rehypeKatex: RehypeKatex | undefined
let rehypeKatexLoad: Promise<void> | undefined
const rehypeKatexListeners = new Set<() => void>()

const loadRehypeKatex = () => {
	rehypeKatexLoad ??= Promise.all([
		// Dynamic CSS import: the bundler emits the stylesheet as its own
		// chunk and injects a <link> only when this runs.
		import("katex/dist/katex.min.css"),
		import("rehype-katex"),
	]).then(
		([, module]) => {
			rehypeKatex = module.default
			rehypeKatexListeners.forEach((listener) => listener())
		},
		(error) => {
			rehypeKatexLoad = undefined
			console.warn("Failed to load KaTeX:", error)
		},
	)

	return rehypeKatexLoad
}

const subscribeRehypeKatex = (listener: () => void) => {
	rehypeKatexListeners.add(listener)
	return () => {
		rehypeKatexListeners.delete(listener)
	}
}

const getRehypeKatex = () => rehypeKatex
const noopSubscribe = () => () => {}
const getUndefined = () => undefined

type RemarkPluginList = NonNullable<Options["remarkPlugins"]>
type RehypePluginList = NonNullable<Options["rehypePlugins"]>
type MarkdownAstNode = Parameters<typeof visit>[0]
type CodeAstNode = MarkdownAstNode & { lang?: string | null }

const remarkNormalizeCodeLang = () => (tree: MarkdownAstNode) => {
	visit(tree, "code", (node) => {
		const codeNode = node as CodeAstNode
		if (!codeNode.lang) {
			codeNode.lang = "text"
		} else if (codeNode.lang.includes(".")) {
			codeNode.lang = codeNode.lang.split(".").slice(-1)[0]
		}
	})
}

const STATIC_REMARK_PLUGINS: RemarkPluginList = [
	// singleTilde: false so a single "~" around text (e.g. "1~3", "~10") is not
	// rendered as strikethrough; only "~~text~~" is. Matches VS Code's markdown. (#154)
	[remarkGfm, { singleTilde: false }],
	// "$$...$$" stays with remark-math; "$...$" follows Pandoc's rule so prices stay text.
	[remarkMath, { singleDollarTextMath: false }],
	remarkSingleDollarMath,
	remarkDisplayMathParagraphs,
	remarkGithubAlerts,
	remarkNormalizeCodeLang,
]

const EMPTY_REHYPE_PLUGINS: RehypePluginList = []

// remark-math only recognises "$" delimiters, so markdown without "$" has no math.
const useRehypeKatex = (markdown: string) => {
	const mayContainMath = markdown.includes("$")
	const plugin = useSyncExternalStore(
		mayContainMath ? subscribeRehypeKatex : noopSubscribe,
		mayContainMath ? getRehypeKatex : getUndefined,
	)

	useEffect(() => {
		if (mayContainMath && !plugin) {
			loadRehypeKatex()
		}
	}, [mayContainMath, plugin])

	return plugin
}

interface MarkdownBlockProps {
	markdown?: string
}

const MarkdownBlock = memo(({ markdown: rawMarkdown }: MarkdownBlockProps) => {
	// "\[...\]" and "\(...\)" become "$$...$$" and "$...$" before parsing.
	const markdown = useMemo(() => normalizeMathDelimiters(rawMarkdown ?? ""), [rawMarkdown])
	const rehypeKatexPlugin = useRehypeKatex(markdown)
	const components = useMemo<Components>(
		() => ({
			table: ({ node: _node, children, ...props }) => {
				return (
					<div className="table-wrapper">
						<table {...props}>{children}</table>
					</div>
				)
			},
			img: ({ node: _node, ...props }) => {
				const src = typeof props.src === "string" ? props.src : ""
				if (isLocalImageSrc(src)) {
					return <MarkdownLocalImage {...props} src={src} />
				}
				if (isSafeRasterDataImageUri(src)) {
					return (
						<img
							{...props}
							data-openable="true"
							onClick={(e) => {
								if (e.currentTarget.closest("a")) {
									return
								}
								e.preventDefault()
								vscode.postMessage({ type: "openImage", text: src })
							}}
						/>
					)
				}
				return <img {...props} />
			},
			a: ({ node: _node, href, children, ...props }) => {
				const handleClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
					// Other links (web, mailto:, #fragment) are left to VS Code.
					if (!href || !isFileLink(href)) {
						return
					}

					e.preventDefault()

					// Handle absolute vs project-relative paths. file:///C:/a.ts
					// must strip exactly the "file://" scheme prefix (one slash),
					// then drop the now-leading slash before the drive letter.
					// Markdown percent-encodes backslashes (C:\Users arrives as
					// C:%5CUsers), so decode before classifying the path.
					let filePath = decodeFilePath(href.replace(/^file:(\/\/)?/i, ""))
					if (/^\/[a-zA-Z]:[\\/]/.test(filePath)) {
						filePath = filePath.slice(1)
					}

					// Extract line number if present
					const match = filePath.match(/(.*):(\d+)(-\d+)?$/)
					let values = undefined
					if (match) {
						filePath = match[1]
						values = { line: parseInt(match[2], 10) }
					}

					filePath = toOpenFileLinkText(filePath)

					vscode.postMessage({
						type: "openFile",
						text: filePath,
						values,
					})
				}

				return (
					<a {...props} href={href} onClick={handleClick}>
						{children}
					</a>
				)
			},
			pre: ({ node: _node, children, ..._props }) => {
				// The structure from react-markdown v9 is: pre > code > text
				const codeEl = children as React.ReactElement<{ className?: string; children?: React.ReactNode }>

				if (!codeEl || !codeEl.props) {
					return <pre>{children}</pre>
				}

				const { className = "", children: codeChildren } = codeEl.props

				// Get the actual code text
				let codeString = ""
				if (typeof codeChildren === "string") {
					codeString = codeChildren
				} else if (Array.isArray(codeChildren)) {
					codeString = codeChildren.filter((child) => typeof child === "string").join("")
				}

				// Handle mermaid diagrams
				if (className.includes("language-mermaid")) {
					return (
						<div style={{ margin: "1em 0" }}>
							<MermaidBlock code={codeString} />
						</div>
					)
				}

				// Extract language from className
				const match = /language-(\w+)/.exec(className)
				const language = match ? match[1] : "text"

				// Wrap CodeBlock in a div to ensure proper separation
				return (
					<div style={{ margin: "1em 0" }}>
						<CodeBlock source={codeString} language={language} />
					</div>
				)
			},
			code: ({ node: _node, children, className, ...props }) => {
				// This handles inline code
				return (
					<code className={className} {...props}>
						{children}
					</code>
				)
			},
			blockquote: ({ node: _node, children, className, ...rest }) => {
				// The remarkGithubAlerts plugin tags alert blockquotes with a
				// `data-alert-type` attribute and `markdown-alert*` classes.
				// Anything without that attribute is a normal blockquote and
				// must render unchanged.
				const alertType = (rest as Record<string, unknown>)["data-alert-type"]
				const typedAlertType = typeof alertType === "string" ? (alertType as AlertType) : undefined

				if (!typedAlertType || !(typedAlertType in ALERT_ICONS)) {
					return <blockquote className={className}>{children}</blockquote>
				}

				return (
					<blockquote className={className} data-alert-type={typedAlertType}>
						<div className="markdown-alert-title">
							<span className={`codicon ${ALERT_ICONS[typedAlertType]}`} aria-hidden="true" />
							<span>{ALERT_LABELS[typedAlertType]}</span>
						</div>
						{children}
					</blockquote>
				)
			},
		}),
		[],
	)

	const rehypePlugins = useMemo<RehypePluginList>(
		() => (rehypeKatexPlugin ? [rehypeKatexPlugin] : EMPTY_REHYPE_PLUGINS),
		[rehypeKatexPlugin],
	)

	return (
		// The look comes from the `.markdown-block` rules in the content-blocks
		// section of index.css.
		<div className="markdown-block">
			<ReactMarkdown
				remarkPlugins={STATIC_REMARK_PLUGINS}
				rehypePlugins={rehypePlugins}
				// Keeps file:// and "name.ext:line" hrefs for the click handler above.
				urlTransform={markdownUrlTransform}
				components={components}>
				{markdown}
			</ReactMarkdown>
		</div>
	)
})

export default MarkdownBlock
