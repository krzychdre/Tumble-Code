import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { X, Plus, Pencil, Trash2, Send } from "lucide-react"

import { useAppTranslation } from "@src/i18n/TranslationContext"
import { Button, StandardTooltip } from "@src/components/ui"
import MarkdownBlock from "../common/MarkdownBlock"

import { compilePlanReviewMessage, type PlanAnnotation } from "./planReviewMessage"
import { diffPlanMarkdown } from "./planMarkdownDiff"

interface PlanReviewSurfaceProps {
	markdown: string
	/** Content at the last closed review; when present, blocks that changed
	 * since then are highlighted in the rendered preview. */
	baselineMarkdown?: string
	filePath?: string
	onClose: () => void
	onSubmit: (compiledText: string) => void
	/**
	 * Reports the current draft notes (compiled) whenever they change, so the
	 * extension host can send them when the user clicks Approve on the pending
	 * review ask instead of the panel's own Send button.
	 */
	onDraftsChanged?: (compiledText: string, count: number) => void
	/** Bump to clear draft annotations from outside (drafts consumed by host). */
	resetSignal?: number
}

type Point = { x: number; y: number }

/** The one open note editor: a new note on a quote, or an existing note being edited. */
type NoteEditor = { kind: "new"; quote: string; pos: Point; text: string } | { kind: "edit"; id: string; text: string }

const textareaClass =
	"w-full text-sm bg-vscode-input-background text-vscode-input-foreground border border-input-frame rounded-control p-1 hover:border-input-frame-hover focus:outline-none focus-visible:border-vscode-focusBorder"

interface AnnotationListProps {
	annotations: PlanAnnotation[]
	editor: NoteEditor | null
	onEditorTextChange: (text: string) => void
	onStartEdit: (annotation: PlanAnnotation) => void
	onSaveEdit: () => void
	onCancelEdit: () => void
	onDelete: (id: string) => void
}

const AnnotationList = ({
	annotations,
	editor,
	onEditorTextChange,
	onStartEdit,
	onSaveEdit,
	onCancelEdit,
	onDelete,
}: AnnotationListProps) => {
	const { t } = useAppTranslation()

	if (annotations.length === 0) {
		return (
			<div className="flex flex-col gap-2 overflow-y-auto h-full">
				<p className="text-sm text-vscode-descriptionForeground p-2">{t("chat:planReview.emptyState")}</p>
			</div>
		)
	}

	return (
		<div className="flex flex-col gap-2 overflow-y-auto h-full">
			{annotations.map((ann) => (
				<div key={ann.id} className="border border-frame rounded-control bg-surface p-2 flex flex-col gap-1">
					<blockquote
						className="border-l-2 border-vscode-textLink-foreground pl-2 text-xs text-vscode-descriptionForeground line-clamp-3"
						style={{
							overflow: "hidden",
							display: "-webkit-box",
							WebkitLineClamp: 3,
							WebkitBoxOrient: "vertical",
						}}>
						{ann.quote}
					</blockquote>
					{editor?.kind === "edit" && editor.id === ann.id ? (
						<div className="flex flex-col gap-1">
							<textarea
								className={textareaClass}
								rows={2}
								value={editor.text}
								onChange={(e) => onEditorTextChange(e.target.value)}
								autoFocus
							/>
							<div className="flex gap-1">
								<Button variant="primary" size="sm" onClick={onSaveEdit}>
									{t("chat:planReview.save")}
								</Button>
								<Button variant="secondary" size="sm" onClick={onCancelEdit}>
									{t("chat:planReview.cancel")}
								</Button>
							</div>
						</div>
					) : (
						<>
							<p className="text-sm">{ann.note}</p>
							<div className="flex gap-1">
								<StandardTooltip content={t("chat:planReview.editNote")}>
									<button
										className="cursor-pointer p-1 rounded-control hover:bg-surface-hover focus-ring"
										onClick={() => onStartEdit(ann)}
										aria-label={t("chat:planReview.editNote")}>
										<Pencil className="w-3.5 h-3.5" />
									</button>
								</StandardTooltip>
								<StandardTooltip content={t("chat:planReview.deleteNote")}>
									<button
										className="cursor-pointer p-1 rounded-control hover:bg-surface-hover focus-ring"
										onClick={() => onDelete(ann.id)}
										aria-label={t("chat:planReview.deleteNote")}>
										<Trash2 className="w-3.5 h-3.5" />
									</button>
								</StandardTooltip>
							</div>
						</>
					)}
				</div>
			))}
		</div>
	)
}

/**
 * Best-effort highlight of annotated quotes using the CSS Custom Highlight API.
 * Wrapped in try/catch so failures (e.g. jsdom) are contained.
 */
function highlightAnnotations(container: HTMLElement, annotations: PlanAnnotation[]) {
	try {
		if (typeof CSS === "undefined" || !("highlights" in CSS)) return

		// Collect all text nodes and build a concatenated string with offset map.
		const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, null)
		const textNodes: { node: Text; start: number; end: number }[] = []
		let offset = 0
		let n: Node | null
		while ((n = walker.nextNode())) {
			const text = n as Text
			textNodes.push({ node: text, start: offset, end: offset + text.textContent!.length })
			offset += text.textContent!.length
		}
		const fullText = textNodes.map((tn) => tn.node.textContent!).join("")

		// Normalize whitespace in full text for matching.
		const normalizedFull = fullText.replace(/\s+/g, " ")

		// Build a mapping from normalized positions to original positions.
		// We build a parallel array of original indices for each normalized char.
		const origIndices: number[] = []
		let lastWasSpace = false
		for (let i = 0; i < fullText.length; i++) {
			const ch = fullText[i]
			if (/\s/.test(ch)) {
				if (!lastWasSpace) {
					origIndices.push(i)
					lastWasSpace = true
				}
			} else {
				origIndices.push(i)
				lastWasSpace = false
			}
		}

		const ranges: Range[] = []

		for (const ann of annotations) {
			const normalizedQuote = ann.quote.replace(/\s+/g, " ").trim()
			if (!normalizedQuote) continue

			const idx = normalizedFull.indexOf(normalizedQuote)
			if (idx === -1) continue

			// Map normalized indices back to original indices.
			const origStart = origIndices[idx]
			const origEnd = origIndices[idx + normalizedQuote.length - 1] + 1

			// Find the text nodes that contain the start and end offsets.
			const startNode = textNodes.find((tn) => tn.start <= origStart && tn.end > origStart)
			const endNode = textNodes.find((tn) => tn.start < origEnd && tn.end >= origEnd)
			if (!startNode || !endNode) continue

			const range = document.createRange()
			range.setStart(startNode.node, origStart - startNode.start)
			range.setEnd(endNode.node, origEnd - endNode.start)
			ranges.push(range)
		}

		const highlight = new Highlight(...ranges)
		CSS.highlights.set("plan-review-annotation", highlight)
	} catch {
		// Silently skip — highlighting is cosmetic.
	}
}

function clearHighlights() {
	try {
		if (typeof CSS === "undefined" || !("highlights" in CSS)) return
		CSS.highlights.delete("plan-review-annotation")
	} catch {
		// ignore
	}
}

export const PlanReviewSurface: React.FC<PlanReviewSurfaceProps> = ({
	markdown,
	baselineMarkdown,
	filePath,
	onClose,
	onSubmit,
	onDraftsChanged,
	resetSignal,
}) => {
	const { t } = useAppTranslation()

	const diffSegments = useMemo(() => diffPlanMarkdown(baselineMarkdown, markdown), [baselineMarkdown, markdown])
	const hasChanges = useMemo(() => diffSegments.some((s) => s.kind !== "same"), [diffSegments])

	const [annotations, setAnnotations] = useState<PlanAnnotation[]>([])
	// The "Add note" chip over the current selection. The quote is captured with it because clicking
	// the chip collapses the browser selection before the click handler runs.
	const [chip, setChip] = useState<{ quote: string; pos: Point } | null>(null)
	const [editor, setEditor] = useState<NoteEditor | null>(null)
	const [isWide, setIsWide] = useState(false)
	const isWritingNewNote = editor?.kind === "new"

	const rootRef = useRef<HTMLDivElement>(null)
	const markdownRef = useRef<HTMLDivElement>(null)
	const chipTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

	// Keep the host informed about draft notes so clicking Approve on the
	// pending review ask can send them (the user shouldn't have to find the
	// panel's own Send button).
	useEffect(() => {
		onDraftsChanged?.(
			annotations.length > 0 ? compilePlanReviewMessage(annotations, "", filePath) : "",
			annotations.length,
		)
	}, [annotations, filePath, onDraftsChanged])

	const keyedDiffSegments = useMemo(() => {
		const seen = new Map<string, number>()
		return diffSegments.map((segment) => {
			const content = segment.kind === "removed" ? segment.text : segment.markdown
			const base = `${segment.kind}:${content.slice(0, 48)}:${content.length}`
			const count = (seen.get(base) ?? 0) + 1
			seen.set(base, count)
			return { key: `${base}:${count}`, segment }
		})
	}, [diffSegments])

	// Clear any pending chip timer on unmount.
	useEffect(() => {
		return () => {
			if (chipTimerRef.current) {
				clearTimeout(chipTimerRef.current)
				chipTimerRef.current = null
			}
		}
	}, [])

	// External reset: the host consumed the drafts (e.g. Approve sent them).
	const lastResetRef = useRef(resetSignal)
	useEffect(() => {
		if (resetSignal !== lastResetRef.current) {
			lastResetRef.current = resetSignal
			if (chipTimerRef.current) {
				clearTimeout(chipTimerRef.current)
				chipTimerRef.current = null
			}
			setAnnotations([])
			setEditor(null)
			setChip(null)
		}
	}, [resetSignal])

	// Responsive layout: side column when wide, bottom section when narrow.
	useLayoutEffect(() => {
		const el = rootRef.current
		if (!el) return
		const ro = new ResizeObserver((entries) => {
			const w = entries[0]?.contentRect.width ?? 0
			setIsWide(w >= 640)
		})
		ro.observe(el)
		return () => ro.disconnect()
	}, [])

	// Re-run highlights when annotations or markdown change.
	useLayoutEffect(() => {
		const container = markdownRef.current
		if (!container) return
		clearHighlights()
		if (annotations.length > 0) {
			highlightAnnotations(container, annotations)
		}
		return () => clearHighlights()
	}, [annotations, markdown])

	// Inject the CSS highlight rule once.
	useLayoutEffect(() => {
		const styleId = "plan-review-highlight-style"
		if (document.getElementById(styleId)) return
		const style = document.createElement("style")
		style.id = styleId
		style.textContent = `::highlight(plan-review-annotation) { background-color: color-mix(in srgb, var(--vscode-editor-findMatchHighlightBackground, color-mix(in srgb, var(--vscode-charts-orange) 27%, transparent)) 50%, transparent); }`
		document.head.appendChild(style)
		return () => {
			document.getElementById(styleId)?.remove()
		}
	}, [])

	const handleMouseUp = useCallback(() => {
		// Ignore selection changes while a note is being written (e.g. clicks
		// inside the editor textarea also bubble a mouseup from the container).
		if (isWritingNewNote) return
		if (chipTimerRef.current) {
			clearTimeout(chipTimerRef.current)
		}
		// Small delay to let selection settle.
		chipTimerRef.current = setTimeout(() => {
			const container = markdownRef.current
			if (!container) return
			const sel = window.getSelection()
			if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
				setChip(null)
				return
			}
			const range = sel.getRangeAt(0)
			// Check that selection is within the markdown container.
			if (!container.contains(range.commonAncestorContainer)) {
				setChip(null)
				return
			}
			const quote = sel.toString().trim().replace(/\s+/g, " ")
			if (!quote) {
				setChip(null)
				return
			}
			const rect = range.getBoundingClientRect()
			if (rect.width === 0 && rect.height === 0) {
				setChip(null)
				return
			}
			const containerRect = container.getBoundingClientRect()
			// Position relative to the container's scrolled content, clamped.
			const x = Math.max(
				0,
				Math.min(
					rect.left - containerRect.left + container.scrollLeft + rect.width / 2 - 40,
					container.clientWidth - 80,
				),
			)
			const y = Math.max(0, rect.top - containerRect.top + container.scrollTop - 40)
			setChip({ quote, pos: { x, y } })
		}, 10)
	}, [isWritingNewNote])

	const handleAddNote = () => {
		if (!chip) return
		setEditor({ kind: "new", quote: chip.quote, pos: chip.pos, text: "" })
		setChip(null)
	}

	const setEditorText = (text: string) => setEditor((prev) => prev && { ...prev, text })

	const handleSaveEditor = () => {
		if (!editor) return
		const note = editor.text.trim()
		if (editor.kind === "new" && note) {
			setAnnotations((prev) => [...prev, { id: crypto.randomUUID(), quote: editor.quote, note }])
			window.getSelection()?.removeAllRanges()
		} else if (editor.kind === "edit" && note) {
			setAnnotations((prev) => prev.map((a) => (a.id === editor.id ? { ...a, note } : a)))
		}
		setEditor(null)
	}

	const handleDelete = (id: string) => setAnnotations((prev) => prev.filter((a) => a.id !== id))

	const canSend = annotations.length > 0

	const handleSend = useCallback(() => {
		const compiled = compilePlanReviewMessage(annotations, "", filePath)
		onSubmit(compiled)
		// The panel stays open after sending (the model's revision streams in
		// via live updates) — clear the drafts so the next review round starts
		// clean instead of re-sending the same notes.
		setAnnotations([])
	}, [annotations, filePath, onSubmit])

	return (
		<div
			ref={rootRef}
			// Pinned to the viewport: the webview body has no height, so h-full
			// would grow with content and scroll the footer out of view.
			className="fixed inset-0 flex flex-col"
			style={{ background: "var(--vscode-editor-background)" }}>
			{/* Header */}
			<div className="flex items-center justify-between px-4 py-2 border-b border-frame shrink-0">
				<div className="flex items-baseline gap-2 min-w-0">
					<h2 className="text-base font-bold shrink-0">{t("chat:planReview.title")}</h2>
					{filePath && (
						<code className="text-xs text-vscode-descriptionForeground truncate" title={filePath}>
							{filePath}
						</code>
					)}
					{hasChanges && (
						<span
							data-testid="plan-diff-badge"
							className="text-xs px-1.5 py-0.5 shrink-0 rounded-control"
							style={{
								background:
									"var(--vscode-diffEditor-insertedTextBackground, color-mix(in srgb, var(--vscode-charts-green) 15%, transparent))",
								color: "var(--vscode-foreground)",
							}}>
							{t("chat:planReview.changesHighlighted")}
						</span>
					)}
				</div>
				<button
					className="cursor-pointer p-1 rounded-control hover:bg-surface-hover shrink-0 focus-ring"
					onClick={onClose}
					aria-label={t("chat:planReview.cancel")}>
					<X className="w-5 h-5" />
				</button>
			</div>

			{/* Main area */}
			<div className={isWide ? "flex flex-row flex-1 overflow-hidden" : "flex flex-col flex-1 overflow-hidden"}>
				{/* Markdown rendering area */}
				<div
					ref={markdownRef}
					className="flex-1 overflow-y-auto p-4 relative"
					onMouseUp={handleMouseUp}
					style={{ position: "relative" }}>
					{keyedDiffSegments.map(({ key, segment }) =>
						segment.kind === "removed" ? (
							<div
								key={key}
								data-testid="plan-diff-removed"
								title={t("chat:planReview.removedContent")}
								className="my-2 px-2 py-1 text-xs text-vscode-descriptionForeground whitespace-pre-wrap line-through"
								style={{
									background:
										"var(--vscode-diffEditor-removedTextBackground, color-mix(in srgb, var(--vscode-errorForeground) 15%, transparent))",
									borderLeft:
										"3px solid var(--vscode-editorGutter-deletedBackground, var(--vscode-errorForeground))",
								}}>
								{segment.text}
							</div>
						) : segment.kind === "changed" ? (
							<div
								key={key}
								data-testid="plan-diff-changed"
								className="my-1 px-2"
								style={{
									background:
										"var(--vscode-diffEditor-insertedTextBackground, color-mix(in srgb, var(--vscode-charts-green) 15%, transparent))",
									borderLeft:
										"3px solid var(--vscode-editorGutter-addedBackground, var(--vscode-charts-green))",
								}}>
								<MarkdownBlock markdown={segment.markdown} />
							</div>
						) : (
							<MarkdownBlock key={key} markdown={segment.markdown} />
						),
					)}

					{/* Floating "Add note" chip */}
					{chip && !isWritingNewNote && (
						<button
							className="absolute z-10 flex items-center gap-1 px-2 py-1 text-xs rounded-control cursor-pointer focus-ring"
							style={{
								left: chip.pos.x,
								top: chip.pos.y,
								background: "var(--vscode-button-background)",
								color: "var(--vscode-button-foreground)",
								boxShadow: "0 2px 8px var(--vscode-widget-shadow)",
							}}
							// Keep the text selection visible while clicking the chip.
							onMouseDown={(e) => e.preventDefault()}
							onClick={handleAddNote}>
							<Plus className="w-3 h-3" />
							{t("chat:planReview.addNote")}
						</button>
					)}

					{/* Inline note editor */}
					{editor?.kind === "new" && (
						<div
							className="absolute z-20 flex flex-col gap-1 p-2 border border-frame-hover rounded-floating"
							style={{
								left: editor.pos.x,
								top: editor.pos.y,
								background: "var(--vscode-editor-background)",
								boxShadow: "0 8px 28px var(--vscode-widget-shadow)",
								minWidth: 240,
							}}>
							<textarea
								className={textareaClass}
								rows={3}
								placeholder={t("chat:planReview.notePlaceholder")}
								value={editor.text}
								onChange={(e) => setEditorText(e.target.value)}
								autoFocus
							/>
							<div className="flex gap-1 justify-end">
								<Button variant="primary" size="sm" onClick={handleSaveEditor}>
									{t("chat:planReview.save")}
								</Button>
								<Button variant="secondary" size="sm" onClick={() => setEditor(null)}>
									{t("chat:planReview.cancel")}
								</Button>
							</div>
						</div>
					)}
				</div>

				{/* Notes panel */}
				<div
					className={
						isWide
							? "w-72 border-l border-frame p-2 shrink-0 overflow-hidden"
							: "max-h-[200px] border-t border-frame p-2 shrink-0"
					}>
					<AnnotationList
						annotations={annotations}
						editor={editor}
						onEditorTextChange={setEditorText}
						onStartEdit={(annotation) =>
							setEditor({ kind: "edit", id: annotation.id, text: annotation.note })
						}
						onSaveEdit={handleSaveEditor}
						onCancelEdit={() => setEditor(null)}
						onDelete={handleDelete}
					/>
				</div>
			</div>

			{/* Footer: always visible action bar */}
			<div
				className="flex items-center justify-between gap-2 px-4 py-3 border-t border-frame shrink-0"
				style={{ background: "var(--vscode-editorWidget-background)" }}>
				<span className="text-sm text-vscode-descriptionForeground">
					{annotations.length > 0
						? t("chat:planReview.notesCount", { count: annotations.length })
						: t("chat:planReview.emptyState")}
				</span>
				<div className="flex gap-2 shrink-0">
					<Button variant="secondary" onClick={onClose}>
						{t("chat:planReview.cancel")}
					</Button>
					<Button variant="primary" disabled={!canSend} onClick={handleSend}>
						<Send className="w-3.5 h-3.5 mr-1" />
						{annotations.length > 0
							? `${t("chat:planReview.send")} (${annotations.length})`
							: t("chat:planReview.send")}
					</Button>
				</div>
			</div>
		</div>
	)
}
