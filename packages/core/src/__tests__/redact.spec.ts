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
