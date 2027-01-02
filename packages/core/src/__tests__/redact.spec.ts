import { redactSecrets } from "../redact.js"

describe("redactSecrets patterns", () => {
	it.each([
		["Authorization: Bearer abcdefghijklmnop", "[redacted]", "abcdefghijklmnop"],
		["Authorization: Basic dXNlcjpwYXNzd29yZA==", "[redacted]", "dXNlcjpwYXNzd29yZA=="],
		["Basic dXNlcjpwYXNzd29yZA==", "Basic [redacted]", "dXNlcjpwYXNzd29yZA=="],
		["refresh_token=rt_secret_value_123", "refresh_token=[redacted]", "rt_secret_value_123"],
		['{"id_token":"eyJhbGciOiJSUzI1NiJ9"}', '{"id_token":"[redacted]"}', "eyJhbGciOiJSUzI1NiJ9"],
		['{"api_key":"0123456789abcdef"}', '{"api_key":"[redacted]"}', "0123456789abcdef"],
		[
			"https://x.example/v1?key=AIzaSecret123&alt=sse",
			"https://x.example/v1?key=[redacted]&alt=sse",
			"AIzaSecret123",
		],
		["key sk-proj-abcdefghijklmnopqrstuvwx used", "key [redacted-key] used", "abcdefghijklmnopqrstuvwx"],
		["x-api-key=supersecretvalue", "x-api-key=[redacted]", "supersecretvalue"],
		["Bearer sk-TEST-LEAK-123\nX is an invalid header value", "[redacted]", "TEST-LEAK-123"],
		["invalid key sk-TEST-LEAK-123", "invalid key [redacted-key]", "TEST-LEAK-123"],
		[
			"request to https://user:sk-TEST-LEAK-123@llm.example:8443/v1/chat failed",
			"https://[redacted]@llm.example:8443/v1/chat",
			"TEST-LEAK-123",
		],
		["connect to http://:hunter2pass@10.0.0.5/v1", "http://[redacted]@10.0.0.5/v1", "hunter2pass"],
		[
			"connect to https://supersecrettoken123@git.example.com/org/repo",
			"https://[redacted]@git.example.com/org/repo",
			"supersecrettoken123",
		],
		[
			"-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA123456\n-----END RSA PRIVATE KEY-----",
			"[redacted-private-key]",
			"MIIEowIBAAKCAQEA123456",
		],
		[
			"token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
			"[redacted-key]",
			"SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
		],
		["glpat-AbCdEf1234567890_xyz123", "[redacted-key]", "AbCdEf1234567890_xyz123"],
		["hf_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456", "[redacted-key]", "ABCDEFGHIJKLMNOPQRSTUVWXYZ123456"],
		["ASIAIOSFODNN7EXAMPLE", "[redacted-key]", "ASIAIOSFODNN7EXAMPLE"],
		["ghr_1234567890abcdefghijklmnop", "[redacted-key]", "1234567890abcdefghijklmnop"],
		["npm_1234567890abcdefghijklmnop", "[redacted-key]", "1234567890abcdefghijklmnop"],
		["pypi-AgEIcHlwaS5vcmcCJGI1234567890", "[redacted-key]", "AgEIcHlwaS5vcmcCJGI1234567890"],
		["sk_live_51AbCdEf1234567890xy", "[redacted-key]", "51AbCdEf1234567890xy"],
		["sk_test_51AbCdEf1234567890xy", "[redacted-key]", "51AbCdEf1234567890xy"],
		["rk_live_51AbCdEf1234567890xy", "[redacted-key]", "51AbCdEf1234567890xy"],
		["rk_test_51AbCdEf1234567890xy", "[redacted-key]", "51AbCdEf1234567890xy"],
		["SG.AbCdEf1234567890xy.1234567890abcdefghijklmnop", "[redacted-key]", "1234567890abcdefghijklmnop"],
		['\\"password\\": \\"superSecret99\\"', '\\"password\\": \\"[redacted]\\"', "superSecret99"],
		['\\"api_key\\": \\"myApiKeyValue99\\"', '\\"api_key\\": \\"[redacted]\\"', "myApiKeyValue99"],
		["Authorization: Token mySecretTok99", "Authorization: Token [redacted]", "mySecretTok99"],
		["Authorization: ApiKey myApiKey99", "[redacted]", "myApiKey99"],
		["Authorization: Digest myDigestToken99", "[redacted]", "myDigestToken99"],
		["Authorization: Bot myDiscordBot99", "[redacted]", "myDiscordBot99"],
		["Authorization: Negotiate myKerberos99", "[redacted]", "myKerberos99"],
		["https://mysecretpass:@example.org/api", "https://[redacted]@example.org/api", "mysecretpass"],
		[
			"https://mySecretApiToken99@internal/org/repo.git",
			"https://[redacted]@internal/org/repo.git",
			"mySecretApiToken99",
		],
		["token=tokVal123456", "token=[redacted]", "tokVal123456"],
		['secret: "mysecret"', 'secret: "[redacted]"', "mysecret"],
		["Cookie: session=abc123def456; csrf=xyz", "Cookie: [redacted]", "abc123def456"],
		["Set-Cookie: sid=topsecret987; HttpOnly", "Set-Cookie: [redacted]", "topsecret987"],
		["export DB_PASSWD=superSecret99", "export DB_PASSWD=[redacted]", "superSecret99"],
		["SERVICE_SECRET=mySecretValue123", "SERVICE_SECRET=[redacted]", "mySecretValue123"],
		["API_ACCESS_KEY=AK1234567890abcd", "API_ACCESS_KEY=[redacted]", "AK1234567890abcd"],
		["APP_PRIVATE_KEY=privKeyMaterial99", "APP_PRIVATE_KEY=[redacted]", "privKeyMaterial99"],
		["CLOUD_CREDENTIALS=credTokenValue88", "CLOUD_CREDENTIALS=[redacted]", "credTokenValue88"],
		["MY_AUTH_TOKEN=tokValue12345678", "MY_AUTH_TOKEN=[redacted]", "tokValue12345678"],
		["api_key=test_9f8a7b6c5d4e3f2a", "api_key=[redacted]", "test_9f8a7b6c5d4e3f2a"],
		["API_KEY=example_9f8a7b6c5d4e3f2a", "API_KEY=[redacted]", "example_9f8a7b6c5d4e3f2a"],
	])("removes the secret from %j", (input, expected, secret) => {
		const output = redactSecrets(input, [])
		expect(output).toContain(expected)
		expect(output).not.toContain(secret)
	})

	it.each([
		"Error reading file src/app.ts: ENOENT: no such file or directory",
		"POST https://llm.example:8443/v1/chat/completions -> 500",
		"git@github.com:org/repo.git and a task-1234567890 id",
		"https://git@github.com/org/repo.git",
		"sk-short",
		"This endpoint uses basic authentication for access.",
		"Basic settings are required.",
		"interface User { password: string; token: number }",
		"password: required",
		"token: empty",
		"secret: optional",
		'const token = "string"',
		'"token": "required"',
		'"secret": "optional"',
		"export DB_PASSWORD=${DB_PASSWORD}",
		"APP_SECRET=<your-secret>",
		"APP_SECRET=\nNEXT_LINE_VALUE=12345678",
	])("leaves %j alone", (text) => {
		expect(redactSecrets(text, [])).toBe(text)
	})

	it("redacts escaped backslashes, full Digest headers, and avoids double-redacting auth schemes", () => {
		expect(redactSecrets('{\\"token\\": \\"abc\\\\def99\\"}', [])).toBe('{\\"token\\": \\"[redacted]\\"}')
		expect(redactSecrets('Authorization: Digest username="alice", realm="app", response="deadbeef1234"', [])).toBe(
			"Authorization: Digest [redacted]",
		)
		expect(
			redactSecrets('{"Authorization": "Digest username=\\"alice\\", response=\\"deadbeef\\"", "ok": 1}', []),
		).toBe('{"Authorization": "Digest [redacted]", "ok": 1}')
		expect(
			redactSecrets(
				'{\\"Authorization\\": \\"Digest username=\\\\\\"alice\\\\\\", response=\\\\\\"deadbeef\\\\\\"\\", \\"ok\\": 1}',
				[],
			),
		).toBe('{\\"Authorization\\": \\"Digest [redacted]\\", \\"ok\\": 1}')
		// 4n + 1 backslashes before closing quote: escaped backslashes followed by closing \".
		expect(redactSecrets(`{\\"Authorization\\": \\"Digest a=${"\\".repeat(5)}", \\"ok\\": 1}`, [])).toBe(
			'{\\"Authorization\\": \\"Digest [redacted]\\", \\"ok\\": 1}',
		)
		expect(redactSecrets(`{\\"Authorization\\": \\"Digest a=${"\\".repeat(9)}", \\"ok\\": 1}`, [])).toBe(
			'{\\"Authorization\\": \\"Digest [redacted]\\", \\"ok\\": 1}',
		)
		expect(redactSecrets("Authorization: ApiKey myApiKey99", [])).toBe("Authorization: ApiKey [redacted]")
		expect(redactSecrets("Authorization: Token mySecretTok99", [])).toBe("Authorization: Token [redacted]")
		expect(redactSecrets("Authorization: Negotiate myKerberos99", [])).toBe("Authorization: Negotiate [redacted]")
		expect(redactSecrets("Authorization: Bot myDiscordBot99", [])).toBe("Authorization: Bot [redacted]")
		expect(redactSecrets("Authorization: ApiKey [redacted]", [])).toBe("Authorization: ApiKey [redacted]")
	})

	it("redacts unclosed PEM BEGIN blocks to end-of-string in linear time", () => {
		const single = "before\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA123456\ntruncated"
		expect(redactSecrets(single, [])).toBe("before\n[redacted-private-key]")
		expect(redactSecrets(single, [])).not.toContain("MIIEowIBAAKCAQEA123456")

		const text = "-----BEGIN RSA PRIVATE KEY-----\n".repeat(2_000)
		const start = Date.now()
		expect(redactSecrets(text, [])).toBe("[redacted-private-key]")
		expect(Date.now() - start).toBeLessThan(500)
	})

	it("redacts Digest headers across 0x-3x JSON.stringify depths and mid-string JSON safely", () => {
		const rawObj = {
			Authorization: 'Digest username="alice", realm="app", response="deadbeef1234"',
			ok: 1,
		}
		const expectedObj = {
			Authorization: "Digest [redacted]",
			ok: 1,
		}

		// 0x..3x JSON.stringify of object-form {"Authorization": "Digest ..."}
		for (let depth = 0; depth <= 3; depth++) {
			let input = JSON.stringify(rawObj)
			let expected = JSON.stringify(expectedObj)
			for (let d = 0; d < depth; d++) {
				input = JSON.stringify(input)
				expected = JSON.stringify(expected)
			}
			const out = redactSecrets(input, [])
			expect(out).toBe(expected)
			expect(out).not.toContain("deadbeef1234")
			expect(out).not.toContain("alice")

			// Verify every layer parses cleanly back to expectedObj
			let parsed: unknown = out
			for (let d = 0; d <= depth; d++) {
				parsed = JSON.parse(parsed as string)
			}
			expect(parsed).toEqual(expectedObj)
		}

		// Mid-string Authorization: Digest ... across 0x..3x JSON.stringify
		const midRawObj = {
			h: 'err: Authorization: Digest username="alice", response="deadbeef1234"',
			next: "keep-me",
		}
		const midExpectedObj = {
			h: "err: Authorization: Digest [redacted]",
			next: "keep-me",
		}
		for (let depth = 0; depth <= 3; depth++) {
			let input = JSON.stringify(midRawObj)
			let expected = JSON.stringify(midExpectedObj)
			for (let d = 0; d < depth; d++) {
				input = JSON.stringify(input)
				expected = JSON.stringify(expected)
			}
			const out = redactSecrets(input, [])
			expect(out).toBe(expected)
			let parsed: unknown = out
			for (let d = 0; d <= depth; d++) {
				parsed = JSON.parse(parsed as string)
			}
			expect(parsed).toEqual(midExpectedObj)
		}

		// Empty Digest header never crosses CRLF and preserves text before later non-empty header
		const emptyDigest = "Authorization: Digest\r\nHost: example.com"
		expect(redactSecrets(emptyDigest, [])).toBe(emptyDigest)
		const emptyThenNonEmpty =
			'Authorization: Digest   \r\nHost: example.com\r\nAuthorization: Digest username="bob", response="cafebabe"'
		expect(redactSecrets(emptyThenNonEmpty, [])).toBe(
			"Authorization: Digest   \r\nHost: example.com\r\nAuthorization: Digest [redacted]",
		)
	})

	it("redacts Cookie/Set-Cookie headers with CRLF and JSON quote awareness across depths", () => {
		expect(redactSecrets("Cookie:\r\nX-Next-Header: keep-me", [])).toBe("Cookie:\r\nX-Next-Header: keep-me")
		expect(redactSecrets("Set-Cookie:   \r\nX-Next-Header: keep-me\r\nCookie: sid=abc123", [])).toBe(
			"Set-Cookie:   \r\nX-Next-Header: keep-me\r\nCookie: [redacted]",
		)

		const midCookie = '{"h":"Cookie: sid=abc123","next":"val"}'
		const midCookieOut = redactSecrets(midCookie, [])
		expect(midCookieOut).toBe('{"h":"Cookie: [redacted]","next":"val"}')
		expect(JSON.parse(midCookieOut)).toEqual({ h: "Cookie: [redacted]", next: "val" })

		for (let depth = 1; depth <= 3; depth++) {
			let input = JSON.stringify({ h: "Set-Cookie: sid=secret99; HttpOnly", next: "val" })
			let expected = JSON.stringify({ h: "Set-Cookie: [redacted]", next: "val" })
			for (let d = 0; d < depth; d++) {
				input = JSON.stringify(input)
				expected = JSON.stringify(expected)
			}
			const out = redactSecrets(input, [])
			expect(out).toBe(expected)
			let parsed: unknown = out
			for (let d = 0; d <= depth; d++) {
				parsed = JSON.parse(parsed as string)
			}
			expect(parsed).toEqual({ h: "Set-Cookie: [redacted]", next: "val" })
		}

		// Trailing escaped backslashes (bs == 5) before closing \" at depth 1
		expect(redactSecrets(`{\\"h\\":\\"Cookie: sid=abc${"\\".repeat(5)}",\\"next\\":\\"val\\"}`, [])).toBe(
			'{\\"h\\":\\"Cookie: [redacted]\\",\\"next\\":\\"val\\"}',
		)
		// Empty Cookie header before non-empty Cookie header inside JSON
		const emptyThenCookie = '{"a":"Cookie: ","b":"Cookie: sid=abc123"}'
		expect(redactSecrets(emptyThenCookie, [])).toBe('{"a":"Cookie: ","b":"Cookie: [redacted]"}')
		expect(JSON.parse(redactSecrets(emptyThenCookie, []))).toEqual({ a: "Cookie: ", b: "Cookie: [redacted]" })
	})

	it("redacts deeply nested JSON-stringified secret pairs and Authorization schemes", () => {
		const nested3 = '{"o":"{\\"m\\":\\"{\\\\\\"api_key\\\\\\":\\\\\\"secret123456789\\\\\\"}\\"}"}'
		const nested3Out = redactSecrets(nested3, [])
		expect(nested3Out).toBe('{"o":"{\\"m\\":\\"{\\\\\\"api_key\\\\\\":\\\\\\"[redacted]\\\\\\"}\\"}"}')
		expect(JSON.parse(JSON.parse(JSON.parse(nested3Out).o).m)).toEqual({ api_key: "[redacted]" })

		// 0x..3x JSON.stringify for generic key/value and Bearer/Basic/Token Authorization headers
		const cases: Array<[Record<string, unknown>, Record<string, unknown>, string]> = [
			[{ api_key: "secret123456789", ok: 1 }, { api_key: "[redacted]", ok: 1 }, "secret123456789"],
			[
				{ Authorization: "Bearer myBearerSecretToken99", ok: 1 },
				{ Authorization: "Bearer [redacted]", ok: 1 },
				"myBearerSecretToken99",
			],
			[
				{ Authorization: "Basic dXNlcjpwYXNzd29yZA==", ok: 1 },
				{ Authorization: "Basic [redacted]", ok: 1 },
				"dXNlcjpwYXNzd29yZA==",
			],
			[
				{ Authorization: "Token myTokenSecret99", ok: 1 },
				{ Authorization: "Token [redacted]", ok: 1 },
				"myTokenSecret99",
			],
		]
		for (const [raw, exp, secret] of cases) {
			for (let depth = 0; depth <= 3; depth++) {
				let input = JSON.stringify(raw)
				let expected = JSON.stringify(exp)
				for (let d = 0; d < depth; d++) {
					input = JSON.stringify(input)
					expected = JSON.stringify(expected)
				}
				const out = redactSecrets(input, [])
				expect(out).toBe(expected)
				expect(out).not.toContain(secret)
				let parsed: unknown = out
				for (let d = 0; d <= depth; d++) {
					parsed = JSON.parse(parsed as string)
				}
				expect(parsed).toEqual(exp)
			}
		}

		// No double-redaction of already redacted JSON-stringified auth headers
		expect(redactSecrets('{"Authorization": "Digest [redacted]", "ok": 1}', [])).toBe(
			'{"Authorization": "Digest [redacted]", "ok": 1}',
		)
		expect(redactSecrets('{"Authorization": "Bearer [redacted]", "ok": 1}', [])).toBe(
			'{"Authorization": "Bearer [redacted]", "ok": 1}',
		)
	})

	it("does not match URL credentials across JSON quotes while still redacting real credentials", () => {
		const safeJson = '{"u":"https://host:443","email":"bob@corp.com"}'
		expect(redactSecrets(safeJson, [])).toBe(safeJson)
		expect(redactSecrets("https://:pass@example.com", [])).toBe("https://[redacted]@example.com")
		expect(redactSecrets("https://user:pass@host", [])).toBe("https://[redacted]@host")
		expect(redactSecrets('{"u":"https://:pass@example.com","email":"bob@corp.com"}', [])).toBe(
			'{"u":"https://[redacted]@example.com","email":"bob@corp.com"}',
		)
		expect(redactSecrets('{"u":"https://user:pass@host","email":"bob@corp.com"}', [])).toBe(
			'{"u":"https://[redacted]@host","email":"bob@corp.com"}',
		)
	})

	it("handles many mid-string headers and long backslash runs in linear time", () => {
		const digestItems = Array.from({ length: 500 }, (_, i) => ({
			h: `Authorization: Digest username="u${i}", response="deadbeef${i}"`,
		}))
		const cookieItems = Array.from({ length: 500 }, (_, i) => ({
			c: `Cookie: sid=val${i}`,
		}))
		const start1 = Date.now()
		const digestOut = redactSecrets(JSON.stringify(digestItems), [])
		const cookieOut = redactSecrets(JSON.stringify(cookieItems), [])
		expect(Date.now() - start1).toBeLessThan(1_000)
		expect(JSON.parse(digestOut)).toHaveLength(500)
		expect(JSON.parse(cookieOut)).toHaveLength(500)

		const backslashes = "\\".repeat(20_000)
		const start2 = Date.now()
		expect(redactSecrets(`api_key${backslashes}`, [])).toBe(`api_key${backslashes}`)
		expect(redactSecrets(`Authorization: Digest a=${backslashes}`, [])).toBe("Authorization: Digest [redacted]")
		expect(redactSecrets(`Cookie: a=${backslashes}`, [])).toBe("Cookie: [redacted]")
		expect(Date.now() - start2).toBeLessThan(1_000)

		// Regression: 800x depth>=9 Authorization header with auth-scheme word must stay linear
		const deepAuth = `Authorization: ${"\\".repeat(511)}"Bearer x `.repeat(800)
		const start3 = Date.now()
		redactSecrets(deepAuth, [])
		expect(Date.now() - start3).toBeLessThan(2_000)
	})

	it("redacts secrets after JSON-escaped \\r / \\n boundaries without treating literal \\\\n as a newline", () => {
		const escapedRepros: Array<[string, string, string]> = [
			[
				'{"h":"Host: a\\r\\nAuthorization: Digest username=\\"alice\\", response=\\"deadbeef\\"","ok":1}',
				'{"h":"Host: a\\r\\nAuthorization: Digest [redacted]","ok":1}',
				"deadbeef",
			],
			[
				'{"h":"Host: a\\nAuthorization: Token mySecretTok99","ok":1}',
				'{"h":"Host: a\\nAuthorization: Token [redacted]","ok":1}',
				"mySecretTok99",
			],
			[
				'{"h":"Host: a\\nAuthorization: ApiKey myApiKey99","ok":1}',
				'{"h":"Host: a\\nAuthorization: ApiKey [redacted]","ok":1}',
				"myApiKey99",
			],
			[
				'{"h":"Host: a\\napi_key=secret123456789","ok":1}',
				'{"h":"Host: a\\napi_key=[redacted]","ok":1}',
				"secret123456789",
			],
			[
				'{"h":"Host: a\\npassword=superSecret99","ok":1}',
				'{"h":"Host: a\\npassword=[redacted]","ok":1}',
				"superSecret99",
			],
			['{"h":"X-Foo: bar\\nCookie: sid=999","ok":1}', '{"h":"X-Foo: bar\\nCookie: [redacted]","ok":1}', "999"],
			[
				'{"h":"Authorization: Digest a=1, b=2\\r\\nCookie: sid=999","ok":1}',
				'{"h":"Authorization: Digest [redacted]\\r\\nCookie: [redacted]","ok":1}',
				"999",
			],
		]
		for (const [input, expected, secret] of escapedRepros) {
			const out = redactSecrets(input, [])
			expect(out).toBe(expected)
			expect(out).not.toContain(secret)
			expect(() => JSON.parse(out)).not.toThrow()
		}

		// Even backslashes before `n` (`\\n`) are a literal backslash + `n`, not a newline boundary.
		const literalBackslashN = '{"h":"Host: a\\\\napi_key=secret123456789","ok":1}'
		expect(redactSecrets(literalBackslashN, [])).toBe(literalBackslashN)
	})

	it("handles unquoted secret pairs at deep JSON nesting, inner escaped quotes, and auth scheme punctuation", () => {
		// Depth 0..3 JSON.stringify with unquoted api_key=...
		const unquotedObj = { h: "err api_key=secret123456789", ok: 1 }
		const unquotedExp = { h: "err api_key=[redacted]", ok: 1 }
		for (let depth = 0; depth <= 3; depth++) {
			let input = JSON.stringify(unquotedObj)
			let expected = JSON.stringify(unquotedExp)
			for (let d = 0; d < depth; d++) {
				input = JSON.stringify(input)
				expected = JSON.stringify(expected)
			}
			const out = redactSecrets(input, [])
			expect(out).toBe(expected)
			expect(out).not.toContain("secret123456789")
			let parsed: unknown = out
			for (let d = 0; d <= depth; d++) {
				parsed = JSON.parse(parsed as string)
			}
			expect(parsed).toEqual(unquotedExp)
		}

		// Inner escaped \" inside unquoted api_key value at depth 0..2
		const innerQuoteObj = { h: 'err api_key=sec\\"ret123456789', ok: 1 }
		const innerQuoteExp = { h: "err api_key=[redacted]", ok: 1 }
		for (let depth = 0; depth <= 2; depth++) {
			let input = JSON.stringify(innerQuoteObj)
			let expected = JSON.stringify(innerQuoteExp)
			for (let d = 0; d < depth; d++) {
				input = JSON.stringify(input)
				expected = JSON.stringify(expected)
			}
			const out = redactSecrets(input, [])
			expect(out).toBe(expected)
			expect(out).not.toContain("ret123456789")
			let parsed: unknown = out
			for (let d = 0; d <= depth; d++) {
				parsed = JSON.parse(parsed as string)
			}
			expect(parsed).toEqual(innerQuoteExp)
		}

		// Escaped inner quote inside Authorization: Token value in JSON string
		const tokenWithQuote = '{"a":"Authorization: Token abc\\"def99","b":"keep"}'
		expect(redactSecrets(tokenWithQuote, [])).toBe('{"a":"Authorization: Token [redacted]","b":"keep"}')
		expect(JSON.parse(redactSecrets(tokenWithQuote, []))).toEqual({
			a: "Authorization: Token [redacted]",
			b: "keep",
		})

		// Punctuation after auth scheme word must not trigger partial redaction in replaceSecretPairs
		expect(redactSecrets("Authorization: Digest; ok", [])).toBe("Authorization: Digest; ok")
	})

	it("redacts headers and terminates values at JSON-escaped \\r/\\n across depths 0-4 (R7-A-H1, R7-A-M2)", () => {
		const rawCases: Array<[string, string, string]> = [
			[
				'Host: a\r\nAuthorization: Digest username="alice", response="deadbeef"\r\nNext: ok',
				"Host: a\r\nAuthorization: Digest [redacted]\r\nNext: ok",
				"deadbeef",
			],
			[
				"Host: a\nAuthorization: Token mySecretTok99\nNext: ok",
				"Host: a\nAuthorization: Token [redacted]\nNext: ok",
				"mySecretTok99",
			],
			[
				"Host: a\nAuthorization: ApiKey myApiKey99\nNext: ok",
				"Host: a\nAuthorization: ApiKey [redacted]\nNext: ok",
				"myApiKey99",
			],
			[
				"Host: a\nCookie: sid=secret123; a=b\r\nHost: example.com",
				"Host: a\nCookie: [redacted]\r\nHost: example.com",
				"secret123",
			],
			["Host: a\napi_key=secret123456789\nnext=ok", "Host: a\napi_key=[redacted]\nnext=ok", "secret123456789"],
			[
				"Host: a\nAuthorization: Digest tok123456\r\nHost: example.com",
				"Host: a\nAuthorization: Digest [redacted]\r\nHost: example.com",
				"tok123456",
			],
			[
				"Host: a\nAuthorization: Digest a=1, b=2\r\nHost: example.com",
				"Host: a\nAuthorization: Digest [redacted]\r\nHost: example.com",
				"b=2",
			],
		]

		for (const [raw, exp, secret] of rawCases) {
			for (let depth = 0; depth <= 4; depth++) {
				let input = JSON.stringify({ h: raw, ok: 1 })
				let expected = JSON.stringify({ h: exp, ok: 1 })
				for (let d = 0; d < depth; d++) {
					input = JSON.stringify(input)
					expected = JSON.stringify(expected)
				}
				const out = redactSecrets(input, [])
				expect(out).toBe(expected)
				expect(out).not.toContain(secret)
				let parsed: unknown = out
				for (let d = 0; d <= depth; d++) {
					parsed = JSON.parse(parsed as string)
				}
				expect(parsed).toEqual({ h: exp, ok: 1 })
			}
		}

		// Literal backslash + n at depths 0-4 must NOT be treated as a newline boundary.
		for (let depth = 0; depth <= 4; depth++) {
			let input = JSON.stringify({ h: "Host: a\\napi_key=secret123456789", ok: 1 })
			for (let d = 0; d < depth; d++) {
				input = JSON.stringify(input)
			}
			expect(redactSecrets(input, [])).toBe(input)
		}
	})

	it("redacts top-level JSON.stringify strings across depths 0-4 without breaking prose (R7-A-M1)", () => {
		const raw = "foo\nAuthorization: Token mysecret123456\nHost: example.com"
		const exp = "foo\nAuthorization: Token [redacted]\nHost: example.com"
		for (let depth = 0; depth <= 4; depth++) {
			let input = JSON.stringify(raw)
			let expected = JSON.stringify(exp)
			for (let d = 0; d < depth; d++) {
				input = JSON.stringify(input)
				expected = JSON.stringify(expected)
			}
			const out = redactSecrets(input, [])
			expect(out).toBe(expected)
			expect(out).not.toContain("mysecret123456")
			let parsed: unknown = out
			for (let d = 0; d <= depth; d++) {
				parsed = JSON.parse(parsed as string)
			}
			expect(parsed).toBe(exp)
		}

		// Plain prose starting with a closed quote still pops cleanly before a later header.
		expect(redactSecrets('"hello" and Cookie: sid=secret123', [])).toBe('"hello" and Cookie: [redacted]')
		expect(redactSecrets('{"a": "note \\"hello\\" Cookie: sid=secret123", "ok": 1}', [])).toBe(
			'{"a": "note \\"hello\\" Cookie: [redacted]", "ok": 1}',
		)
	})

	it("redacts JSON-keyed Cookie and Set-Cookie headers cleanly at depths 0-4 (R7-A-H3)", () => {
		const rawObj = {
			Cookie: "sid=secret123; a=b",
			"Set-Cookie": "sid=secret12345; HttpOnly",
			next: "keep-me",
		}
		const expObj = {
			Cookie: "[redacted]",
			"Set-Cookie": "[redacted]",
			next: "keep-me",
		}
		for (let depth = 0; depth <= 4; depth++) {
			let input = JSON.stringify(rawObj)
			let expected = JSON.stringify(expObj)
			for (let d = 0; d < depth; d++) {
				input = JSON.stringify(input)
				expected = JSON.stringify(expected)
			}
			const out = redactSecrets(input, [])
			expect(out).toBe(expected)
			expect(out).not.toContain("secret123")
			expect(out).not.toContain("secret12345")
			let parsed: unknown = out
			for (let d = 0; d <= depth; d++) {
				parsed = JSON.parse(parsed as string)
			}
			expect(parsed).toEqual(expObj)
		}

		// Empty JSON-keyed Cookie/Set-Cookie values and sibling keys stay untouched.
		expect(redactSecrets('{"Cookie": "", "Set-Cookie": "", "ok": 1}', [])).toBe(
			'{"Cookie": "", "Set-Cookie": "", "ok": 1}',
		)
		expect(redactSecrets('{\\"a\\":\\"Cookie: \\",\\"b\\":\\"Cookie: sid=abc123\\"}', [])).toBe(
			'{\\"a\\":\\"Cookie: \\",\\"b\\":\\"Cookie: [redacted]\\"}',
		)
		expect(redactSecrets('my_cookie: "keep-me"', [])).toBe('my_cookie: "keep-me"')
		// Quoted Cookie value across newline stays non-greedy across header lines.
		expect(redactSecrets('{"Cookie": "sid=secret123\\r\\nHost: example.com", "ok": 1}', [])).toBe(
			'{"Cookie": "[redacted]\\r\\nHost: example.com", "ok": 1}',
		)
	})

	it("redacts standalone secrets after JSON-escaped \\r/\\n at depths 0-4 (R7-A-M3)", () => {
		const cases: Array<[string, string, string]> = [
			["foo\nBearer eyJhbGciOiJIUzI1NiJ9", "foo\nBearer [redacted]", "eyJhbGciOiJIUzI1NiJ9"],
			["foo\nsk-ant-api03-abcdefghijklmnop1234", "foo\n[redacted-key]", "abcdefghijklmnop1234"],
			["foo\nghp_abcdefghijklmnopqrstuvwxyz1234", "foo\n[redacted-key]", "abcdefghijklmnopqrstuvwxyz1234"],
			[
				"x\neyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
				"x\n[redacted-key]",
				"dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
			],
			["foo\r\nBasic dXNlcjpwYXNzd29yZA==", "foo\r\nBasic [redacted]", "dXNlcjpwYXNzd29yZA=="],
			["foo\nnpm_1234567890abcdefghijklmnop", "foo\n[redacted-key]", "1234567890abcdefghijklmnop"],
			["foo\nrk_live_51AbCdEf1234567890xy", "foo\n[redacted-key]", "51AbCdEf1234567890xy"],
		]

		for (const [raw, exp, secret] of cases) {
			for (let depth = 0; depth <= 4; depth++) {
				let input = JSON.stringify(raw)
				let expected = JSON.stringify(exp)
				for (let d = 0; d < depth; d++) {
					input = JSON.stringify(input)
					expected = JSON.stringify(expected)
				}
				const out = redactSecrets(input, [])
				expect(out).toBe(expected)
				expect(out).not.toContain(secret)
				let parsed: unknown = out
				for (let d = 0; d <= depth; d++) {
					parsed = JSON.parse(parsed as string)
				}
				expect(parsed).toBe(exp)
			}
		}

		// Literal backslash + n must NOT act as a boundary for standalone secrets.
		for (let depth = 0; depth <= 4; depth++) {
			let input = JSON.stringify("foo\\nsk-ant-api03-abcdefghijklmnop1234")
			for (let d = 0; d < depth; d++) {
				input = JSON.stringify(input)
			}
			expect(redactSecrets(input, [])).toBe(input)
		}
		expect(redactSecrets(JSON.stringify("foo\\nnpm_1234567890abcdefghijklmnop"), [])).toBe(
			JSON.stringify("foo\\nnpm_1234567890abcdefghijklmnop"),
		)
	})

	it("stays linear on repeated placeholder-like unquoted secret values (R7-A-H2)", () => {
		const inputs = [
			"api_key:<".repeat(4_000) + "x>",
			"api_key:[".repeat(4_000) + "x]",
			"Authorization:<".repeat(4_000) + "x>",
		]
		for (const input of inputs) {
			const start = Date.now()
			expect(redactSecrets(input, [])).toBe(input)
			expect(Date.now() - start).toBeLessThan(1_000)
		}

		// Closed placeholder skips only its token; unclosed `<` does not skip a real secret.
		expect(redactSecrets("api_key:<YOUR_KEY> api_key=real123456789", [])).toBe(
			"api_key:<YOUR_KEY> api_key=[redacted]",
		)
		expect(redactSecrets("api_key:<foo api_key=real123456789", [])).toBe("api_key:[redacted] api_key=[redacted]")
		expect(redactSecrets("api_key:<foo>,api_key=real123456789", [])).toBe("api_key:<foo>,api_key=[redacted]")
	})

	it("redacts nested secret pairs inside compound placeholder-delimited values (R8-M1)", () => {
		expect(redactSecrets('password: "<foo> api_key: myRealPass999 <bar>"', [])).toBe(
			'password: "<foo> api_key: [redacted] <bar>"',
		)
		expect(redactSecrets('password: "[foo] api_key: myRealPass999 [bar]"', [])).toBe(
			'password: "[foo] api_key: [redacted] [bar]"',
		)
		expect(redactSecrets('password: "${foo} api_key: myRealPass999 ${bar}"', [])).toBe(
			'password: "${foo} api_key: [redacted] ${bar}"',
		)
		expect(redactSecrets('password: "{{foo}} api_key: myRealPass999 {{bar}}"', [])).toBe(
			'password: "{{foo}} api_key: [redacted] {{bar}}"',
		)
		expect(redactSecrets("password: \"<foo> 'api_key': 'myRealPass999' <bar>\"", [])).toBe(
			"password: \"<foo> 'api_key': '[redacted]' <bar>\"",
		)
		// Single atomic placeholders still stay intact.
		for (const untouched of [
			'api_key: "<YOUR_KEY>"',
			'api_key: "[REDACTED]"',
			'api_key: "${API_KEY}"',
			'api_key: "{{secret}}"',
		]) {
			expect(redactSecrets(untouched, [])).toBe(untouched)
		}
		// Unspaced repeated unclosed runs stay linear even with a trailing placeholder.
		const evilTrailing = "api_key:<".repeat(4_000) + "x><bar>"
		const start = Date.now()
		expect(redactSecrets(evilTrailing, [])).toBe(evilTrailing)
		expect(Date.now() - start).toBeLessThan(1_000)

		// Unspaced repeated closed placeholder tokens must stay linear (O(n)), not O(n^2).
		for (const input of [
			"api_key:<foo>".repeat(4_000),
			"api_key:[foo]".repeat(4_000),
			'"' + "api_key:<foo>".repeat(4_000) + '"',
			'"' + "api_key:[foo]".repeat(4_000) + '"',
			'password: "<foo> ' + "api_key:<foo>".repeat(4_000) + '<bar>"',
		]) {
			const t0 = Date.now()
			expect(redactSecrets(input, [])).toBe(input)
			expect(Date.now() - t0).toBeLessThan(500)
		}

		// Escaped quotes inside leading placeholders must not corrupt QuoteTracker state.
		const escapedDoubleBrace = String.raw`{"msg": "{\"api_key\": \"{{a\\\"b}}\", \"other\": \"x\\napi_key: realpass67890\"}"}`
		const outBrace = redactSecrets(escapedDoubleBrace, [])
		expect(outBrace).not.toContain("realpass67890")
		expect(outBrace).toContain("api_key: [redacted]")

		const escapedAngle = String.raw`{"msg": "{\"password\": \"<a\\\"b> api_key: real12345 <bar>\", \"other\": \"x\\napi_key: realpass67890\"}"}`
		const outAngle = redactSecrets(escapedAngle, [])
		expect(outAngle).not.toContain("real12345")
		expect(outAngle).not.toContain("realpass67890")
	})

	it("preserves enclosing JSON quote stop for keyed Cookie with mismatched quote (R8-M2)", () => {
		expect(redactSecrets('{"Cookie": \'sid=abc123456", "other": "keep"}', [])).toBe(
			'{"Cookie": \'[redacted]", "other": "keep"}',
		)
		expect(redactSecrets('{"msg": "\\"Cookie\\": \'sid=abc123456", "other": "keep"}', [])).toBe(
			'{"msg": "\\"Cookie\\": \'[redacted]", "other": "keep"}',
		)
		const nested = JSON.stringify(JSON.stringify({ msg: '"Cookie": \'sid=abc123456' }))
		const nestedOut = redactSecrets(nested, [])
		expect(nestedOut).not.toContain("abc123456")
		expect(JSON.parse(JSON.parse(nestedOut))).toEqual({ msg: '"Cookie": \'[redacted]' })

		// Escaped quotes inside a single-quoted keyed Cookie/Set-Cookie must not stop at the key frame's depth.
		const innerQuotedCases: Array<[string, string, string]> = [
			[
				String.raw`{"msg": "\"Cookie\": 'sid=\"abc123456\"; csrf=xyz987654'", "other": "keep"}`,
				String.raw`{"msg": "\"Cookie\": '[redacted]'", "other": "keep"}`,
				"xyz987654",
			],
			[
				String.raw`{"msg": "x: \"Cookie\": 'sid=\"abc123456\"; csrf=xyz987654'", "other": "keep"}`,
				String.raw`{"msg": "x: \"Cookie\": '[redacted]'", "other": "keep"}`,
				"xyz987654",
			],
			[
				String.raw`{"msg":"\"Set-Cookie\": 'prefs={\"a\":1}; sid=abc123456'"}`,
				String.raw`{"msg":"\"Set-Cookie\": '[redacted]'"}`,
				"abc123456",
			],
			[
				String.raw`{"msg":"x: \"Set-Cookie\": 'prefs={\"a\":1}; sid=abc123456'"}`,
				String.raw`{"msg":"x: \"Set-Cookie\": '[redacted]'"}`,
				"abc123456",
			],
			[
				String.raw`{"header": "x: \"Cookie\": 'sid=abc123456", "other": "keep"}`,
				String.raw`{"header": "x: \"Cookie\": '[redacted]", "other": "keep"}`,
				"abc123456",
			],
			[
				`{"msg": "'Cookie': 'sid=abc123456", "other": "keep"}`,
				`{"msg": "'Cookie': '[redacted]", "other": "keep"}`,
				"abc123456",
			],
		]
		for (const [input, expected, leaked] of innerQuotedCases) {
			const out = redactSecrets(input, [])
			expect(out).not.toContain(leaked)
			expect(out).toBe(expected)
		}

		// Valid keyed Cookie headers still redact cleanly.
		expect(redactSecrets('{"Cookie": "sid=abc123456", "other": "keep"}', [])).toBe(
			'{"Cookie": "[redacted]", "other": "keep"}',
		)
		expect(redactSecrets("{'Cookie': 'sid=abc123456', 'other': 'keep'}", [])).toBe(
			"{'Cookie': '[redacted]', 'other': 'keep'}",
		)
	})

	it("handles unkeyed Cookie value quotes, single-quoted dicts inside JSON, quoted Digest newlines, Bearer across LF, and literal leading quotes (R7 review)", () => {
		// 1. Unkeyed Cookie with unclosed/escaped value quotes must not swallow sibling JSON keys.
		const cookieUnclosed1 = redactSecrets('{"a": "Cookie: \\"", "b": "Cookie: sid=abc123"}', [])
		expect(cookieUnclosed1).toBe('{"a": "Cookie: [redacted]", "b": "Cookie: [redacted]"}')
		expect(JSON.parse(cookieUnclosed1)).toEqual({ a: "Cookie: [redacted]", b: "Cookie: [redacted]" })

		const cookieUnclosed2 = redactSecrets('{"a": "Cookie: \'", "b": "Cookie: sid=abc123"}', [])
		expect(cookieUnclosed2).toBe('{"a": "Cookie: [redacted]", "b": "Cookie: [redacted]"}')
		expect(JSON.parse(cookieUnclosed2)).toEqual({ a: "Cookie: [redacted]", b: "Cookie: [redacted]" })

		const cookieUnclosed3 = redactSecrets('{"msg": "Cookie: \\"foo", "ok": 1}', [])
		expect(cookieUnclosed3).toBe('{"msg": "Cookie: [redacted]", "ok": 1}')
		expect(JSON.parse(cookieUnclosed3)).toEqual({ msg: "Cookie: [redacted]", ok: 1 })

		// 2. Single-quoted dicts inside JSON strings must use enclosing JSON depth for escaped \r/\n.
		const singleQuotedCases: Array<[Record<string, unknown>, Record<string, unknown>, string, number]> = [
			[
				{ msg: "{'Cookie': 'sid=secret123\nHost: example.com', 'ok': 1}" },
				{ msg: "{'Cookie': '[redacted]\nHost: example.com', 'ok': 1}" },
				"secret123",
				2,
			],
			[
				{ msg: "{'Authorization': 'Token abc123456\nHost: example.com', 'ok': 1}" },
				{ msg: "{'Authorization': 'Token [redacted]\nHost: example.com', 'ok': 1}" },
				"abc123456",
				2,
			],
			[
				{ msg: "{'api_key': 'secret123456\nHost: example.com', 'ok': 1}" },
				{ msg: "{'api_key': '[redacted]\nHost: example.com', 'ok': 1}" },
				"secret123456",
				2,
			],
		]
		for (const [raw, exp, secret, maxDepth] of singleQuotedCases) {
			for (let depth = 0; depth <= maxDepth; depth++) {
				let input = JSON.stringify(raw)
				let expected = JSON.stringify(exp)
				for (let d = 0; d < depth; d++) {
					input = JSON.stringify(input)
					expected = JSON.stringify(expected)
				}
				const out = redactSecrets(input, [])
				expect(out).toBe(expected)
				expect(out).not.toContain(secret)
				let parsed: unknown = out
				for (let d = 0; d <= depth; d++) {
					parsed = JSON.parse(parsed as string)
				}
				expect(parsed).toEqual(exp)
			}
		}

		// 3. replaceWithBoundary must advanceTo (not skipTo) across literal \r/\n inside Bearer/Basic.
		expect(redactSecrets('"\\"Bearer\neyJhbGciOiJIUzI1NiJ9 \nBearer eyJhbGciOiJIUzI1NiJ9', [])).toBe(
			'"\\"Bearer [redacted] \nBearer [redacted]',
		)
		expect(redactSecrets('"\\"Bearer\neyJhbGciOiJIUzI1NiJ9 \\nBearer eyJhbGciOiJIUzI1NiJ9', [])).toBe(
			'"\\"Bearer [redacted] \\nBearer [redacted]',
		)
		expect(redactSecrets('"\\"Bearer\neyJhbGciOiJIUzI1NiJ9 \\\\nBearer eyJhbGciOiJIUzI1NiJ9', [])).toBe(
			'"\\"Bearer [redacted] \\\\nBearer eyJhbGciOiJIUzI1NiJ9',
		)

		// 4. scanQuotedDigestValue must terminate at JSON-escaped \r/\n.
		for (let depth = 0; depth <= 2; depth++) {
			let input = JSON.stringify({
				h: 'Authorization: Digest username="alice\r\nHost: example.com',
				ok: 1,
			})
			let expected = JSON.stringify({
				h: "Authorization: Digest [redacted]\r\nHost: example.com",
				ok: 1,
			})
			for (let d = 0; d < depth; d++) {
				input = JSON.stringify(input)
				expected = JSON.stringify(expected)
			}
			const out = redactSecrets(input, [])
			expect(out).toBe(expected)
			expect(out).not.toContain("alice")
			let parsed: unknown = out
			for (let d = 0; d <= depth; d++) {
				parsed = JSON.parse(parsed as string)
			}
			expect(parsed).toEqual({
				h: "Authorization: Digest [redacted]\r\nHost: example.com",
				ok: 1,
			})
		}

		// 5. Single-encoded JSON strings starting with a literal `"` must still redact after \n.
		const topLiteralQuote = JSON.stringify('"foo\nAuthorization: Token mysecret123456"')
		expect(redactSecrets(topLiteralQuote, [])).toBe(JSON.stringify('"foo\nAuthorization: Token [redacted]"'))
		const objLiteralQuote = JSON.stringify({ msg: '"foo\nAuthorization: Token mysecret123456"' })
		expect(redactSecrets(objLiteralQuote, [])).toBe(
			JSON.stringify({ msg: '"foo\nAuthorization: Token [redacted]"' }),
		)
		const objUnclosedLiteralQuote = JSON.stringify({ msg: '"foo\nAuthorization: Token mysecret123456' })
		expect(redactSecrets(objUnclosedLiteralQuote, [])).toBe(
			JSON.stringify({ msg: '"foo\nAuthorization: Token [redacted]' }),
		)
		// Literal backslash + n in JSON without leading quote remains unredacted.
		expect(redactSecrets(JSON.stringify({ msg: "foo\\nAuthorization: Token mysecret123456" }), [])).toBe(
			JSON.stringify({ msg: "foo\\nAuthorization: Token mysecret123456" }),
		)
	})
})

describe("redactSecrets structure, base64 skip, copy-on-write, and cycles", () => {
	it("never redacts object keys, only string values", () => {
		const obj = { "sk-proj-abcdefghijklmnopqrstuvwx": "ok", normal: "sk-proj-abcdefghijklmnopqrstuvwx" }
		expect(redactSecrets(obj, ["sk-proj-abcdefghijklmnopqrstuvwx"])).toEqual({
			"sk-proj-abcdefghijklmnopqrstuvwx": "ok",
			normal: "[redacted]",
		})
	})

	it("skips scrubbing base64 image blocks and data:image URIs", () => {
		const b64 = "A".repeat(2_048)
		const block = { type: "base64", media_type: "image/png", data: b64 }
		const dataUri = `data:image/png;base64,${b64}`
		const result = redactSecrets({ block, dataUri, raw: b64 }, ["AAAA12345"])
		expect(result.block).toBe(block)
		expect(result.dataUri).toBe(dataUri)
		expect(result.raw).toBe(b64)

		// Non-image or non-base64 data inside a `{ type: "base64", data }` block must still be scrubbed.
		const spoofed = { type: "base64", data: "sk-ant-abcdefghijklmnop1234" }
		expect(redactSecrets(spoofed, []).data).toBe("[redacted-key]")
		const nonImage = { type: "base64", media_type: "text/plain", data: "my-local-key-7f3a" }
		expect(redactSecrets(nonImage, ["my-local-key-7f3a"]).data).toBe("[redacted]")
	})

	it("returns the exact original reference when nothing changes (copy-on-write)", () => {
		const inner = { text: "plain message", list: [1, 2, "safe"] }
		const outer = { inner, ok: true }
		expect(redactSecrets(outer, ["my-local-key-7f3a"])).toBe(outer)
	})

	it("handles circular references without infinite recursion and preserves DAG shared refs", () => {
		const shared = { note: "safe" }
		const circular: Record<string, unknown> = { a: shared, b: shared, leak: "my-local-key-7f3a" }
		circular.self = circular

		const result = redactSecrets(circular, ["my-local-key-7f3a"])
		expect(result.leak).toBe("[redacted]")
		expect(result.self).toBe("[circular]")
		expect(result.a).toEqual({ note: "safe" })
		expect(result.b).toEqual({ note: "safe" })
	})
})

describe("redactSecrets configured values", () => {
	it("replaces every configured value in every string of a nested value, the rest intact", () => {
		const payload = {
			type: "Exception",
			properties: {
				errorMessage: 'Headers.append: "Bearer my-local-key-7f3a\nX" is an invalid header value.',
				count: 3,
				ok: true,
				list: ["plain", "custom header value=hdr-secret-99"],
			},
		}

		expect(redactSecrets(payload, ["my-local-key-7f3a", "hdr-secret-99"])).toEqual({
			type: "Exception",
			properties: {
				errorMessage: 'Headers.append: "Bearer [redacted]\nX" is an invalid header value.',
				count: 3,
				ok: true,
				list: ["plain", "custom header value=[redacted]"],
			},
		})
	})

	it("finds a value stored with surrounding whitespace, and never replaces values under 8 characters", () => {
		expect(redactSecrets("failed with my-local-key-7f3a.", ["  my-local-key-7f3a\n", "short1"])).toBe(
			"failed with [redacted].",
		)
		expect(redactSecrets("short1 stays", ["short1"])).toBe("short1 stays")
	})

	it("replaces the longer of two overlapping values whole", () => {
		expect(
			redactSecrets("x my-local-key-7f3a-extended y", ["my-local-key-7f3a", "my-local-key-7f3a-extended"]),
		).toBe("x [redacted] y")
	})
})
