import { parseJsonFile } from "../parseJsonFile.js"

describe("parseJsonFile", () => {
	it("returns the parsed value", () => {
		expect(parseJsonFile('{"a": 1}', "/x/settings.json")).toEqual({ a: 1 })
	})

	it("says where the file stops being JSON without quoting the keys in it", () => {
		const text = '{\n  "profiles": { "list": { "a": { "apiKey": sk-ant-secret } } }\n}'

		const error = (() => {
			try {
				parseJsonFile(text, "/x/settings.json")
			} catch (error) {
				return String(error)
			}
		})()

		expect(error).toBe("Error: /x/settings.json is not valid JSON: InvalidSymbol at line 2 column 44")
	})
})
