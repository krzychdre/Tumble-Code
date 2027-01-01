import { getSkillsSection, MAX_INLINE_SKILLS } from "../skills"

describe("getSkillsSection", () => {
	it("should emit <available_skills> XML with name, description, and location", async () => {
		const mockSkillsManager = {
			getSkillsForMode: vi.fn().mockReturnValue([
				{
					name: "pdf-processing",
					description: "Extracts text & tables from PDFs",
					path: "/abs/path/pdf-processing/SKILL.md",
					source: "global" as const,
				},
			]),
		}

		const result = await getSkillsSection(mockSkillsManager, "code")

		expect(result).toContain("<available_skills>")
		expect(result).toContain("</available_skills>")
		expect(result).toContain("<skill>")
		expect(result).toContain("<name>pdf-processing</name>")
		// Ensure XML escaping for '&'
		expect(result).toContain("<description>Extracts text &amp; tables from PDFs</description>")
		// For filesystem-based agents, location should be the absolute path to SKILL.md
		expect(result).toContain("<location>/abs/path/pdf-processing/SKILL.md</location>")
	})

	it("should return empty string when skillsManager or currentMode is missing", async () => {
		await expect(getSkillsSection(undefined, "code")).resolves.toBe("")
		await expect(getSkillsSection({ getSkillsForMode: vi.fn() }, undefined)).resolves.toBe("")
	})

	it("filters out disableModelInvocation skills and caps inline skills prioritizing project skills", async () => {
		const skills = [
			{
				name: "manual-only",
				description: "Only run manually",
				path: "/proj/.roo/skills/manual-only/SKILL.md",
				source: "project" as const,
				disableModelInvocation: true,
			},
			...Array.from({ length: MAX_INLINE_SKILLS + 5 }, (_, i) => ({
				name: `global-skill-${String(i).padStart(2, "0")}`,
				description: `Global ${i}`,
				path: `/home/.roo/skills/global-skill-${i}/SKILL.md`,
				source: "global" as const,
			})),
			{
				name: "project-priority",
				description: "Always kept first",
				path: "/proj/.roo/skills/project-priority/SKILL.md",
				source: "project" as const,
			},
		]

		const result = await getSkillsSection({ getSkillsForMode: vi.fn().mockReturnValue(skills) }, "code")

		expect(result).not.toContain("<name>manual-only</name>")
		expect(result).toContain("<name>project-priority</name>")
		expect(result.match(/<skill>/g)?.length).toBe(MAX_INLINE_SKILLS)
		expect(result).toContain("6 additional installed skill(s) are omitted")
		expect(result).toContain("search_marketplace")
	})
})
