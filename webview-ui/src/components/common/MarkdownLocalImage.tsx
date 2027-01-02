import React, { useContext, useEffect, useState, useSyncExternalStore } from "react"
import { LRUCache } from "lru-cache"

import { ExtensionStoreContext } from "@src/context/extensionContexts"
import { request } from "@src/utils/extensionBus"
import { vscode } from "@src/utils/vscode"
import { decodeFilePath, toOpenFileLinkText } from "@src/utils/windows-file-links"

type CacheEntry = {
	uri: string
	filePath?: string
	fetchedAt: number
}

const CACHE_TTL_MS = 2_000
const REQUEST_TIMEOUT_MS = 10_000
const localImageCache = new LRUCache<string, CacheEntry>({ max: 200, ttl: CACHE_TTL_MS })

const noopSubscribe = () => () => {}
const getUndefinedCwd = (): string | undefined => undefined

function useOptionalCwd(): string | undefined {
	const store = useContext(ExtensionStoreContext)
	return useSyncExternalStore(
		store ? store.subscribe : noopSubscribe,
		store ? () => store.getValue().cwd : getUndefinedCwd,
	)
}

function normalizeForOpenFile(src: string): string {
	let filePath = decodeFilePath(src.replace(/^file:\/\//i, ""))
	if (/^\/[a-zA-Z]:[\\/]/.test(filePath)) {
		filePath = filePath.slice(1)
	}
	return filePath
}

type ImageState = {
	key: string
	uri: string | null
	filePath?: string
	status: "loading" | "resolved" | "error"
}

export interface MarkdownLocalImageProps extends Omit<React.ImgHTMLAttributes<HTMLImageElement>, "src"> {
	src: string
}

export function MarkdownLocalImage({ src, alt, onClick, onError, title, ...imgProps }: MarkdownLocalImageProps) {
	const cwd = useOptionalCwd()
	const cacheKey = `${cwd ?? ""}\0${src}`
	const cached = localImageCache.get(cacheKey)

	const [state, setState] = useState<ImageState>(() =>
		cached
			? { key: cacheKey, uri: cached.uri, filePath: cached.filePath, status: "resolved" }
			: { key: cacheKey, uri: null, filePath: undefined, status: "loading" },
	)
	const [imgErrorKey, setImgErrorKey] = useState<string | null>(null)

	useEffect(() => {
		const existing = localImageCache.get(cacheKey)
		if (existing && Date.now() - existing.fetchedAt < CACHE_TTL_MS) {
			return
		}

		const controller = new AbortController()

		request({
			build: (requestId) => ({ type: "resolveLocalImage", text: src, requestId }),
			responseType: "localImage",
			responseId: (message) => message.requestId,
			timeoutMs: REQUEST_TIMEOUT_MS,
			signal: controller.signal,
		}).then(
			(message) => {
				if (controller.signal.aborted) {
					return
				}
				const result = message.localImage
				if (result && result.uri) {
					const uriChanged = !existing || existing.uri !== result.uri || existing.filePath !== result.filePath
					localImageCache.set(cacheKey, {
						uri: result.uri,
						filePath: result.filePath,
						fetchedAt: Date.now(),
					})
					if (uriChanged) {
						setImgErrorKey((prev) => (prev === cacheKey ? null : prev))
						setState({ key: cacheKey, uri: result.uri, filePath: result.filePath, status: "resolved" })
					}
				} else if (!existing) {
					setState({ key: cacheKey, uri: null, filePath: result?.filePath, status: "error" })
				}
			},
			(error) => {
				if (controller.signal.aborted || (error instanceof Error && error.name === "AbortError")) {
					return
				}
				if (!existing) {
					setState({ key: cacheKey, uri: null, filePath: undefined, status: "error" })
				}
			},
		)

		return () => {
			controller.abort()
		}
	}, [cacheKey, src])

	const current: ImageState =
		state.key === cacheKey
			? state
			: cached
				? { key: cacheKey, uri: cached.uri, filePath: cached.filePath, status: "resolved" }
				: { key: cacheKey, uri: null, filePath: undefined, status: "loading" }

	const imgError = imgErrorKey === cacheKey

	const openFallbackAsFile = (e: React.MouseEvent<HTMLSpanElement> | React.KeyboardEvent<HTMLSpanElement>) => {
		if (e.currentTarget.closest("a")) {
			return
		}
		e.preventDefault()
		vscode.postMessage({ type: "openFile", text: toOpenFileLinkText(normalizeForOpenFile(src)) })
	}

	const handleFallbackKeyDown = (e: React.KeyboardEvent<HTMLSpanElement>) => {
		if (e.key === "Enter" || e.key === " ") {
			openFallbackAsFile(e)
		}
	}

	if (current.status === "loading") {
		return <span className="markdown-local-image-pending" data-local-image-pending={src} aria-label={alt || src} />
	}

	if (current.status === "resolved" && current.uri && !imgError) {
		const handleClick = (e: React.MouseEvent<HTMLImageElement>) => {
			onClick?.(e)
			if (e.defaultPrevented || e.currentTarget.closest("a")) {
				return
			}
			e.preventDefault()
			vscode.postMessage({ type: "openImage", text: current.filePath ?? current.uri! })
		}

		const handleError = (e: React.SyntheticEvent<HTMLImageElement, Event>) => {
			onError?.(e)
			setImgErrorKey(cacheKey)
		}

		return (
			<img
				{...imgProps}
				src={current.uri}
				alt={alt}
				data-openable="true"
				title={title ?? current.filePath ?? alt}
				onClick={handleClick}
				onError={handleError}
			/>
		)
	}

	const label = alt && alt !== src ? `[${alt}] (${src})` : `[${alt || src}]`

	return (
		<span
			role="button"
			tabIndex={0}
			className="markdown-local-image-fallback"
			title={current.filePath ?? src}
			onClick={openFallbackAsFile}
			onKeyDown={handleFallbackKeyDown}>
			{label}
		</span>
	)
}
