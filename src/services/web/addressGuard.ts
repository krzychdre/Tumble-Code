/**
 * Address guard for the web tools.
 *
 * `web_fetch` takes a URL straight from the model, so without a guard a prompt
 * injection ("fetch http://169.254.169.254/latest/meta-data/") turns the
 * extension into a proxy into the user's own machine, LAN, or cloud metadata
 * service. This module answers one question: may we send an HTTP request to
 * this URL?
 *
 * Two checks: `assertPublicHttpUrl` on the hostname or literal IP of the URL,
 * and `blockedAddressReason` on every address the hostname resolves to (done by
 * WebFetchService before each request), so a public-looking name whose A record
 * is 127.0.0.1 (`127.0.0.1.nip.io`) is refused too. In the CLI the request
 * then connects to the vetted addresses (`sendPinned`). Inside VS Code it does
 * not: the host's proxy-agent fetch patch drops a custom dispatcher, so `fetch`
 * resolves the name again, and a hostile DNS server that answers differently a
 * moment later (rebinding) can still get through there.
 */

/** Host suffixes that always mean "not the public internet". */
const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".intranet", ".home.arpa", ".lan", ".corp"]

/** Exact hostnames that always mean the local machine. */
const BLOCKED_HOSTNAMES = new Set(["localhost", "ip6-localhost", "ip6-loopback"])

/**
 * Parses a dotted-quad IPv4 literal. Returns the four octets, or `undefined`
 * when the string is not an IPv4 literal at all (a normal hostname).
 */
function parseIPv4(hostname: string): number[] | undefined {
	const parts = hostname.split(".")

	if (parts.length !== 4) {
		return undefined
	}

	const octets: number[] = []

	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) {
			return undefined
		}
		const value = Number(part)
		if (value > 255) {
			return undefined
		}
		octets.push(value)
	}

	return octets
}

/**
 * Classifies an IPv4 literal. Returns the human-readable reason it is blocked,
 * or `undefined` when the address is a normal public one.
 */
function blockedIPv4Reason(octets: number[]): string | undefined {
	const [a, b] = octets

	if (a === 127) {
		return "127.0.0.0/8 is the loopback range on this machine"
	}
	if (a === 0) {
		return "0.0.0.0/8 is not a routable destination"
	}
	if (a === 10) {
		return "10.0.0.0/8 is a private network range"
	}
	if (a === 172 && b >= 16 && b <= 31) {
		return "172.16.0.0/12 is a private network range"
	}
	if (a === 192 && b === 0 && octets[2] === 0) {
		return "192.0.0.0/24 is an IETF protocol assignment reserved range"
	}
	if (a === 192 && b === 168) {
		return "192.168.0.0/16 is a private network range"
	}
	if (a === 198 && (b === 18 || b === 19)) {
		return "198.18.0.0/15 is reserved for benchmark testing"
	}
	if (a === 169 && b === 254) {
		return "169.254.0.0/16 is the link-local range, which includes the cloud metadata service"
	}
	if (a === 100 && b >= 64 && b <= 127) {
		return "100.64.0.0/10 is carrier-grade NAT space, not the public internet"
	}
	if (a >= 224) {
		return "addresses at or above 224.0.0.0 are multicast or reserved"
	}

	return undefined
}

/**
 * Expands an IPv6 literal into its eight 16-bit groups.
 *
 * Handles the `::` shorthand and a trailing dotted-quad ("::ffff:127.0.0.1").
 * Returns `undefined` when the string is not a usable IPv6 literal, which the
 * caller treats as "block it", since an address we cannot classify is not an
 * address we should send a request to.
 */
function expandIPv6(address: string): number[] | undefined {
	// Strip a zone index ("fe80::1%eth0") before parsing.
	let bare = address.split("%")[0]

	if (!bare) {
		return undefined
	}

	// A trailing dotted-quad becomes the last two groups. The WHATWG URL parser
	// already rewrites these into hex, but a caller may hand us the raw form.
	const dotted = bare.match(/:((?:\d{1,3}\.){3}\d{1,3})$/)
	if (dotted) {
		const octets = parseIPv4(dotted[1])
		if (!octets) {
			return undefined
		}
		const high = ((octets[0] << 8) | octets[1]).toString(16)
		const low = ((octets[2] << 8) | octets[3]).toString(16)
		bare = `${bare.slice(0, dotted.index)}:${high}:${low}`
	}

	const [head, tail, ...extra] = bare.split("::")

	if (extra.length > 0) {
		return undefined
	}

	const toGroups = (part: string): number[] | undefined => {
		if (!part) {
			return []
		}
		const groups: number[] = []
		for (const chunk of part.split(":")) {
			if (!/^[0-9a-f]{1,4}$/.test(chunk)) {
				return undefined
			}
			groups.push(parseInt(chunk, 16))
		}
		return groups
	}

	const headGroups = toGroups(head)
	const tailGroups = tail === undefined ? [] : toGroups(tail)

	if (!headGroups || !tailGroups) {
		return undefined
	}

	if (tail === undefined) {
		// No "::" shorthand: the literal must already be complete.
		return headGroups.length === 8 ? headGroups : undefined
	}

	const missing = 8 - headGroups.length - tailGroups.length

	if (missing < 0) {
		return undefined
	}

	return [...headGroups, ...new Array(missing).fill(0), ...tailGroups]
}

/**
 * The IPv4 address inside an IPv6 one, as four octets: IPv4-mapped
 * (::ffff:a.b.c.d), IPv4-compatible (::a.b.c.d), NAT64 (64:ff9b::a.b.c.d) and
 * 6to4 (2002:aabb:ccdd::). `undefined` for any other address.
 */
function embeddedIPv4(groups: number[]): number[] | undefined {
	const octetsOf = (high: number, low: number) => [high >> 8, high & 0xff, low >> 8, low & 0xff]
	const zerosFrom = (start: number, end: number) => groups.slice(start, end).every((group) => group === 0)

	if (zerosFrom(0, 5) && (groups[5] === 0xffff || groups[5] === 0)) {
		return octetsOf(groups[6], groups[7])
	}
	if (groups[0] === 0x64 && groups[1] === 0xff9b && zerosFrom(2, 6)) {
		return octetsOf(groups[6], groups[7])
	}
	if (groups[0] === 0x2002) {
		return octetsOf(groups[1], groups[2])
	}
	return undefined
}

/**
 * Classifies an IPv6 literal, given WITHOUT the surrounding brackets and
 * already lowercased. Returns the reason it is blocked, or `undefined`.
 */
function blockedIPv6Reason(address: string): string | undefined {
	const groups = expandIPv6(address)

	if (!groups) {
		return `"${address}" is not an address web_fetch can verify as public`
	}

	const isLoopback = groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1
	if (isLoopback) {
		return "::1 is the IPv6 loopback address"
	}

	if (groups.every((group) => group === 0)) {
		return ":: is not a routable destination"
	}

	// Forms that carry an IPv4 address would sneak a blocked one past the v6
	// rules, so decode and re-check.
	const embedded = embeddedIPv4(groups)
	if (embedded) {
		const reason = blockedIPv4Reason(embedded)
		if (reason) {
			return reason
		}
	}

	const first = groups[0]

	// 2001:0000::/32 (Teredo tunneling can embed arbitrary IPv4 addresses).
	if (groups[0] === 0x2001 && groups[1] === 0x0000) {
		return "2001:0000::/32 is the Teredo tunneling range"
	}

	// fc00::/7 (unique local) covers the fc and fd prefixes.
	if ((first & 0xfe00) === 0xfc00) {
		return "fc00::/7 is the IPv6 unique-local range"
	}

	// fe80::/10 (link-local).
	if ((first & 0xffc0) === 0xfe80) {
		return "fe80::/10 is the IPv6 link-local range"
	}

	// ff00::/8 (multicast).
	if ((first & 0xff00) === 0xff00) {
		return "ff00::/8 is the IPv6 multicast range"
	}

	return undefined
}

/**
 * Checks whether a URL points at a public internet address.
 *
 * @returns `undefined` when the target is allowed, otherwise a short reason
 * phrase (no leading capital, no trailing period) that the caller embeds in a
 * tool-error sentence.
 */
export function assertPublicHttpUrl(url: URL): string | undefined {
	// `URL.hostname` keeps IPv6 literals in brackets and lowercases everything.
	// A trailing dot is the fully qualified spelling of the same name
	// (`localhost.` is `localhost`) and is kept by the URL parser, so it is
	// dropped before any comparison.
	const hostname = url.hostname.toLowerCase().replace(/\.+$/, "")

	if (!hostname) {
		return "it has no hostname"
	}

	if (hostname.startsWith("[") && hostname.endsWith("]")) {
		return blockedIPv6Reason(hostname.slice(1, -1))
	}

	if (BLOCKED_HOSTNAMES.has(hostname)) {
		return `"${hostname}" is this machine`
	}

	for (const suffix of BLOCKED_HOST_SUFFIXES) {
		if (hostname.endsWith(suffix)) {
			return `"${suffix}" hostnames are local or internal network names`
		}
	}

	const octets = parseIPv4(hostname)
	if (octets) {
		return blockedIPv4Reason(octets)
	}

	// A bare IPv6 literal can still show up when a caller hands us a hostname
	// rather than a parsed URL; treat anything with a colon as one.
	if (hostname.includes(":")) {
		return blockedIPv6Reason(hostname)
	}

	return undefined
}

/**
 * Classifies an address a hostname resolved to (`dns.lookup` output: dotted
 * IPv4 or IPv6 without brackets). Returns the reason it is blocked, or
 * `undefined` for a public address.
 */
export function blockedAddressReason(address: string): string | undefined {
	const octets = parseIPv4(address)
	if (octets) {
		return blockedIPv4Reason(octets)
	}
	return address.includes(":") ? blockedIPv6Reason(address.toLowerCase()) : `"${address}" is not an address`
}

/** Whether `hostname` (as `URL.hostname` gives it) is an IP literal, which needs no lookup. */
export function isIpLiteral(hostname: string): boolean {
	return hostname.startsWith("[") || parseIPv4(hostname.replace(/\.+$/, "")) !== undefined
}
