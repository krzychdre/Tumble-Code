import { parse, printParseErrorCode, type ParseError } from "jsonc-parser"

/**
 * `JSON.parse(text)` of the file at `filePath`. A syntax error names the file,
 * the problem and its line and column without quoting the text: JSON.parse's
 * own message quotes it, and these files hold API keys.
 */
export function parseJsonFile(text: string, filePath: string): unknown {
	try {
		return JSON.parse(text)
	} catch {
		const errors: ParseError[] = []
		parse(text, errors, { disallowComments: true, allowTrailingComma: false })
		// JSON.parse failed, so the stricter-than-default jsonc parse reports at least one error.
		const { error, offset } = errors[0]!
		const line = text.slice(0, offset).split("\n").length
		const column = offset - text.lastIndexOf("\n", offset - 1)
		throw new Error(`${filePath} is not valid JSON: ${printParseErrorCode(error)} at line ${line} column ${column}`)
	}
}
