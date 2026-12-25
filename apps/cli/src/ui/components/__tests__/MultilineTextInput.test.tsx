import { render } from "ink-testing-library"

import { MultilineTextInput } from "../MultilineTextInput.js"

/** Yield to React so a written keypress is processed and the frame flushes. */
function flush(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 10))
}

function renderInput(lineNavigationActive: boolean | undefined) {
	const calls: string[] = []
	const view = render(
		<MultilineTextInput
			value="hello"
			onChange={() => {}}
			onUpAtFirstLine={() => calls.push("up")}
			onDownAtLastLine={() => calls.push("down")}
			lineNavigationActive={lineNavigationActive}
			columns={80}
		/>,
	)
	return { ...view, calls }
}

describe("MultilineTextInput", () => {
	it("hands Up/Down to the line callbacks by default", async () => {
		const { stdin, calls } = renderInput(undefined)

		stdin.write("\x1b[A")
		await flush()
		stdin.write("\x1b[B")
		await flush()

		expect(calls).toEqual(["up", "down"])
	})

	// While an autocomplete picker is open the arrows move its highlight; the
	// input must not also browse history or move the cursor between lines.
	it("ignores Up/Down when lineNavigationActive is false", async () => {
		const { stdin, calls, lastFrame } = renderInput(false)

		stdin.write("\x1b[A")
		await flush()
		stdin.write("\x1b[B")
		await flush()

		expect(calls).toEqual([])
		expect(lastFrame()).toContain("hello")
	})
})

// Ink 7 reports the Backspace byte (0x7F) as key.backspace; ink 6 reported it
// as key.delete. The input treats both the same way, so every one of these
// keys removes the character before the cursor on both versions.
describe("MultilineTextInput deleting keys", () => {
	function renderEditable(initial: string) {
		let value = initial
		const view = render(
			<MultilineTextInput
				value={initial}
				onChange={(next) => {
					value = next
				}}
				columns={80}
			/>,
		)
		return { ...view, value: () => value }
	}

	it.each([
		["Backspace (0x7F)", "\x7f"],
		["ctrl+h (0x08)", "\x08"],
		["Delete (CSI 3 ~)", "\x1b[3~"],
	])("%s removes the character before the cursor", async (_name, sequence) => {
		const { stdin, value } = renderEditable("")

		stdin.write("abc")
		await vi.waitFor(() => expect(value()).toBe("abc"), { timeout: 10_000, interval: 5 })
		stdin.write(sequence)

		await vi.waitFor(() => expect(value()).toBe("ab"), { timeout: 10_000, interval: 5 })
	})

	it("moves between lines keeping the column, clamped to a shorter line, and edits at the cursor", async () => {
		const { stdin, value } = renderEditable("abcd\nxy")

		// The cursor starts at the end (line 2, column 2).
		for (const key of ["\x1b[A", "Z", "\x1b[B", "\x1b[D", "!"]) {
			stdin.write(key)
			await flush()
		}

		expect(value()).toBe("abZcd\nx!y")
	})

	it("removes one character per Backspace press when a held key sends them in one chunk", async () => {
		const { stdin, value } = renderEditable("")

		stdin.write("abcd")
		await vi.waitFor(() => expect(value()).toBe("abcd"), { timeout: 10_000, interval: 5 })
		stdin.write("\x7f\x7f")
		await flush()
		await flush()

		expect(value()).toMatchSnapshot()
	})
})

describe("MultilineTextInput Readline shortcuts and modifier guards", () => {
	function renderEditable(initial: string) {
		let value = initial
		const view = render(
			<MultilineTextInput
				value={initial}
				onChange={(next) => {
					value = next
				}}
				columns={80}
			/>,
		)
		return { ...view, value: () => value }
	}

	it("supports Ctrl+A / Home and Ctrl+E / End within the current line", async () => {
		const { stdin, value } = renderEditable("first\nsecond")

		// Cursor starts at end of "second". Ctrl+A moves to start of "second".
		stdin.write("\x01")
		await flush()
		stdin.write(">")
		await flush()
		expect(value()).toBe("first\n>second")

		// Ctrl+E moves to end of ">second".
		stdin.write("\x05")
		await flush()
		stdin.write("<")
		await flush()
		expect(value()).toBe("first\n>second<")

		// Home moves to start of line, End moves to end of line.
		stdin.write("\x1b[H")
		await flush()
		stdin.write("[")
		await flush()
		stdin.write("\x1b[F")
		await flush()
		stdin.write("]")
		await flush()
		expect(value()).toBe("first\n[>second<]")
	})

	it("supports Ctrl+U (kill to start) and Ctrl+K (kill to end)", async () => {
		const { stdin, value } = renderEditable("alpha beta gamma")

		// Jump left 6 chars to before "gamma"
		for (let i = 0; i < 6; i++) {
			stdin.write("\x1b[D")
			await flush()
		}
		// Ctrl+K deletes " gamma"
		stdin.write("\x0b")
		await flush()
		expect(value()).toBe("alpha beta")

		// Ctrl+U deletes "alpha beta"
		stdin.write("\x15")
		await flush()
		expect(value()).toBe("")
	})

	it("supports Ctrl+W and Alt+Backspace to delete previous word", async () => {
		const { stdin, value } = renderEditable("one two three")

		stdin.write("\x17")
		await flush()
		expect(value()).toBe("one two ")

		stdin.write("\x1b\x7f")
		await flush()
		expect(value()).toBe("one ")
	})

	it("supports Alt+Left/Right and Ctrl+Left/Right to jump words", async () => {
		const { stdin, value } = renderEditable("one two three")

		// Alt+Left from end -> before "three"
		stdin.write("\x1b[1;3D")
		await flush()
		// Ctrl+Left -> before "two"
		stdin.write("\x1b[1;5D")
		await flush()
		stdin.write("X")
		await flush()
		expect(value()).toBe("one Xtwo three")

		// Ctrl+Right -> end of "two"
		stdin.write("\x1b[1;5C")
		await flush()
		stdin.write("Y")
		await flush()
		expect(value()).toBe("one XtwoY three")

		// Alt+Right -> end of "three"
		stdin.write("\x1b[1;3C")
		await flush()
		stdin.write("Z")
		await flush()
		expect(value()).toBe("one XtwoY threeZ")
	})

	it("does not insert literal characters for unhandled Ctrl/Meta combos", async () => {
		const { stdin, value } = renderEditable("hello")

		stdin.write("\x04") // Ctrl+D
		await flush()
		stdin.write("\x18") // Ctrl+X
		await flush()
		stdin.write("\x1bz") // Alt+Z
		await flush()

		expect(value()).toBe("hello")
	})

	// Terminals that send AltGr as Alt+ESC prefix the composed non-ASCII
	// character with ESC, which ink reports as meta + that character.
	it("inserts AltGr-composed non-ASCII characters sent with an ESC prefix", async () => {
		const { stdin, value } = renderEditable("")

		stdin.write("\x1bł") // AltGr+l on a Polish layout
		await flush()
		stdin.write("\x1bż") // AltGr+z
		await flush()

		expect(value()).toBe("łż")
	})

	it("only treats CSI-u codepoint 13 with shift modifier as Shift+Enter", async () => {
		const { stdin, value } = renderEditable("ab")

		// Shift+A in CSI-u (codepoint 97, shift 2) must NOT insert a newline.
		stdin.write("\x1b[97;2u")
		await flush()
		expect(value()).not.toContain("\n")

		// Shift+Enter in CSI-u (codepoint 13, shift 2) MUST insert a newline.
		stdin.write("\x1b[13;2u")
		await flush()
		expect(value()).toContain("\n")

		// Shift+Enter with event type (codepoint 13, shift 2, press 1) also inserts a newline.
		stdin.write("\x1b[13;2:1u")
		await flush()
		expect(value().split("\n")).toHaveLength(3)
	})
})
