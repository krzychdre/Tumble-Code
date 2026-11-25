import {
	type GlobalCommand,
	type GlobalCommandAction,
	GLOBAL_COMMANDS,
	getGlobalCommand,
	getGlobalCommandsForAutocomplete,
} from "../commands.js"

describe("globalCommands", () => {
	describe("GLOBAL_COMMANDS", () => {
		it("should contain the /new command", () => {
			const newCommand = GLOBAL_COMMANDS.find((cmd) => cmd.name === "new")
			expect(newCommand).toBeDefined()
			expect(newCommand?.action).toBe("clearTask")
			expect(newCommand?.description).toBe("Start a new task, leaving this conversation on screen")
		})

		it("should contain the /clear command", () => {
			const clearCommand = GLOBAL_COMMANDS.find((cmd) => cmd.name === "clear")
			expect(clearCommand).toBeDefined()
			expect(clearCommand?.action).toBe("clearConversation")
			expect(clearCommand?.description).toBe("Start a new task and clear the screen")
		})

		it("should contain the /permissions command", () => {
			const permissionsCommand = GLOBAL_COMMANDS.find((cmd) => cmd.name === "permissions")
			expect(permissionsCommand).toBeDefined()
			expect(permissionsCommand?.action).toBe("setPermissions")
			expect(permissionsCommand?.description).toBe("Change action approval mode")
			expect(permissionsCommand?.argumentHint).toBe("<ask|allow>")
		})

		it("should contain the /mcp command", () => {
			const mcpCommand = GLOBAL_COMMANDS.find((cmd) => cmd.name === "mcp")
			expect(mcpCommand).toBeDefined()
			expect(mcpCommand?.action).toBe("openMcpPanel")
		})

		// UI plan §4: an interactive resume picker reachable by name.
		it("should contain the /resume command", () => {
			const resumeCommand = GLOBAL_COMMANDS.find((cmd) => cmd.name === "resume")
			expect(resumeCommand).toBeDefined()
			expect(resumeCommand?.action).toBe("openResumePicker")
		})

		it("should contain /copy and /export", () => {
			expect(getGlobalCommand("copy")?.action).toBe("copyLastAnswer")
			expect(getGlobalCommand("copy")?.argumentHint).toBe("[code]")
			expect(getGlobalCommand("export")?.action).toBe("exportTranscript")
			expect(getGlobalCommand("export")?.argumentHint).toBe("[file]")
		})

		it("should have valid structure for all commands", () => {
			for (const cmd of GLOBAL_COMMANDS) {
				expect(cmd.name).toBeTruthy()
				expect(typeof cmd.name).toBe("string")
				expect(cmd.description).toBeTruthy()
				expect(typeof cmd.description).toBe("string")
				expect(cmd.action).toBeTruthy()
				expect(typeof cmd.action).toBe("string")
			}
		})
	})

	describe("cloud sign-in commands", () => {
		it("registers /login (optionally with the pasted callback address) and /logout", () => {
			expect(getGlobalCommand("login")).toMatchObject({ action: "cloudLogin", argumentHint: "[callback-url]" })
			expect(getGlobalCommand("logout")).toMatchObject({ action: "cloudLogout" })
		})

		it("offers both in the autocomplete picker", () => {
			const names = getGlobalCommandsForAutocomplete().map((command) => command.name)

			expect(names).toEqual(expect.arrayContaining(["login", "logout"]))
		})
	})

	describe("getGlobalCommand", () => {
		it("should return the command when found", () => {
			const cmd = getGlobalCommand("new")
			expect(cmd).toBeDefined()
			expect(cmd?.name).toBe("new")
			expect(cmd?.action).toBe("clearTask")
		})

		it("should return undefined for unknown commands", () => {
			const cmd = getGlobalCommand("unknown-command")
			expect(cmd).toBeUndefined()
		})

		it("should be case-sensitive", () => {
			const cmd = getGlobalCommand("NEW")
			expect(cmd).toBeUndefined()
		})
	})

	describe("getGlobalCommandsForAutocomplete", () => {
		it("should return commands in autocomplete format", () => {
			const commands = getGlobalCommandsForAutocomplete()
			expect(commands.length).toBe(GLOBAL_COMMANDS.length)

			for (const cmd of commands) {
				expect(cmd.name).toBeTruthy()
				expect(cmd.source).toBe("global")
				expect(cmd.action).toBeTruthy()
			}
		})

		it("should include the /new command with correct format", () => {
			const commands = getGlobalCommandsForAutocomplete()
			const newCommand = commands.find((cmd) => cmd.name === "new")

			expect(newCommand).toBeDefined()
			expect(newCommand?.description).toBe("Start a new task, leaving this conversation on screen")
			expect(newCommand?.source).toBe("global")
			expect(newCommand?.action).toBe("clearTask")
		})

		it("should include the /clear command with correct format", () => {
			const commands = getGlobalCommandsForAutocomplete()
			const clearCommand = commands.find((cmd) => cmd.name === "clear")

			expect(clearCommand).toBeDefined()
			expect(clearCommand?.description).toBe("Start a new task and clear the screen")
			expect(clearCommand?.source).toBe("global")
			expect(clearCommand?.action).toBe("clearConversation")
		})

		it("should expose permission options as an argument hint", () => {
			const commands = getGlobalCommandsForAutocomplete()
			const permissionsCommand = commands.find((cmd) => cmd.name === "permissions")

			expect(permissionsCommand?.argumentHint).toBe("<ask|allow>")
			expect(commands.find((cmd) => cmd.name === "new")?.argumentHint).toBeUndefined()
		})
	})

	describe("type safety", () => {
		it("should have valid GlobalCommandAction types", () => {
			// This test ensures the type is properly constrained
			const validActions: GlobalCommandAction[] = [
				"clearTask",
				"clearConversation",
				"setPermissions",
				"openMcpPanel",
				"openResumePicker",
				"copyLastAnswer",
				"exportTranscript",
				"cloudLogin",
				"cloudLogout",
				"switchProfile",
			]

			for (const cmd of GLOBAL_COMMANDS) {
				expect(validActions).toContain(cmd.action)
			}
		})

		it("should match GlobalCommand interface", () => {
			const testCommand: GlobalCommand = {
				name: "test",
				description: "Test command",
				action: "clearTask",
			}

			expect(testCommand.name).toBe("test")
			expect(testCommand.description).toBe("Test command")
			expect(testCommand.action).toBe("clearTask")
		})
	})
})
