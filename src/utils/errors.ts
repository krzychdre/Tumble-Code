import { serializeError } from "serialize-error"

export class OrganizationAllowListViolationError extends Error {
	constructor(message: string) {
		super(message)
	}
}

/**
 * `serializeError` for a caught value. A thrown string, number or `null` comes back unchanged, as it did
 * before serialize-error 13 began wrapping primitives in a "Non-error value: ..." `NonError`.
 */
export function serializeThrown(value: unknown): unknown {
	return typeof value === "object" && value !== null ? serializeError(value) : value
}

/** The message of a caught value, whatever it is: an `Error`, a thrown string, or any other object. */
export function errorMessageOf(error: unknown): string {
	if (error instanceof Error) {
		return error.message
	}
	if (typeof error === "string") {
		return error
	}
	const message = (error as { message?: unknown } | null | undefined)?.message
	return typeof message === "string" ? message : String(error)
}
