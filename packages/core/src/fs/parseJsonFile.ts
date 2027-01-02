/**
 * `JSON.parse(text)` of the file at `filePath`. A syntax error names the file
 * and the line and column of the first bad character without quoting the
 * text: JSON.parse's own message quotes it, and these files hold API keys.
 */
export function parseJsonFile(text: string, filePath: string): unknown {
	// A UTF-8 byte-order mark is not part of the JSON grammar.
	const json = text.replace(/^\uFEFF/, "")

	try {
		return JSON.parse(json)
	} catch {
		const offset = firstErrorOffset(json)
		const line = json.slice(0, offset).split("\n").length
		const column = offset - json.lastIndexOf("\n", offset - 1)
		const what = offset < json.length ? "unexpected character" : "unexpected end"
		throw new Error(`${filePath} is not valid JSON: ${what} at line ${line} column ${column}`)
	}
}

/** Thrown inside `firstErrorOffset` at the first character the grammar does not allow. */
class JsonSyntaxError {
	constructor(readonly offset: number) {}
}

const LITERAL = /true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y
const ESCAPE = /["\\/bfnrt]|u[0-9a-fA-F]{4}/y
const MAX_JSON_DEPTH = 512

/** Offset of the first character where `text` stops being JSON (RFC 8259), or its length when it ends too early. */
function firstErrorOffset(text: string): number {
	let i = 0
	let depth = 0
	const fail = (): never => {
		throw new JsonSyntaxError(i)
	}
	const skipSpace = () => {
		while (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r") i++
	}
	const expect = (char: string) => {
		if (text[i] !== char) fail()
		i++
	}
	const matchAt = (pattern: RegExp) => {
		pattern.lastIndex = i
		const match = pattern.exec(text) ?? fail()
		i += match[0].length
	}
	const string = () => {
		expect('"')
		while (text[i] !== '"') {
			if (i >= text.length || text.charCodeAt(i) < 0x20) fail()
			if (text[i] === "\\") {
				i++
				matchAt(ESCAPE)
			} else {
				i++
			}
		}
		i++
	}
	const value = (): void => {
		skipSpace()
		if (text[i] === "{") {
			if (++depth > MAX_JSON_DEPTH) fail()
			i++
			skipSpace()
			if (text[i] === "}") {
				i++
				depth--
				return
			}
			for (;;) {
				skipSpace()
				string()
				skipSpace()
				expect(":")
				value()
				skipSpace()
				if (text[i] !== ",") break
				i++
			}
			expect("}")
			depth--
		} else if (text[i] === "[") {
			if (++depth > MAX_JSON_DEPTH) fail()
			i++
			skipSpace()
			if (text[i] === "]") {
				i++
				depth--
				return
			}
			for (;;) {
				value()
				skipSpace()
				if (text[i] !== ",") break
				i++
			}
			expect("]")
			depth--
		} else if (text[i] === '"') {
			string()
		} else {
			matchAt(LITERAL)
		}
	}

	try {
		value()
		skipSpace()
		if (i < text.length) fail()
	} catch (error) {
		if (error instanceof JsonSyntaxError) return Math.min(error.offset, text.length)
		throw error
	}
	return text.length
}
