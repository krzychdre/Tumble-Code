import { useState, useCallback, useEffect, useRef } from "react"

import { useAppTranslation } from "@src/i18n/TranslationContext"
import { Button, Input, StandardTooltip } from "@src/components/ui"

import { convertHeadersToObject } from "../../utils/headers"
import type { SetApiConfigurationField } from "../shared"

/** Canonical key for comparing header maps regardless of key order or object identity. */
const serializeHeaders = (headers?: Record<string, string>): string =>
	JSON.stringify(Object.entries(headers || {}).sort(([a], [b]) => a.localeCompare(b)))

type CustomHeadersEditorProps = {
	profileId?: string
	openAiHeaders?: Record<string, string>
	setApiConfigurationField: SetApiConfigurationField
	onDraftHeadersChange: (headers: Record<string, string>) => void
}

export const CustomHeadersEditor = ({
	profileId,
	openAiHeaders,
	setApiConfigurationField,
	onDraftHeadersChange,
}: CustomHeadersEditorProps) => {
	const { t } = useAppTranslation()
	const headersKey = serializeHeaders(openAiHeaders)

	const [customHeaders, setCustomHeaders] = useState<[string, string][]>(() => Object.entries(openAiHeaders || {}))
	const headersDirtyRef = useRef(false)
	const prevProfileIdRef = useRef(profileId)
	const lastHeadersKeyRef = useRef(headersKey)

	const handleAddCustomHeader = useCallback(() => {
		headersDirtyRef.current = true
		// Only update the local state to show the new row in the UI.
		setCustomHeaders((prev) => [...prev, ["", ""]])
		// Do not update the main configuration yet, wait for user input.
	}, [])

	const handleUpdateHeaderKey = useCallback((index: number, newKey: string) => {
		headersDirtyRef.current = true
		setCustomHeaders((prev) => {
			const updated = [...prev]

			if (updated[index]) {
				updated[index] = [newKey, updated[index][1]]
			}

			return updated
		})
	}, [])

	const handleUpdateHeaderValue = useCallback((index: number, newValue: string) => {
		headersDirtyRef.current = true
		setCustomHeaders((prev) => {
			const updated = [...prev]

			if (updated[index]) {
				updated[index] = [updated[index][0], newValue]
			}

			return updated
		})
	}, [])

	const handleRemoveCustomHeader = useCallback((index: number) => {
		headersDirtyRef.current = true
		setCustomHeaders((prev) => prev.filter((_, i) => i !== index))
	}, [])

	// Sync local header rows when switching profiles or receiving external openAiHeaders updates.
	// Declared before the debounced flush effect so profile switches clear dirty state before it runs.
	useEffect(() => {
		const profileChanged = prevProfileIdRef.current !== profileId
		const headersChanged = lastHeadersKeyRef.current !== headersKey
		if (!profileChanged && !headersChanged) {
			return
		}

		prevProfileIdRef.current = profileId
		lastHeadersKeyRef.current = headersKey
		headersDirtyRef.current = false
		setCustomHeaders(Object.entries(openAiHeaders || {}))
	}, [profileId, headersKey, openAiHeaders])

	// Keep the parent's probe callback fed with the latest (possibly unsaved) header rows.
	useEffect(() => {
		onDraftHeadersChange(convertHeadersToObject(customHeaders))
	}, [customHeaders, onDraftHeadersChange])

	// Flush user-edited headers to the parent component's state after a short debounce.
	useEffect(() => {
		if (!headersDirtyRef.current) {
			return
		}

		const timer = setTimeout(() => {
			if (!headersDirtyRef.current) {
				return
			}
			const headerObject = convertHeadersToObject(customHeaders)
			lastHeadersKeyRef.current = serializeHeaders(headerObject)
			headersDirtyRef.current = false
			setApiConfigurationField("openAiHeaders", headerObject, false)
		}, 300)

		return () => clearTimeout(timer)
	}, [customHeaders, profileId, headersKey, setApiConfigurationField])

	return (
		<div className="mb-4">
			<div className="flex justify-between items-center mb-2">
				<label className="block font-medium">{t("settings:providers.customHeaders")}</label>
				<StandardTooltip content={t("settings:common.add")}>
					<Button aria-label={t("settings:common.add")} variant="icon" onClick={handleAddCustomHeader}>
						<span className="codicon codicon-add"></span>
					</Button>
				</StandardTooltip>
			</div>
			{!customHeaders.length ? (
				<div className="text-sm text-vscode-descriptionForeground">
					{t("settings:providers.noCustomHeaders")}
				</div>
			) : (
				customHeaders.map(([key, value], index) => (
					<div key={index} className="flex items-center mb-2">
						<Input
							value={key}
							className="flex-1 mr-2"
							placeholder={t("settings:providers.headerName")}
							onChange={(e) => handleUpdateHeaderKey(index, e.target.value)}
						/>
						<Input
							value={value}
							className="flex-1 mr-2"
							placeholder={t("settings:providers.headerValue")}
							onChange={(e) => handleUpdateHeaderValue(index, e.target.value)}
						/>
						<StandardTooltip content={t("settings:common.remove")}>
							<Button
								aria-label={t("settings:common.remove")}
								variant="icon"
								onClick={() => handleRemoveCustomHeader(index)}>
								<span className="codicon codicon-trash"></span>
							</Button>
						</StandardTooltip>
					</div>
				))
			)}
		</div>
	)
}
