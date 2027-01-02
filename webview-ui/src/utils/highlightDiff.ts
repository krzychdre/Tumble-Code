import { ReactNode } from "react"
import type { ShikiTransformer } from "shiki"
import { getHighlighter, type ShikiThemeName } from "./highlighter"
import { toJsxRuntime } from "hast-util-to-jsx-runtime"
import { Fragment, jsx, jsxs } from "react/jsx-runtime"

type HastRoot = ReturnType<Awaited<ReturnType<typeof getHighlighter>>["codeToHast"]>
type HastElement = Extract<HastRoot["children"][number], { type: "element" }>

function getCodeElement(hast: HastRoot): HastElement | undefined {
	const preNode = hast.children[0]
	if (preNode?.type !== "element") {
		return undefined
	}
	const codeNode = preNode.children[0]
	return codeNode?.type === "element" ? codeNode : undefined
}

function createLineTransformer(lang: string, includeDataLine: boolean): ShikiTransformer {
	return {
		pre(node) {
			node.properties.style = "padding:0;margin:0;background:none;"
			return node
		},
		code(node) {
			node.properties.class = `hljs language-${lang}`
			return node
		},
		...(includeDataLine
			? {
					line(node, line) {
						node.properties["data-line"] = line
						return node
					},
				}
			: {}),
	}
}

/**
 * Highlight two pieces of code (old and new) in a single pass and return
 * arrays of ReactNode representing each line
 */
export async function highlightHunks(
	oldText: string,
	newText: string,
	lang: string,
	theme: "light" | "dark",
	_hunkIndex = 0,
	_filePath?: string,
): Promise<{ oldLines: ReactNode[]; newLines: ReactNode[] }> {
	try {
		const shikiTheme: ShikiThemeName = theme === "light" ? "github-light" : "github-dark"
		const highlighter = await getHighlighter(lang, shikiTheme)

		// Helper to highlight text and extract lines
		const highlightAndExtractLines = (text: string): ReactNode[] => {
			const textLines = text.split("\n")

			if (!text.trim()) {
				return textLines.map((line) => line || "")
			}

			try {
				// Use Shiki's line transformer to get per-line highlighting
				const hast = highlighter.codeToHast(text, {
					lang,
					theme: shikiTheme,
					transformers: [createLineTransformer(lang, true)],
				})

				// Extract the <code> element's children (which should be line elements)
				const codeEl = getCodeElement(hast)
				if (!codeEl || !codeEl.children) {
					return textLines.map((line) => line || "")
				}

				// Convert each line element to a ReactNode
				const highlightedLines: ReactNode[] = []

				for (const lineNode of codeEl.children) {
					const className = lineNode.type === "element" ? lineNode.properties?.className : undefined
					const isLineSpan =
						lineNode.type === "element" &&
						lineNode.tagName === "span" &&
						Array.isArray(className) &&
						className.includes("line")
					if (isLineSpan) {
						// This is a line span from Shiki
						const reactNode = toJsxRuntime(
							{ type: "element", tagName: "span", properties: {}, children: lineNode.children || [] },
							{ Fragment, jsx, jsxs },
						)
						highlightedLines.push(reactNode)
					}
				}

				// If we didn't get the expected structure, fall back to simple approach
				if (highlightedLines.length !== textLines.length) {
					// For each line, highlight it individually (fallback)
					return textLines.map((line) => {
						if (!line.trim()) return line

						try {
							const lineHast = highlighter.codeToHast(line, {
								lang,
								theme: shikiTheme,
								transformers: [createLineTransformer(lang, false)],
							})

							const lineCodeEl = getCodeElement(lineHast)
							if (!lineCodeEl || !lineCodeEl.children) {
								return line
							}

							return toJsxRuntime(
								{ type: "element", tagName: "span", properties: {}, children: lineCodeEl.children },
								{ Fragment, jsx, jsxs },
							)
						} catch {
							return line
						}
					})
				}

				return highlightedLines
			} catch {
				return textLines.map((line) => line || "")
			}
		}

		// Process both old and new text
		const oldLines = highlightAndExtractLines(oldText)
		const newLines = highlightAndExtractLines(newText)

		return { oldLines, newLines }
	} catch {
		// Fallback to plain text on any error
		return {
			oldLines: oldText.split("\n").map((line) => line || ""),
			newLines: newText.split("\n").map((line) => line || ""),
		}
	}
}
