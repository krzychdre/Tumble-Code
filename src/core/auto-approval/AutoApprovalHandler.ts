import { GlobalState, ClineMessage, ClineAsk, ClineAskResponse } from "@tumble-code/types"

import { consolidateTokenUsage } from "@tumble-code/core/browser"

export interface AutoApprovalResult {
	shouldProceed: boolean
	requiresApproval: boolean
	approvalType?: "requests" | "cost"
	approvalCount?: number | string
}

/** A budget the user set, and how the run's usage against it is measured and shown. */
interface ApprovalLimit {
	type: "requests" | "cost"
	limit: number
	/** Usage after the last approval, +1 for the request being checked where relevant. */
	used: (sinceLastApproval: ClineMessage[]) => number
	/** The limit as the approval dialog shows it. */
	shown: (limit: number) => number | string
}

export class AutoApprovalHandler {
	private lastResetMessageIndex: number = 0

	/**
	 * Check if auto-approval limits have been reached and handle user approval if needed
	 */
	async checkAutoApprovalLimits(
		state: GlobalState | undefined,
		messages: ClineMessage[],
		askForApproval: (
			type: ClineAsk,
			data: string,
		) => Promise<{ response: ClineAskResponse; text?: string; images?: string[] }>,
	): Promise<AutoApprovalResult> {
		// A limit of 0 (or none) means unlimited.
		const limits: ApprovalLimit[] = [
			{
				type: "requests",
				limit: state?.allowedMaxRequests || Infinity,
				used: (messages) =>
					messages.filter((msg) => msg.type === "say" && msg.say === "api_req_started").length + 1,
				shown: (limit) => limit,
			},
			{
				type: "cost",
				limit: state?.allowedMaxCost || Infinity,
				used: (messages) => consolidateTokenUsage(messages).totalCost,
				shown: (limit) => limit.toFixed(2),
			},
		]

		// The request count is checked first, so the user is asked about it before the spend.
		for (const { type, limit, used, shown } of limits) {
			// Epsilon: a sum of small float costs lands a hair over the limit.
			if (used(messages.slice(this.lastResetMessageIndex)) <= limit + 0.0001) {
				continue
			}

			const count = shown(limit)
			const { response } = await askForApproval("auto_approval_max_req_reached", JSON.stringify({ count, type }))
			const approved = response === "yesButtonClicked"

			// Counting starts again from the moment the user approved.
			if (approved) {
				this.lastResetMessageIndex = messages.length
			}

			return { shouldProceed: approved, requiresApproval: true, approvalType: type, approvalCount: count }
		}

		return { shouldProceed: true, requiresApproval: false }
	}
}
