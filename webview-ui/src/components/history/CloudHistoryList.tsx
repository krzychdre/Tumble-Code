import React, { useCallback, useEffect, useRef, useState } from "react"
import type { CloudTaskListResponse, CloudTaskSummary, ExtensionMessage } from "@tumble-code/types"

import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
	Button,
	Input,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	StandardTooltip,
} from "@/components/ui"
import { useExtensionSelector } from "@/context/ExtensionStateContext"
import { useAppTranslation } from "@/i18n/TranslationContext"
import { vscode } from "@/utils/vscode"

const PAGE_SIZE = 25

type ClientFilter = "all" | "vscode" | "cli"
type StatusFilter = "all" | "done" | "unfinished"

function formatCost(cost: number): string {
	return cost > 0 ? `$${cost.toFixed(cost < 0.01 ? 4 : 2)}` : "$0.00"
}

function formatDate(iso: string): string {
	const parsed = new Date(iso)
	if (Number.isNaN(parsed.getTime())) {
		return iso
	}
	return parsed.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
}

const CloudHistoryListContent: React.FC = () => {
	const { t } = useAppTranslation()

	const [query, setQuery] = useState("")
	const [clientFilter, setClientFilter] = useState<ClientFilter>("all")
	const [statusFilter, setStatusFilter] = useState<StatusFilter>("all")
	const [offset, setOffset] = useState(0)

	const [data, setData] = useState<CloudTaskListResponse | null>(null)
	const [loading, setLoading] = useState(false)
	const [error, setError] = useState<string | null>(null)
	const [notice, setNotice] = useState<string | null>(null)
	const [deleteTarget, setDeleteTarget] = useState<CloudTaskSummary | null>(null)
	const [handoffTaskId, setHandoffTaskId] = useState<string | null>(null)
	const latestRequestIdRef = useRef<string | null>(null)
	const requestSeqRef = useRef(0)

	const fetchTasks = useCallback(
		(nextOffset: number) => {
			const requestId = String(++requestSeqRef.current)
			latestRequestIdRef.current = requestId
			setLoading(true)
			setError(null)
			vscode.postMessage({
				type: "requestCloudTasks",
				requestId,
				cloudTaskQuery: {
					...(query.trim() ? { q: query.trim() } : {}),
					...(clientFilter !== "all" ? { clientKind: clientFilter } : {}),
					...(statusFilter === "done"
						? { completed: true }
						: statusFilter === "unfinished"
							? { completed: false }
							: {}),
					sort: "updated",
					dir: "desc",
					limit: PAGE_SIZE,
					offset: nextOffset,
				},
			})
		},
		[query, clientFilter, statusFilter],
	)

	useEffect(() => {
		const timer = setTimeout(() => {
			fetchTasks(offset)
		}, 150)
		return () => clearTimeout(timer)
	}, [offset, fetchTasks])

	useEffect(() => {
		const handleMessage = (event: MessageEvent<ExtensionMessage>) => {
			const message = event.data
			if (!message || typeof message !== "object") {
				return
			}
			if (message.type === "cloudTasks") {
				if (
					message.requestId !== undefined &&
					latestRequestIdRef.current !== null &&
					message.requestId !== latestRequestIdRef.current
				) {
					return
				}
				setLoading(false)
				if (message.error) {
					setError(message.error)
				} else if (message.cloudTasks) {
					setData(message.cloudTasks)
					setError(null)
				}
			} else if (message.type === "cloudTaskActionResult" && message.cloudTaskActionResult) {
				const result = message.cloudTaskActionResult
				if (result.action === "handoff") {
					setHandoffTaskId(null)
				}
				if (!result.success) {
					setError(result.error || t("history:cloud.actionFailed"))
					return
				}
				if (result.action === "copyShareUrl") {
					setNotice(t("history:cloud.shareUrlCopied"))
				} else if (result.action === "handoff") {
					setNotice(t("history:cloud.handoffStarted"))
				} else if (result.action === "unshare") {
					setNotice(t("history:cloud.unshared"))
					fetchTasks(offset)
				} else if (result.action === "delete") {
					const remainingOnPage = (data?.tasks.length ?? 0) - 1
					if (remainingOnPage <= 0 && offset > 0) {
						setOffset(Math.max(0, offset - PAGE_SIZE))
					} else {
						fetchTasks(offset)
					}
				}
			}
		}
		window.addEventListener("message", handleMessage)
		return () => window.removeEventListener("message", handleMessage)
	}, [data?.tasks.length, fetchTasks, offset, t])

	const tasks = data?.tasks ?? []
	const total = data?.total ?? 0
	const start = total === 0 ? 0 : offset + 1
	const end = offset + tasks.length

	return (
		<div className="flex flex-col flex-1 min-h-0 gap-2" data-testid="cloud-history-panel">
			<div className="flex flex-col gap-2 px-1">
				<div className="flex gap-2">
					<Input
						className="flex-1"
						placeholder={t("history:cloud.searchPlaceholder")}
						value={query}
						data-testid="cloud-history-search-input"
						onChange={(e) => {
							setOffset(0)
							setQuery(e.target.value)
						}}
						start={
							<span
								className="codicon codicon-search mt-0.5 text-vscode-descriptionForeground text-sm!"
								aria-hidden="true"
							/>
						}
						end={
							query ? (
								<button
									type="button"
									className="input-icon-button codicon codicon-close flex justify-center items-center h-full"
									aria-label={t("history:clearSearch")}
									onClick={() => {
										setOffset(0)
										setQuery("")
									}}
								/>
							) : null
						}
					/>
					<StandardTooltip content={t("history:cloud.refresh")}>
						<Button
							variant="secondary"
							onClick={() => fetchTasks(offset)}
							aria-label={t("history:cloud.refresh")}
							data-testid="cloud-history-refresh-button">
							<span className="codicon codicon-refresh" aria-hidden="true" />
						</Button>
					</StandardTooltip>
				</div>
				<div className="flex gap-2">
					<Select
						value={clientFilter}
						onValueChange={(value) => {
							setOffset(0)
							setClientFilter(value as ClientFilter)
						}}>
						<SelectTrigger className="flex-1">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="all">{t("history:cloud.filterClientAll")}</SelectItem>
							<SelectItem value="vscode">{t("history:cloud.filterClientVscode")}</SelectItem>
							<SelectItem value="cli">{t("history:cloud.filterClientCli")}</SelectItem>
						</SelectContent>
					</Select>
					<Select
						value={statusFilter}
						onValueChange={(value) => {
							setOffset(0)
							setStatusFilter(value as StatusFilter)
						}}>
						<SelectTrigger className="flex-1">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="all">{t("history:cloud.filterStatusAll")}</SelectItem>
							<SelectItem value="done">{t("history:cloud.filterStatusDone")}</SelectItem>
							<SelectItem value="unfinished">{t("history:cloud.filterStatusUnfinished")}</SelectItem>
						</SelectContent>
					</Select>
				</div>
			</div>

			{error && (
				<div
					role="alert"
					data-testid="cloud-history-error"
					className="mx-1 rounded-control border border-vscode-errorForeground/40 bg-vscode-inputValidation-errorBackground px-3 py-2 text-xs text-vscode-errorForeground">
					{error}
				</div>
			)}

			{notice && (
				<div
					data-testid="cloud-history-notice"
					className="mx-1 flex items-center justify-between rounded-control border border-frame bg-surface px-3 py-1.5 text-xs text-vscode-foreground">
					<span>{notice}</span>
					<button
						type="button"
						className="codicon codicon-close text-vscode-descriptionForeground"
						aria-label={t("history:cloud.dismissNotice")}
						onClick={() => setNotice(null)}
					/>
				</div>
			)}

			<div className="flex-1 overflow-y-auto px-1">
				{loading && tasks.length === 0 ? (
					<div className="flex items-center justify-center py-12 text-sm text-vscode-descriptionForeground">
						{t("history:cloud.loading")}
					</div>
				) : tasks.length === 0 ? (
					<div
						data-testid="cloud-history-empty"
						className="flex flex-col items-center justify-center gap-2 py-12 text-vscode-descriptionForeground">
						<span className="codicon codicon-cloud size-6 text-base" aria-hidden="true" />
						<p>{t("history:cloud.empty")}</p>
					</div>
				) : (
					<div className="flex flex-col gap-2 pb-2">
						{tasks.map((task) => (
							<div
								key={task.id}
								data-testid={`cloud-task-${task.id}`}
								className="rounded-control border border-solid border-frame bg-surface p-2.5 flex flex-col gap-1.5">
								<div className="flex items-start justify-between gap-2">
									<div className="min-w-0 flex-1">
										<div className="text-sm text-vscode-foreground truncate">{task.title}</div>
										<div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-vscode-descriptionForeground">
											<span>{formatDate(task.updatedAt)}</span>
											{task.projectName && <span>{task.projectName}</span>}
											{task.primaryModel && <span>{task.primaryModel}</span>}
											<span className="uppercase">{task.clientKind}</span>
											<span>{formatCost(task.runCost)}</span>
											<span>{task.gradeLabel}</span>
											{task.isShared && (
												<span className="rounded-control px-1 bg-vscode-badge-background text-vscode-badge-foreground">
													{t("history:cloud.sharedBadge")}
												</span>
											)}
										</div>
									</div>
								</div>
								<div className="flex flex-wrap items-center justify-end gap-1">
									<StandardTooltip content={t("history:cloud.handoff")}>
										<Button
											variant="secondary"
											size="sm"
											disabled={handoffTaskId !== null}
											aria-label={t("history:cloud.handoff")}
											data-testid={`cloud-handoff-${task.id}`}
											onClick={() => {
												setError(null)
												setHandoffTaskId(task.id)
												vscode.postMessage({ type: "handoffCloudTask", taskId: task.id })
											}}>
											<span className="codicon codicon-arrow-right" aria-hidden="true" />
										</Button>
									</StandardTooltip>
									<StandardTooltip content={t("history:cloud.openInBrowser")}>
										<Button
											variant="secondary"
											size="sm"
											aria-label={t("history:cloud.openInBrowser")}
											data-testid={`cloud-open-${task.id}`}
											onClick={() =>
												vscode.postMessage({ type: "openCloudTask", taskId: task.id })
											}>
											<span className="codicon codicon-link-external" aria-hidden="true" />
										</Button>
									</StandardTooltip>
									{task.isShared && task.shareUrl && (
										<StandardTooltip content={t("history:cloud.copyShareUrl")}>
											<Button
												variant="secondary"
												size="sm"
												aria-label={t("history:cloud.copyShareUrl")}
												data-testid={`cloud-copy-share-${task.id}`}
												onClick={() =>
													vscode.postMessage({
														type: "copyCloudShareUrl",
														taskId: task.id,
														shareUrl: task.shareUrl,
													})
												}>
												<span className="codicon codicon-link" aria-hidden="true" />
											</Button>
										</StandardTooltip>
									)}
									{task.isShared && (
										<StandardTooltip content={t("history:cloud.unshare")}>
											<Button
												variant="secondary"
												size="sm"
												aria-label={t("history:cloud.unshare")}
												data-testid={`cloud-unshare-${task.id}`}
												onClick={() =>
													vscode.postMessage({ type: "unshareCloudTask", taskId: task.id })
												}>
												<span className="codicon codicon-close" aria-hidden="true" />
											</Button>
										</StandardTooltip>
									)}
									<StandardTooltip content={t("history:cloud.delete")}>
										<Button
											variant="secondary"
											size="sm"
											aria-label={t("history:cloud.delete")}
											data-testid={`cloud-delete-${task.id}`}
											onClick={() => setDeleteTarget(task)}>
											<span className="codicon codicon-trash" aria-hidden="true" />
										</Button>
									</StandardTooltip>
								</div>
							</div>
						))}
					</div>
				)}
			</div>

			{total > PAGE_SIZE && (
				<div className="flex items-center justify-between border-t border-frame px-1 py-2 text-xs text-vscode-descriptionForeground">
					<span>{t("history:cloud.pageSummary", { start, end, total })}</span>
					<div className="flex gap-2">
						<Button
							variant="secondary"
							size="sm"
							disabled={offset <= 0}
							onClick={() => setOffset((prev) => Math.max(0, prev - PAGE_SIZE))}>
							{t("history:cloud.previous")}
						</Button>
						<Button
							variant="secondary"
							size="sm"
							disabled={!data?.hasMore}
							onClick={() => setOffset((prev) => prev + PAGE_SIZE)}>
							{t("history:cloud.next")}
						</Button>
					</div>
				</div>
			)}

			{deleteTarget && (
				<AlertDialog
					open
					onOpenChange={(open) => {
						if (!open) {
							setDeleteTarget(null)
						}
					}}>
					<AlertDialogContent onEscapeKeyDown={() => setDeleteTarget(null)}>
						<AlertDialogHeader>
							<AlertDialogTitle>{t("history:cloud.deleteTitle")}</AlertDialogTitle>
							<AlertDialogDescription>{t("history:cloud.deleteMessage")}</AlertDialogDescription>
						</AlertDialogHeader>
						<AlertDialogFooter>
							<AlertDialogCancel asChild>
								<Button variant="secondary">{t("history:cancel")}</Button>
							</AlertDialogCancel>
							<AlertDialogAction asChild>
								<Button
									variant="destructive"
									data-testid="cloud-delete-confirm"
									onClick={() => {
										vscode.postMessage({
											type: "deleteCloudTask",
											taskId: deleteTarget.id,
											includeSubtasks: true,
										})
										setDeleteTarget(null)
									}}>
									{t("history:delete")}
								</Button>
							</AlertDialogAction>
						</AlertDialogFooter>
					</AlertDialogContent>
				</AlertDialog>
			)}
		</div>
	)
}

export const CloudHistoryList: React.FC = () => {
	const { t } = useAppTranslation()
	const isAuthenticated = useExtensionSelector((state) => Boolean(state.cloudIsAuthenticated))
	const cloudOrganizationId = useExtensionSelector((state) => state.cloudUserInfo?.organizationId ?? null)

	if (!isAuthenticated) {
		return (
			<div
				data-testid="cloud-history-unauthenticated"
				className="flex flex-col items-center justify-center gap-2 py-16 px-4 text-center text-vscode-descriptionForeground">
				<span className="codicon codicon-cloud size-6 text-base" aria-hidden="true" />
				<p>{t("history:cloud.notSignedIn")}</p>
			</div>
		)
	}

	// Remounting on org switch resets list data, errors, notices, dialog target, offset, and request ids cleanly.
	return <CloudHistoryListContent key={cloudOrganizationId ?? "personal"} />
}
