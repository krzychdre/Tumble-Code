import { analyzeCommand, parseCommand } from "../parse-command.js"

const findUnterminatedQuote = (command: string) => parseCommand(command).parseError

describe("parseCommand", () => {
	describe("basic chaining", () => {
		it("returns empty array for empty input", () => {
			expect(parseCommand("").commands).toEqual([])
			expect(parseCommand("   ").commands).toEqual([])
		})

		it("returns a single command unchanged", () => {
			expect(parseCommand("git status").commands).toEqual(["git status"])
		})

		it("splits on &&", () => {
			expect(parseCommand("git add . && git commit").commands).toEqual(["git add .", "git commit"])
		})

		it("splits on ||, ;, and |", () => {
			expect(parseCommand("a || b").commands).toEqual(["a", "b"])
			expect(parseCommand("a ; b").commands).toEqual(["a", "b"])
			expect(parseCommand("a | b").commands).toEqual(["a", "b"])
		})
	})

	describe("genuine multi-statement scripts (unquoted newlines)", () => {
		it("splits unquoted newlines into separate sub-commands", () => {
			const input = "echo a\necho b\necho c"
			expect(parseCommand(input).commands).toEqual(["echo a", "echo b", "echo c"])
		})

		it("handles Windows and old-Mac line endings", () => {
			expect(parseCommand("echo a\r\necho b").commands).toEqual(["echo a", "echo b"])
			expect(parseCommand("echo a\recho b").commands).toEqual(["echo a", "echo b"])
		})

		it("ignores blank lines", () => {
			expect(parseCommand("echo a\n\n\necho b").commands).toEqual(["echo a", "echo b"])
		})
	})

	describe("newlines inside single-quoted strings", () => {
		it("treats a multi-line single-quoted argument as one command", () => {
			const input = "sh -c 'echo a\necho b'"
			expect(parseCommand(input).commands).toEqual(["sh -c 'echo a\necho b'"])
		})

		it("does not split operators that appear inside single quotes", () => {
			const input = "sh -c 'echo a && echo b | grep x'"
			expect(parseCommand(input).commands).toEqual(["sh -c 'echo a && echo b | grep x'"])
		})

		it("preserves the embedded newline in the restored command", () => {
			const input = "sh -c 'echo 1\necho 2'"
			const { commands: result } = parseCommand(input)
			expect(result).toEqual(["sh -c 'echo 1\necho 2'"])
			expect(result[0]).toContain("\n")
		})
	})

	describe("ANSI-C quoting ($'...')", () => {
		it("does not leak a placeholder for a $'...' multi-line argument", () => {
			const input = "sh -c $'echo 1\necho 2'"
			const { commands: result } = parseCommand(input)
			// The placeholder used internally must never appear in the output.
			expect(result.join(" ")).not.toContain("SQUOTE")
			expect(result.join(" ")).not.toContain("__")
		})

		// An escaped apostrophe inside an ANSI-C string must not terminate the
		// quoted region early; otherwise a following newline would leak out and
		// split the single command into bogus sub-commands.
		it("treats a $'...' argument with an escaped apostrophe and newline as one command", () => {
			const input = "sh -c $'echo \\'1\\'\necho 2'"
			const { commands: result } = parseCommand(input)
			expect(result).toEqual([input])
			expect(result.join(" ")).not.toContain("SQUOTE")
			expect(result.join(" ")).not.toContain("__")
		})
	})

	describe("newlines inside double-quoted strings", () => {
		it("treats a multi-line double-quoted argument as one command", () => {
			const input = 'sh -c "echo a\necho b"'
			expect(parseCommand(input).commands).toEqual(['sh -c "echo a\necho b"'])
		})

		it("does not split operators that appear inside double quotes", () => {
			const input = 'sh -c "echo a && echo b | grep x"'
			expect(parseCommand(input).commands).toEqual(['sh -c "echo a && echo b | grep x"'])
		})

		it("handles escaped quotes inside a double-quoted string", () => {
			const input = 'sh -c "echo \\"hello world\\""'
			expect(parseCommand(input).commands).toEqual(['sh -c "echo \\"hello world\\""'])
		})
	})

	describe("mixed quote styles", () => {
		it("does not let an apostrophe inside double quotes start a single-quoted region", () => {
			const input = `echo "don't" && echo ok`
			expect(parseCommand(input).commands).toEqual([`echo "don't"`, "echo ok"])
		})

		it("does not let a double quote inside single quotes start a double-quoted region", () => {
			const input = `echo 'a " b' && echo ok`
			expect(parseCommand(input).commands).toEqual([`echo 'a " b'`, "echo ok"])
		})
	})

	describe("comment lines containing quote characters", () => {
		// A quote character inside a # comment is not shell quoting, so it must
		// not be paired with a quote on a later line. The newline that ends the
		// comment line stays a command separator and the following command is
		// parsed independently.
		it("does not let a quote inside a # comment hide the newline before the next command", () => {
			// The unmatched single quote in the comment must not absorb the
			// newline; line 2 must surface as its own sub-command.
			const input = "echo hello # it's a comment\necho world"
			const { commands: result } = parseCommand(input)
			expect(result).toHaveLength(2)
			expect(result[result.length - 1]).toBe("echo world")
		})

		it("does not let a double-quote inside a # comment hide the newline before the next command", () => {
			// The unmatched double quote in the comment must not absorb the newline.
			const input = `echo hello # say "hi\necho world`
			const { commands: result } = parseCommand(input)
			expect(result).toHaveLength(2)
			expect(result[result.length - 1]).toBe("echo world")
		})

		// A comment quote that could otherwise pair with a quote several lines
		// down must not swallow the intervening newlines. Every command stays
		// separate so each is evaluated on its own, and the comment tail itself
		// is discarded (it is not part of any executable command).
		it("keeps every command separate when an earlier comment contains a quote", () => {
			const input = "echo first # what's here\necho middle\necho 'done'"
			const { commands: result } = parseCommand(input)
			expect(result).toEqual(["echo first", "echo middle", "echo 'done'"])
		})
	})

	describe("real-world wrapped multi-line script (regression)", () => {
		it("treats a wrapper command with an embedded multi-line script as a single command", () => {
			const input = [
				`sh -c 'kubectl exec pod -- python3 -c "`,
				`import urllib.request`,
				`url = \\"http://127.0.0.1:49527/\\"`,
				`try:`,
				`    with urllib.request.urlopen(url, timeout=10) as r:`,
				`        for k, v in r.headers.items():`,
				`            print(f\\"{k}: {v}\\")`,
				`except Exception as e:`,
				`    print(\\"fetch failed:\\", type(e).__name__, e)`,
				`"'`,
			].join("\n")

			const { commands: result } = parseCommand(input)
			expect(result).toHaveLength(1)
			expect(result[0]).toBe(input)
		})
	})

	describe("subshells still split", () => {
		it("extracts subshell content as separate commands", () => {
			const { commands: result } = parseCommand("echo $(whoami)")
			expect(result).toContain("whoami")
		})
	})

	describe("malformed input with unterminated quotes", () => {
		// A command with an unterminated quote is a shell syntax error. The
		// parseError field is non-null and commands contains the raw input as a
		// single opaque token so no embedded line can be auto-approved alone.
		it("returns an unclosed single-quoted command as one opaque token with a parseError", () => {
			const input = "sh -c 'echo test"
			const { commands, parseError } = parseCommand(input)
			expect(commands).toEqual([input])
			expect(parseError).not.toBeNull()
			expect(parseError?.quoteType).toBe("posix-single")
		})

		it("does not split an unclosed single quote on an embedded newline", () => {
			const input = "sh -c 'echo a\necho b"
			// Without the guard, the second line would surface as a standalone
			// `echo b` even though it was meant to live inside the unclosed quote.
			const { commands, parseError } = parseCommand(input)
			expect(commands).toEqual([input])
			expect(parseError).not.toBeNull()
		})

		it("returns an unclosed double-quoted command as one opaque token with a parseError", () => {
			const input = 'sh -c "echo a\necho b'
			const { commands, parseError } = parseCommand(input)
			expect(commands).toEqual([input])
			expect(parseError?.quoteType).toBe("double")
		})

		it("returns an unclosed ANSI-C quoted command as one opaque token with a parseError", () => {
			const input = "sh -c $'echo a\necho b"
			const { commands, parseError } = parseCommand(input)
			expect(commands).toEqual([input])
			expect(parseError?.quoteType).toBe("ansi-c")
		})

		it("treats odd-quote improper quoting as a single opaque token with a parseError", () => {
			const input = "sh -c 'cmd ''\\\n"
			const { commands, parseError } = parseCommand(input)
			expect(commands).toEqual([input])
			expect(parseError).not.toBeNull()
		})
	})

	describe("heredoc quoting", () => {
		// The entire heredoc -- opener line, body, and terminator -- must be
		// treated as a single opaque token so body lines are never split into
		// independent sub-commands for auto-approval evaluation.

		it("treats an unquoted-delimiter heredoc as one command", () => {
			const input = "sh -c bash << EOF\necho hello\nEOF"
			expect(parseCommand(input).commands).toEqual([input])
		})

		it("treats a single-quoted-delimiter heredoc as one command", () => {
			const input = "sh -c bash << 'EOF'\necho hello\nEOF"
			expect(parseCommand(input).commands).toEqual([input])
		})

		it("treats a double-quoted-delimiter heredoc as one command", () => {
			const input = 'sh -c bash << "EOF"\necho hello\nEOF'
			expect(parseCommand(input).commands).toEqual([input])
		})

		it("treats a backslash-escaped-delimiter heredoc as one command", () => {
			const input = "sh -c bash << \\EOF\necho hello\nEOF"
			expect(parseCommand(input).commands).toEqual([input])
		})

		it("treats a <<- heredoc (strip leading tabs) as one command", () => {
			// <<- allows the terminator to be indented with tabs.
			const input = "sh -c bash <<-EOF\n\techo hello\n\tEOF"
			expect(parseCommand(input).commands).toEqual([input])
		})

		it("does not split body lines of a multi-line heredoc", () => {
			const input = ["sh -c bash << 'EOF'", "echo line1", "echo line2", "echo line3", "EOF"].join("\n")
			expect(parseCommand(input).commands).toEqual([input])
		})

		it("splits a command that follows the heredoc terminator", () => {
			const input = "sh -c bash << EOF\necho hello\nEOF\necho done"
			const { commands: result } = parseCommand(input)
			expect(result).toHaveLength(2)
			expect(result[0]).toBe("sh -c bash << EOF\necho hello\nEOF")
			expect(result[1]).toBe("echo done")
		})

		it("treats a heredoc with a missing terminator as one opaque token", () => {
			// An unterminated heredoc is a syntax error; the whole input must be
			// returned as a single token so no body line can be auto-approved alone.
			const input = "sh -c bash << EOF\necho hello"
			expect(parseCommand(input).commands).toEqual([input])
		})

		it("treats the real-world sh heredoc pattern as one command", () => {
			const input = [
				"sh -c bash << 'EOF'",
				"echo line1 > /tmp/test.txt",
				"echo line2 \\",
				"  --flag value \\",
				"  --other value",
				"EOF",
			].join("\n")
			expect(parseCommand(input).commands).toEqual([input])
		})
		it("does not treat a # comment inside a heredoc body as a command separator", () => {
			// A '#' inside a heredoc body is literal text, not a shell comment.
			// The body must not be split and the comment line must be preserved.
			const input = "sh -c bash << 'EOF'\n# this is a comment\necho hello\nEOF"
			expect(parseCommand(input).commands).toEqual([input])
		})

		it("does not mistake << inside a # comment as a heredoc opener", () => {
			// A heredoc opener that appears inside a # comment must be ignored;
			// the following lines must still be treated as separate commands.
			const input = "echo hi # << EOF\necho world"
			const { commands: result } = parseCommand(input)
			expect(result).toHaveLength(2)
			expect(result[result.length - 1]).toBe("echo world")
		})
	})

	describe("herestring (<<<)", () => {
		// A herestring (<<<) feeds a single word as stdin -- it has no body region
		// or terminator. The word to the right is a normal shell word (possibly
		// quoted) and must NOT be treated as a heredoc body.

		it("treats a simple herestring as one command", () => {
			const input = `sh <<< "echo hello"`
			expect(parseCommand(input).commands).toEqual([input])
		})

		it("does not scan for a heredoc terminator after <<<", () => {
			// Without the <<< guard the parser would treat <<< as << followed by
			// delimiter "<", then scan for a line exactly equal to "<" -- consuming
			// the rest of input and returning it as an unterminated heredoc.
			const input = "sh <<< 'echo hello'\necho done"
			const { commands: result } = parseCommand(input)
			expect(result).toHaveLength(2)
			expect(result[0]).toBe("sh <<< 'echo hello'")
			expect(result[1]).toBe("echo done")
		})

		it("treats a herestring with a single-quoted multiline word as one command", () => {
			// The quoted word after <<< may contain embedded newlines via quoting;
			// those newlines are handled by the single-quote masker, not the heredoc
			// scanner. The whole construct is one command.
			const input = "sh <<< 'echo line1\necho line2'"
			expect(parseCommand(input).commands).toEqual([input])
		})

		it("treats a herestring with an ANSI-C quoted multiline word as one command", () => {
			const input = "sh <<< $'echo line1\\necho line2'"
			expect(parseCommand(input).commands).toEqual([input])
		})

		it("does not report an unterminated quote for a balanced herestring", () => {
			expect(findUnterminatedQuote(`sh <<< "echo hello"`)).toBeNull()
			expect(findUnterminatedQuote("sh <<< 'echo hello'")).toBeNull()
		})
	})

	describe('locale quoting ($"...")', () => {
		// Locale quoting $"..." behaves like double quotes for delimiter purposes
		// but the $ prefix is part of the token and must be preserved verbatim.

		it("treats a locale-quoted argument as one command", () => {
			const input = `echo $"hello world"`
			expect(parseCommand(input).commands).toEqual([input])
		})

		it("does not split on operators inside a locale-quoted string", () => {
			const input = `echo $"hello && world"`
			expect(parseCommand(input).commands).toEqual([input])
		})

		it("does not split on a newline inside a locale-quoted string", () => {
			const input = `echo $"hello\nworld"`
			expect(parseCommand(input).commands).toEqual([input])
		})

		it("preserves the $ prefix in the output without leaking placeholders", () => {
			const input = `echo $"greeting" && echo done`
			const { commands: result } = parseCommand(input)
			expect(result[0]).toContain('$"greeting"')
			expect(result.join(" ")).not.toContain("__")
		})

		it("returns an unterminated locale-quoted string as one opaque token with a parseError", () => {
			const input = `echo $"hello`
			const { commands, parseError } = parseCommand(input)
			expect(commands).toEqual([input])
			expect(parseError?.quoteType).toBe("locale")
		})
	})

	describe("placeholder collision guard", () => {
		// If the raw command literally contains the internal placeholder tokens
		// (e.g. __QUOTE_0__) the pre-escape/post-unescape round-trip must preserve
		// them verbatim instead of corrupting them during the masking phase.
		it("round-trips a command that contains every internal placeholder token", () => {
			const input =
				"echo __QUOTE_0__ __SQUOTE_0__ __REDIR_0__ __ARITH_0__ __PARAM_0__ __VAR_0__ __SUBSH_0__ __TOPLEVEL_QUOTE_0__"
			expect(parseCommand(input).commands).toEqual([input])
		})
	})

	// DEF-S1: each case is split the way bash splits it (checked against bash).
	// Nested commands (substitutions, groups, heredoc bodies) are listed after
	// the command that contains them.
	describe("splits exactly where bash splits (DEF-S1)", () => {
		it.each([
			["escaped quotes outside quotes", "echo \\' && rm -rf /tmp/x \\'", ["echo \\'", "rm -rf /tmp/x \\'"]],
			["escaped backticks", "echo \\` && rm x \\`", ["echo \\`", "rm x \\`"]],
			["$( inside single quotes is text", "echo '$(x' && rm y", ["echo '$(x'", "rm y"]],
			["substitution inside double quotes", 'echo "$(rm -rf x)"', ['echo "$(rm -rf x)"', "rm -rf x"]],
			["unquoted substitution", "echo $(whoami) done", ["echo $(whoami) done", "whoami"]],
			["backtick substitution", "echo `whoami`", ["echo `whoami`", "whoami"]],
			["nested backticks", "echo `echo \\`id\\``", ["echo `echo \\`id\\``", "echo `id`", "id"]],
			["process substitution", "diff <(ls a) b", ["diff <(ls a) b", "ls a"]],
			["substitution in a parameter default", "echo ${x:-$(id)}", ["echo ${x:-$(id)}", "id"]],
			["substitution in arithmetic", "echo $((1 + $(id)))", ["echo $((1 + $(id)))", "id"]],
			["|& pipe", "echo a |& grep b", ["echo a", "grep b"]],
			["redirections stay in the command", "echo a 2>&1 >/dev/null &>log", ["echo a 2>&1 >/dev/null &>log"]],
			["background &", "sleep 1 & echo b", ["sleep 1", "echo b"]],
			["subshell group", "(cd a && make) > log", ["cd a", "make", "> log"]],
			["brace group and keywords", "{ echo a; }", ["echo a"]],
			["if/then/fi", "if true; then echo x; fi", ["true", "echo x"]],
			["loop keywords", "for f in a b; do echo $f; done", ["for f in a b", "echo $f"]],
			["negation", "! grep -q x f", ["grep -q x f"]],
			["time keyword and its -p", "time -p make && time ls", ["make", "ls"]],
			["function definition", "f() { echo x; }; f", ["echo x", "f"]],
			["line continuation", "echo a \\\n  b && echo c", ["echo a b", "echo c"]],
			["whitespace outside quotes collapses", "git   status", ["git status"]],
			["array assignment", "files=(a b); echo ok", ["files=(a b)", "echo ok"]],
			["operator after a heredoc opener", "cat <<EOF && rm x\nbody\nEOF", ["cat <<EOF\nbody\nEOF", "rm x"]],
			["substitution in an unquoted heredoc body", "cat <<EOF\n$(id)\nEOF", ["cat <<EOF\n$(id)\nEOF", "id"]],
			["quoted heredoc body is literal", "cat <<'EOF'\n$(id)\nEOF", ["cat <<'EOF'\n$(id)\nEOF"]],
			[
				"quoted heredoc inside a substitution inside double quotes",
				"git commit -m \"$(cat <<'EOF'\nit's done\nEOF\n)\"",
				["git commit -m \"$(cat <<'EOF'\nit's done\nEOF\n)\"", "cat <<'EOF'\nit's done\nEOF"],
			],
		])("%s: %j", (_label, input, expected) => {
			const result = parseCommand(input)
			expect(result.commands).toEqual(expected)
			expect(result.uncertainty).toBeNull()
		})

		it.each([
			["case statement", "case x in a) echo y;; esac"],
			["unmatched closing parenthesis", "echo a ) echo b"],
			["unterminated substitution", "echo $(id"],
			["unterminated backtick", "echo `id"],
			["parenthesis inside a word", "echo a(b)"],
		])("reports uncertainty for %s: %j", (_label, input) => {
			expect(parseCommand(input).uncertainty).not.toBeNull()
		})

		it("reports no uncertainty for ordinary commands", () => {
			expect(parseCommand("git status && npm test").uncertainty).toBeNull()
		})
	})

	describe("findUnterminatedQuote", () => {
		it("returns null for balanced and quote-free input", () => {
			expect(findUnterminatedQuote("git status")).toBeNull()
			expect(findUnterminatedQuote("echo 'hello'")).toBeNull()
			expect(findUnterminatedQuote('echo "hello"')).toBeNull()
			expect(findUnterminatedQuote("sh -c 'echo a\necho b'")).toBeNull()
			expect(findUnterminatedQuote("sh -c $'echo a\necho b'")).toBeNull()
		})

		it("detects an unterminated single quote and reports its opening index", () => {
			expect(findUnterminatedQuote("echo 'hello")).toEqual(
				expect.objectContaining({ quoteType: "posix-single", openIndex: 5 }),
			)
		})

		it("detects an unterminated double quote and reports its opening index", () => {
			expect(findUnterminatedQuote('echo "hello')).toEqual(
				expect.objectContaining({ quoteType: "double", openIndex: 5 }),
			)
		})

		it("reports ansi-c style and the $ position for an unterminated ANSI-C quote", () => {
			expect(findUnterminatedQuote("echo $'hello")).toEqual(
				expect.objectContaining({ quoteType: "ansi-c", openIndex: 5 }),
			)
		})

		it("treats a backslash-escaped quote outside a string as literal", () => {
			// `echo \'` is a literal quote, not an unterminated region.
			expect(findUnterminatedQuote("echo \\'")).toBeNull()
			expect(findUnterminatedQuote('echo \\"')).toBeNull()
		})

		it("ignores a quote that appears inside a comment", () => {
			expect(findUnterminatedQuote("echo hi # it's fine")).toBeNull()
		})

		it("ignores an apostrophe inside a # comment that follows a closed quoted argument", () => {
			// A well-formed quoted argument followed by a comment whose content
			// contains a quote character. The comment apostrophe must not open a
			// new region.
			expect(findUnterminatedQuote("echo 'hello' # it's a comment")).toBeNull()
			expect(findUnterminatedQuote('echo "hello" # it\'s a comment')).toBeNull()
		})

		it("treats # attached to a word as an ordinary character", () => {
			expect(findUnterminatedQuote("echo foo#'bar'")).toBeNull()
			expect(findUnterminatedQuote("echo foo#'bar")).toEqual(
				expect.objectContaining({ quoteType: "posix-single", openIndex: 9 }),
			)
		})

		it("does not let an apostrophe inside double quotes open a region", () => {
			expect(findUnterminatedQuote(`echo "don't"`)).toBeNull()
		})

		it("does not let a double quote inside single quotes open a region", () => {
			expect(findUnterminatedQuote(`echo 'a " b'`)).toBeNull()
		})

		it("honors backslash escapes inside double quotes", () => {
			// The escaped quote does not close the region; the final quote does.
			expect(findUnterminatedQuote('echo "a \\" b"')).toBeNull()
			expect(findUnterminatedQuote('echo "a \\"')?.quoteType).toBe("double")
		})

		it("honors backslash escapes inside ANSI-C quotes", () => {
			expect(findUnterminatedQuote("echo $'it\\'s ok'")).toBeNull()
			expect(findUnterminatedQuote("echo $'it\\'s ok")?.quoteType).toBe("ansi-c")
		})

		it("treats POSIX single quotes as opaque to backslashes", () => {
			// Inside a POSIX single quote a backslash is literal, so the quote
			// closes at the next apostrophe regardless of any preceding backslash.
			expect(findUnterminatedQuote("echo 'a\\'")).toBeNull()
		})

		it("reports locale style and the $ position for an unterminated locale quote", () => {
			expect(findUnterminatedQuote('echo $"hello')).toEqual(
				expect.objectContaining({ quoteType: "locale", openIndex: 5 }),
			)
		})

		it("returns null for a balanced locale-quoted string", () => {
			expect(findUnterminatedQuote('echo $"hello world"')).toBeNull()
		})

		it("returns null for a balanced <<- heredoc with an indented terminator", () => {
			// stripTabs must be true for <<- so the indented terminator line is
			// recognized; without the fix every terminator line was unconditionally
			// stripped of tabs, making <<- and << behave identically.
			expect(findUnterminatedQuote("sh <<-EOF\n\techo hello\n\tEOF")).toBeNull()
		})
	})

	describe("ANSI-C and locale quoting inside braced/arithmetic expansions (R4-C1)", () => {
		it("extracts command substitution after escaped quote in $'...' inside ${...}", () => {
			const input = "echo ${x:-$'\\''$(echo PWNED)\\'}"
			const result = parseCommand(input)
			expect(result.commands).toContain("echo PWNED")
		})

		it("handles $'...' inside $((...)) arithmetic expansion", () => {
			const input = "echo $((1 + $'\\''$(echo PWNED)\\'))"
			const result = parseCommand(input)
			expect(result.commands).toContain("echo PWNED")
			expect(result.uncertainty).not.toBeNull()
		})

		it.each([
			[
				"ANSI-C quote in $((...))",
				"echo $((1 + $'$(echo EXEC_IN_ARITH_ANSIC >&2)'))",
				"echo EXEC_IN_ARITH_ANSIC >&2",
			],
			[
				'ANSI-C quote in "$((...))"',
				"echo \"$((1 + $'$(echo EXEC_IN_ARITH_DQ_ARITH_ANSIC >&2)'))\"",
				"echo EXEC_IN_ARITH_DQ_ARITH_ANSIC >&2",
			],
			["ANSI-C quote in ((...))", "(( 1 + $'$(echo EXEC_ARITH_CMD >&2)' ))", "echo EXEC_ARITH_CMD >&2"],
			[
				"single quote in $((...))",
				"echo $((1 + '$(echo EXEC_IN_ARITH_PLAIN_SQ >&2)'))",
				"echo EXEC_IN_ARITH_PLAIN_SQ >&2",
			],
		])("marks uncertainty and extracts substitution for %s", (_label, input, expectedInner) => {
			const result = parseCommand(input)
			expect(result.uncertainty).not.toBeNull()
			expect(result.commands).toContain(expectedInner)
		})

		it('handles $"..." locale quoting inside ${...} and $((...))', () => {
			expect(parseCommand('echo ${x:-$"$(id)"}').commands).toContain("id")
			expect(parseCommand('echo $((1 + $"$(id)"))').commands).toContain("id")
		})

		it("handles many $var references without quadratic slicing", () => {
			const input = "echo " + "$foo ".repeat(4000)
			const start = Date.now()
			const result = parseCommand(input)
			expect(result.commands).toHaveLength(1)
			expect(Date.now() - start).toBeLessThan(2000)
		})
	})

	describe("dangerous leading env-var assignments (R4-C4)", () => {
		it.each(["LD_PRELOAD", "LD_LIBRARY_PATH", "PATH", "BASH_ENV", "ENV", "NODE_OPTIONS", "PYTHONPATH"])(
			"exposes %s assignment and marks command non-literal and uncertain",
			(envVar) => {
				const analysis = analyzeCommand(`${envVar}=/tmp/evil ls`)
				expect(analysis.uncertainty).toContain(envVar)
				expect(analysis.commands).toHaveLength(1)
				expect(analysis.commands[0]?.commandIsLiteral).toBe(false)
				expect(analysis.commands[0]?.assignments.map((w) => w.raw)).toEqual([`${envVar}=/tmp/evil`])
				expect(analysis.commands[0]?.words.map((w) => w.raw)).toEqual(["ls"])
			},
		)

		it("keeps ordinary env-var assignments literal and certain", () => {
			const analysis = analyzeCommand("NODE_ENV=test npm test")
			expect(analysis.uncertainty).toBeNull()
			expect(analysis.commands[0]?.commandIsLiteral).toBe(true)
			expect(analysis.commands[0]?.assignments.map((w) => w.raw)).toEqual(["NODE_ENV=test"])
		})
	})
})
