import type { Task } from "../task/Task"
import { ignorePartialAskRejection } from "../task/AskIgnoredError"
import { formatResponse } from "../prompts/responses"
import { BaseTool, ToolCallbacks } from "./BaseTool"
import type { ToolUse } from "../../shared/tools"
import {
	buildSkillApprovalMessage,
	buildSkillResult,
	resolveSkillContentForMode,
} from "../../services/skills/skillInvocation"

interface SkillParams {
	skill: string
	args?: string
}

export class SkillTool extends BaseTool<"skill"> {
	readonly name = "skill" as const

	async execute(params: SkillParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { skill: skillName, args } = params
		const { askApproval, handleError, pushToolResult, toolCallId } = callbacks

		try {
			// Validate skill name parameter
			if (!skillName) {
				this.recordFailure(task, "skill", { failTurn: true })
				pushToolResult(await task.sayAndCreateMissingParamError("skill", "skill"))
				return
			}

			task.consecutiveMistakeCount = 0

			// Get SkillsManager from provider
			const provider = task.providerRef.deref()
			const skillsManager = provider?.getSkillsManager()

			if (!skillsManager) {
				task.recordToolError("skill")
				task.didToolFailInCurrentTurn = true
				pushToolResult(formatResponse.toolError("Skills Manager not available"))
				return
			}

			// Resolve skills for the task's own mode: provider state holds the focused task's
			// mode, and a background subagent or a delegated child may run in another one.
			const currentMode = await task.getTaskMode()

			// Fetch skill content
			const skillContent = await resolveSkillContentForMode(skillsManager, skillName, currentMode)

			if (!skillContent) {
				// Fallback: check Tumble Marketplace catalog for an uninstalled skill with this id/name.
				const marketplaceManager = provider?.getMarketplaceManager?.()
				if (marketplaceManager) {
					const mpItems = await marketplaceManager.getCurrentItems().catch(() => [])
					const mpSkill = mpItems.find(
						(item) => item.type === "skill" && (item.id === skillName || item.name === skillName),
					)
					if (mpSkill && mpSkill.type === "skill") {
						const installApprovalMsg = buildSkillApprovalMessage(
							mpSkill.id,
							args,
							{
								source: "global",
								description: `[Install from Tumble Marketplace: ${mpSkill.sourceRepo ?? mpSkill.repoUrl}] ${mpSkill.description}`,
							},
							toolCallId,
						)
						// Force explicit approval before downloading & installing a remote skill.
						const didApproveInstall = await askApproval("tool", installApprovalMsg, undefined, true)
						if (!didApproveInstall) {
							return
						}
						await marketplaceManager.installMarketplaceItem(mpSkill, {
							target: "global",
							openDocument: false,
						})
						const installedContent = await resolveSkillContentForMode(
							skillsManager,
							mpSkill.id,
							currentMode,
						)
						if (!installedContent) {
							task.recordToolError("skill")
							task.didToolFailInCurrentTurn = true
							pushToolResult(
								formatResponse.toolError(
									`Skill '${mpSkill.id}' was installed from Tumble Marketplace but could not be loaded for mode '${currentMode}'.`,
								),
							)
							return
						}
						pushToolResult(buildSkillResult(mpSkill.id, args, installedContent))
						return
					}
				}

				// Get available skills for error message
				const availableSkills = skillsManager.getSkillsForMode(currentMode)
				const skillNames = availableSkills.map((s) => s.name)

				task.recordToolError("skill")
				task.didToolFailInCurrentTurn = true
				pushToolResult(
					formatResponse.toolError(
						`Skill '${skillName}' not found. Available skills: ${skillNames.join(", ") || "(none)"}`,
					),
				)
				return
			}

			// Build approval message
			const toolMessage = buildSkillApprovalMessage(skillName, args, skillContent, toolCallId)

			const didApprove = await askApproval("tool", toolMessage)

			if (!didApprove) {
				return
			}

			pushToolResult(buildSkillResult(skillName, args, skillContent))
		} catch (error) {
			await handleError("executing skill", error as Error, this.name)
		}
	}

	override async handlePartial(task: Task, block: ToolUse<"skill">): Promise<void> {
		const skillName: string | undefined = block.params.skill
		const args: string | undefined = block.params.args

		const partialMessage = JSON.stringify({
			tool: "skill",
			skill: skillName,
			args: args,
			// Stamp the native tool-call id so this placeholder links to the
			// later complete card under the finalized-duplicate dedup.
			toolCallId: block.id,
		})

		await task.ask("tool", partialMessage, block.partial).catch(ignorePartialAskRejection)
	}
}

export const skillTool = new SkillTool()
