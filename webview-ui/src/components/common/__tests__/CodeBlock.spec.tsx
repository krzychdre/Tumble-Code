// npx vitest run src/components/common/__tests__/CodeBlock.spec.tsx

import { render, screen, fireEvent, act, waitFor } from "@/utils/test-utils"

import CodeBlock, { HIGHLIGHT_INTERVAL_MS } from "../CodeBlock"
import { getHighlighter } from "../../../utils/highlighter"

// Mock the translation context
vi.mock("../../../i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string) => {
			// Return fixed English strings for tests
			const translations: { [key: string]: string } = {
				"chat:codeblock.tooltips.copy_code": "Copy code",
				"chat:codeblock.tooltips.expand": "Expand code block",
				"chat:codeblock.tooltips.collapse": "Collapse code block",
			}
			return translations[key] || key
		},
	}),
}))

// Mock shiki module
vi.mock("shiki", () => ({
	bundledLanguages: {
		typescript: {},
		javascript: {},
		txt: {},
	},
}))

// Mock the highlighter utility
vi.mock("../../../utils/highlighter", () => {
	const mockHighlighter = {
		codeToHtml: vi.fn().mockImplementation((code, options) => {
			const theme = options.theme === "github-light" ? "light" : "dark"
			return `<pre><code class="hljs language-${options.lang}">${code} [${theme}-theme]</code></pre>`
		}),
		codeToHast: vi.fn().mockImplementation((code, options) => {
			const theme = options.theme === "github-light" ? "light" : "dark"
			// Return a comprehensive HAST node structure that matches Shiki's output
			// Apply transformers if provided
			const preNode = {
				type: "element",
				tagName: "pre",
				properties: {},
				children: [
					{
						type: "element",
						tagName: "code",
						properties: { className: [`hljs`, `language-${options.lang}`] },
						children: [
							{
								type: "text",
								value: `${code} [${theme}-theme]`,
							},
						],
					},
				],
			}

			// Apply transformers if they exist
			if (options.transformers) {
				for (const transformer of options.transformers) {
					if (transformer.pre) {
						transformer.pre(preNode)
					}
					if (transformer.code && preNode.children[0]) {
						transformer.code(preNode.children[0])
					}
				}
			}

			return preNode
		}),
	}

	return {
		normalizeLanguage: vi.fn((lang) => lang || "txt"),
		isLanguageLoaded: vi.fn().mockReturnValue(true),
		getHighlighter: vi.fn().mockResolvedValue(mockHighlighter),
	}
})

// Mock clipboard utility
vi.mock("../../../utils/clipboard", () => ({
	useCopyToClipboard: () => ({
		showCopyFeedback: false,
		copyWithFeedback: vi.fn(),
	}),
}))

describe("CodeBlock", () => {
	const mockIntersectionObserver = vi.fn()
	const originalGetComputedStyle = window.getComputedStyle

	beforeEach(() => {
		// Mock scroll container
		const scrollContainer = document.createElement("div")
		scrollContainer.setAttribute("data-virtuoso-scroller", "true")
		document.body.appendChild(scrollContainer)

		// Mock IntersectionObserver
		window.IntersectionObserver = mockIntersectionObserver

		// Mock getComputedStyle
		window.getComputedStyle = vi.fn().mockImplementation((element) => ({
			...originalGetComputedStyle(element),
			getPropertyValue: () => "12px",
		}))
	})

	afterEach(() => {
		vi.clearAllMocks()
		const scrollContainer = document.querySelector('[data-virtuoso-scroller="true"]')
		if (scrollContainer) {
			document.body.removeChild(scrollContainer)
		}
		window.getComputedStyle = originalGetComputedStyle
	})

	it("renders basic syntax highlighting", async () => {
		const code = "const x = 1;\nconsole.log(x);"

		await act(async () => {
			render(<CodeBlock source={code} language="typescript" />)
		})

		expect(screen.getByText(/const x = 1/)).toBeInTheDocument()
	})

	it("handles theme switching", async () => {
		const code = "const x = 1;"

		await act(async () => {
			const { rerender } = render(<CodeBlock source={code} language="typescript" />)

			// Simulate light theme
			document.body.className = "light"
			rerender(<CodeBlock source={code} language="typescript" />)
		})

		expect(screen.getByText(/\[light-theme\]/)).toBeInTheDocument()

		await act(async () => {
			document.body.className = "dark"
			render(<CodeBlock source={code} language="typescript" />)
		})

		expect(screen.getByText(/\[dark-theme\]/)).toBeInTheDocument()
	})

	// Regression: token colors are baked inline into the highlighted JSX, so a
	// class flip on <body> after the first highlight completed must re-run
	// highlighting with the new theme (not only on remount/source change).
	it("re-highlights with the new theme after a mid-session theme switch", async () => {
		const code = "const x = 1;"
		document.body.className = "github-dark"
		const highlighter = await getHighlighter("typescript", "github-dark")

		try {
			render(<CodeBlock source={code} language="typescript" />)

			// First highlight completes with the dark theme.
			await waitFor(() =>
				expect(highlighter.codeToHast).toHaveBeenCalledWith(
					code,
					expect.objectContaining({ theme: "github-dark" }),
				),
			)

			await act(async () => {
				document.body.className = "github-light"
			})

			// The class flip re-runs highlighting (throttled by HIGHLIGHT_INTERVAL_MS).
			await waitFor(() =>
				expect(highlighter.codeToHast).toHaveBeenCalledWith(
					code,
					expect.objectContaining({ theme: "github-light" }),
				),
			)
			expect(screen.getByText(/\[light-theme\]/)).toBeInTheDocument()
		} finally {
			document.body.className = ""
		}
	})

	it("handles invalid language gracefully", async () => {
		const code = "some code"

		await act(async () => {
			render(<CodeBlock source={code} language="invalid-lang" />)
		})

		expect(screen.getByText(/some code/)).toBeInTheDocument()
	})

	it("handles WASM loading errors", async () => {
		const mockError = new Error("WASM load failed")
		const highlighterUtil = await import("../../../utils/highlighter")
		vi.mocked(highlighterUtil.getHighlighter).mockRejectedValueOnce(mockError)

		const code = "const x = 1;"
		const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {})

		await act(async () => {
			render(<CodeBlock source={code} language="typescript" />)
		})

		expect(consoleSpy).toHaveBeenCalledWith(
			"[CodeBlock] Syntax highlighting error:",
			mockError,
			"\nStack trace:",
			mockError.stack,
		)
		expect(screen.getByText(/const x = 1;/)).toBeInTheDocument()

		consoleSpy.mockRestore()
	})

	it("verifies highlighter utility is used correctly", async () => {
		const code = "const x = 1;"
		const highlighterUtil = await import("../../../utils/highlighter")

		await act(async () => {
			render(<CodeBlock source={code} language="typescript" />)
		})

		// Verify getHighlighter was called with the right language and the
		// theme matching the current body class (dark when no vscode-light class)
		expect(highlighterUtil.getHighlighter).toHaveBeenCalledWith("typescript", "github-dark")
		expect(highlighterUtil.normalizeLanguage).toHaveBeenCalledWith("typescript")
	})

	it("handles copy functionality", async () => {
		const code = "const x = 1;"
		const { container } = render(<CodeBlock source={code} language="typescript" />)

		// Simulate code block visibility
		const codeBlock = container.querySelector("[data-partially-visible]")
		if (codeBlock) {
			codeBlock.setAttribute("data-partially-visible", "true")
		}

		// Find the copy button by looking for the button containing the Copy icon
		const buttons = screen.getAllByRole("button")
		const copyButton = buttons.find((btn) => btn.querySelector("svg.lucide-copy"))

		expect(copyButton).toBeTruthy()
		if (copyButton) {
			await act(async () => {
				fireEvent.click(copyButton)
			})
		}
	})

	it("re-highlights a streaming block at most once per interval and ends on the full source", async () => {
		const highlighter = await getHighlighter("typescript", "github-dark")
		vi.useFakeTimers()
		let source = "a"
		const { rerender } = render(<CodeBlock source={source} language="typescript" />)
		// Flush the initial highlight before streaming starts.
		await act(async () => {
			await Promise.resolve()
		})
		// 20 tokens, 10 ms apart.
		for (let i = 0; i < 20; i++) {
			await act(async () => {
				await vi.advanceTimersByTimeAsync(10)
			})
			source += "b"
			rerender(<CodeBlock source={source} language="typescript" />)
		}
		await act(async () => {
			await vi.advanceTimersByTimeAsync(HIGHLIGHT_INTERVAL_MS)
		})
		vi.useRealTimers()

		const highlighted = vi.mocked(highlighter.codeToHast).mock.calls.map(([code]) => code)
		expect(highlighted).toHaveLength(3)
		expect(highlighted.at(-1)).toBe(source)
	})

	// A block taller than the 500px window shade gets a toggle that lifts and restores the limit,
	// then scrolls the block back into view once the transition is over.
	it("the window-shade toggle of a tall block lifts and restores the height limit", () => {
		const tall = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(600)
		const { container } = render(<CodeBlock source={"a\nb"} language="typescript" />)
		tall.mockRestore()
		const scroller = container.querySelector(".code-block-scroller") as HTMLElement
		expect(scroller.style.maxHeight).toBe("500px")
		vi.useFakeTimers()
		const scrollIntoView = vi.mocked(Element.prototype.scrollIntoView)
		scrollIntoView.mockClear()

		const toggle = () => container.querySelector(".code-block-toolbar button") as HTMLElement
		fireEvent.click(toggle())
		expect(scroller.style.maxHeight).toBe("none")
		act(() => {
			vi.runAllTimers()
		})
		expect(scrollIntoView).toHaveBeenCalledTimes(1)

		fireEvent.click(toggle())
		expect(scroller.style.maxHeight).toBe("500px")
		vi.useRealTimers()
	})

	it("shares a single MutationObserver across multiple CodeBlock instances", () => {
		const observeSpy = vi.fn()
		const disconnectSpy = vi.fn()
		const OriginalObserver = globalThis.MutationObserver
		globalThis.MutationObserver = vi.fn().mockImplementation(function () {
			return { observe: observeSpy, disconnect: disconnectSpy }
		}) as unknown as typeof MutationObserver

		try {
			const { unmount } = render(
				<>
					<CodeBlock source="const a = 1" language="typescript" />
					<CodeBlock source="const b = 2" language="typescript" />
					<CodeBlock source="const c = 3" language="typescript" />
				</>,
			)
			expect(observeSpy).toHaveBeenCalledTimes(1)
			unmount()
			expect(disconnectSpy).toHaveBeenCalledTimes(1)
		} finally {
			globalThis.MutationObserver = OriginalObserver
		}
	})
})
