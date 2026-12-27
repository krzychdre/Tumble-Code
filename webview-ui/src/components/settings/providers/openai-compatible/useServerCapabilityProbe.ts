import { useState, useEffect, useRef } from "react"

import {
	type ExtensionMessage,
	type ProviderSettings,
	type ProviderSettingsWithId,
	openAiModelInfoSaneDefaults,
} from "@tumble-code/types"

import { vscode } from "@src/utils/vscode"

import type { SetApiConfigurationField } from "../shared"

type ProbeStatus =
	| { kind: "idle" }
	| { kind: "probing" }
	| { kind: "detected"; details: string }
	| { kind: "noMetadata" }
	| { kind: "failed"; error: string }

type UseServerCapabilityProbeOptions = {
	apiConfiguration: ProviderSettings
	setApiConfigurationField: SetApiConfigurationField
	getCurrentHeaders: () => Record<string, string>
}

export const useServerCapabilityProbe = ({
	apiConfiguration,
	setApiConfigurationField,
	getCurrentHeaders,
}: UseServerCapabilityProbeOptions) => {
	const profileId = (apiConfiguration as ProviderSettingsWithId | undefined)?.id
	const openAiBaseUrl = apiConfiguration?.openAiBaseUrl

	const [probeStatus, setProbeStatus] = useState<ProbeStatus>({ kind: "idle" })
	const requestIdCounterRef = useRef(0)
	const activeProbeRequestIdRef = useRef<string | null>(null)
	const prevProbeScopeRef = useRef({ profileId, openAiBaseUrl })
	const openAiCustomModelInfoRef = useRef(apiConfiguration?.openAiCustomModelInfo)
	const openAiModelIdRef = useRef(apiConfiguration?.openAiModelId)

	useEffect(() => {
		openAiCustomModelInfoRef.current = apiConfiguration?.openAiCustomModelInfo
	}, [apiConfiguration?.openAiCustomModelInfo])

	useEffect(() => {
		openAiModelIdRef.current = apiConfiguration?.openAiModelId
	}, [apiConfiguration?.openAiModelId])

	useEffect(() => {
		const prev = prevProbeScopeRef.current
		if (prev.profileId === profileId && prev.openAiBaseUrl === openAiBaseUrl) {
			return
		}

		prevProbeScopeRef.current = { profileId, openAiBaseUrl }
		activeProbeRequestIdRef.current = null
		setProbeStatus({ kind: "idle" })
	}, [profileId, openAiBaseUrl])

	const handleDetectFromServer = () => {
		const baseUrl = apiConfiguration?.openAiBaseUrl?.trim()
		if (!baseUrl) {
			return
		}

		const requestId =
			typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
				? crypto.randomUUID()
				: `openai-probe-${Date.now()}-${++requestIdCounterRef.current}`

		activeProbeRequestIdRef.current = requestId
		setProbeStatus({ kind: "probing" })

		vscode.postMessage({
			type: "probeOpenAiCompatibleServer",
			openAiServerProbeRequest: {
				requestId,
				baseUrl,
				apiKey: apiConfiguration?.openAiApiKey,
				modelId: apiConfiguration?.openAiModelId,
				headers: getCurrentHeaders(),
			},
		})
	}

	useEffect(() => {
		const handleMessage = (event: MessageEvent<ExtensionMessage>) => {
			const message = event.data
			if (message?.type !== "openAiCompatibleServerProbeResult") {
				return
			}

			const result = message.openAiServerProbeResult
			if (!result || !activeProbeRequestIdRef.current || result.requestId !== activeProbeRequestIdRef.current) {
				return
			}

			activeProbeRequestIdRef.current = null

			if (!result.ok) {
				setProbeStatus({ kind: "failed", error: result.error })
				return
			}

			const hasMetadata = result.contextWindow !== undefined || result.supportsImages !== undefined
			const detectedModelId = result.detectedModelId?.trim()
			const shouldApplyModelId = Boolean(detectedModelId) && !openAiModelIdRef.current?.trim()

			if (!hasMetadata && !shouldApplyModelId) {
				setProbeStatus({ kind: "noMetadata" })
				return
			}

			if (shouldApplyModelId && detectedModelId) {
				setApiConfigurationField("openAiModelId", detectedModelId)
			}

			if (hasMetadata) {
				const current = openAiCustomModelInfoRef.current || openAiModelInfoSaneDefaults
				setApiConfigurationField("openAiCustomModelInfo", {
					...current,
					...(result.contextWindow !== undefined ? { contextWindow: result.contextWindow } : {}),
					...(result.supportsImages !== undefined ? { supportsImages: result.supportsImages } : {}),
				})
			}

			const parts: string[] = []
			if (result.serverKind) {
				parts.push(result.serverKind)
			}
			if (shouldApplyModelId && detectedModelId) {
				parts.push(detectedModelId)
			}
			if (result.contextWindow !== undefined) {
				parts.push(`${result.contextWindow.toLocaleString()} ctx`)
			}
			if (result.supportsImages !== undefined) {
				parts.push(`vision: ${result.supportsImages ? "yes" : "no"}`)
			}

			setProbeStatus({ kind: "detected", details: parts.join(" · ") })
		}

		window.addEventListener("message", handleMessage)
		return () => {
			activeProbeRequestIdRef.current = null
			window.removeEventListener("message", handleMessage)
		}
	}, [setApiConfigurationField])

	return {
		probeStatus,
		handleDetectFromServer,
	}
}
