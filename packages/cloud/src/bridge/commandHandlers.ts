import {
	TaskBridgeCommandName,
	bridgeStartTaskPayloadSchema,
	type TaskBridgeCommand,
	type AutoApprovalSettings,
} from "@tumble-code/types"

import type { BridgeProvider, StartTaskOptions } from "./types.js"

/**
 * The auto-approval keys the web cockpit can steer. Each maps 1:1 to a
 * GlobalSettings key the extension stores via `contextProxy.setValue`.
 */
const AUTO_APPROVAL_KEYS: (keyof AutoApprovalSettings)[] = [
	"autoApprovalEnabled",
	"autoApprovalMode",
	"alwaysAllowReadOnly",
	"alwaysAllowWrite",
	"alwaysAllowExecute",
	"alwaysAllowMcp",
	"alwaysAllowModeSwitch",
	"alwaysAllowSubtasks",
	"alwaysApprovePlan",
]

async function applyAutoApproval(payload: AutoApprovalSettings, provider: BridgeProvider): Promise<void> {
	let changed = false
	for (const key of AUTO_APPROVAL_KEYS) {
		const value = payload[key]
		if (value !== undefined) {
			await provider.contextProxy.setValue(key, value)
			changed = true
		}
	}
	// Push state once so the VS Code panel reflects the change the web made.
	if (changed) {
		await provider.postStateToWebview()
	}
}

/**
 * Map a single browser-issued `TaskBridgeCommand` to the verified extension
 * control entry points. Pure dispatch — the orchestrator validates the command
 * shape before calling this, so each branch can trust its payload.
 *
 * Commands that act on a live task address it by `command.taskId` and no-op
 * when nothing runs that task (e.g. the user closed it); `resume_task` and a
 * `message` for such a task reopen it by id and resume it.
 */
export async function dispatchBridgeCommand(command: TaskBridgeCommand, provider: BridgeProvider): Promise<void> {
	switch (command.type) {
		case TaskBridgeCommandName.Message: {
			const task = provider.findTask(command.taskId)
			if (!task) {
				// Typed on the page of a task this window does not run: reopen it
				// and resume it with the message, as typing into an opened task does.
				await provider.resumeTask(command.taskId, {
					text: command.payload.text,
					images: command.payload.images,
				})
				return
			}
			await task.submitUserMessage(
				command.payload.text,
				command.payload.images,
				command.payload.mode,
				command.payload.providerProfile,
			)
			return
		}
		case TaskBridgeCommandName.ApproveAsk: {
			const task = provider.findTask(command.taskId)
			if (!task) return
			task.handleWebviewAskResponse("yesButtonClicked", command.payload.text, command.payload.images)
			return
		}
		case TaskBridgeCommandName.DenyAsk: {
			const task = provider.findTask(command.taskId)
			if (!task) return
			task.handleWebviewAskResponse("noButtonClicked", command.payload.text, command.payload.images)
			return
		}
		case TaskBridgeCommandName.StopTask: {
			await provider.stopTask(command.taskId)
			return
		}
		case TaskBridgeCommandName.SetAutoApproval: {
			await applyAutoApproval(command.payload, provider)
			return
		}
		case TaskBridgeCommandName.ResumeTask: {
			await provider.resumeTask(command.taskId)
			return
		}
		case TaskBridgeCommandName.StartTask: {
			const parsed = bridgeStartTaskPayloadSchema.safeParse(command.payload)
			if (!parsed.success) {
				throw new Error(`Invalid start_task payload: ${parsed.error.message}`)
			}
			const { text, mode, profileName, images, targetClient } = parsed.data
			const options: StartTaskOptions = {}
			if (mode !== undefined) options.mode = mode
			if (profileName !== undefined) options.profileName = profileName
			if (images !== undefined) options.images = images
			if (targetClient !== undefined) options.targetClient = targetClient
			if (Object.keys(options).length > 0) {
				await provider.startTask(command.taskId, text, options)
			} else {
				await provider.startTask(command.taskId, text)
			}
			return
		}
	}
}
