import {
	getZaiApiLineConfig,
	internationalZAiModels,
	isZaiChinaLine,
	mainlandZAiModels,
	zaiApiLineConfigs,
	zaiApiLineSchema,
	zaiModelCatalog,
} from "../index.js"

// The request (`zaiModelCatalog`) and the settings UI read a line's models from `zaiApiLineConfigs`.
// Regressions: `china_api` once used the international list; the Coding Plan lines once listed every
// model although the plan serves three.
const codingPlan = ["glm-5.4", "glm-5.3", "glm-5.3-flash"]

describe("Z.ai API lines", () => {
	it.each([
		[undefined, false],
		["international_coding", false],
		["international_api", false],
		["china_coding", true],
		["china_api", true],
	] as const)("%s: isZaiChinaLine is %s", (line, expected) => {
		expect(isZaiChinaLine(line)).toBe(expected)
	})

	it("an unset line is International Coding", () => {
		expect(getZaiApiLineConfig(undefined)).toBe(zaiApiLineConfigs.international_coding)
	})

	it("every China line is on the mainland host, every other line is not", () => {
		for (const line of zaiApiLineSchema.options) {
			expect(isZaiChinaLine(line)).toBe(getZaiApiLineConfig(line).baseUrl.startsWith("https://open.bigmodel.cn/"))
		}
	})

	it.each([
		[undefined, internationalZAiModels, codingPlan],
		["international_coding", internationalZAiModels, codingPlan],
		["china_coding", mainlandZAiModels, codingPlan],
		["international_api", internationalZAiModels, Object.keys(internationalZAiModels)],
		["china_api", mainlandZAiModels, Object.keys(mainlandZAiModels)],
	] as const)("%s: lists its models with the details of its region", (zaiApiLine, regional, ids) => {
		const { models } = zaiModelCatalog({ zaiApiLine })

		expect(Object.keys(models)).toEqual(ids)
		for (const id of ids) {
			expect(models[id]).toBe(regional[id as keyof typeof regional])
		}
	})
})
