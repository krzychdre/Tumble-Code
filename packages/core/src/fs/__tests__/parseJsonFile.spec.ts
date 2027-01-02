import { parseJsonFile } from "../parseJsonFile.js"

const errorOf = (text: string) => {
	try {
		parseJsonFile(text, "/x/settings.json")
	} catch (error) {
		return String(error)
	}
}

describe("parseJsonFile", () => {
	it("parses a file that starts with a UTF-8 byte-order mark", () => {
		expect(parseJsonFile('\uFEFF{"a": 1}', "/x/settings.json")).toEqual({ a: 1 })
	})

	it("returns the parsed value", () => {
		expect(parseJsonFile('{"a": [1, -2.5e3, true, null, "x\\n\\u0041"]}', "/x/settings.json")).toEqual({
			a: [1, -2500, true, null, "x\nA"],
		})
	})

	it.each([
		[
			"an unquoted key value",
			'{\n  "profiles": { "list": { "a": { "apiKey": sk-ant-secret } } }\n}',
			"unexpected character at line 2 column 44",
		],
		["a trailing comma", '{\n\t"a": "sk-1",\n}', "unexpected character at line 3 column 1"],
		["a missing comma", '{"a": "sk-1"\n "b": 2}', "unexpected character at line 2 column 2"],
		["a bad escape", '{"a": "sk-\\q"}', "unexpected character at line 1 column 12"],
		["a raw line break in a string", '{"a": "sk-\n1"}', "unexpected character at line 1 column 11"],
		["text after the value", '{"a": 1} {"b": "sk-2"}', "unexpected character at line 1 column 10"],
		["a cut file", '{"a": "sk-1', "unexpected end at line 1 column 12"],
	])("names the line and column of %s without quoting the file", (_case, text, where) => {
		const error = errorOf(text)

		expect(error).toBe(`Error: /x/settings.json is not valid JSON: ${where}`)
		expect(error).not.toContain("sk-")
	})

	it("reports a clean syntax error instead of RangeError on deeply nested malformed JSON", () => {
		const error = errorOf("[".repeat(2000) + "x")

		expect(error).toContain("/x/settings.json is not valid JSON")
		expect(error).not.toContain("RangeError")
	})
})
