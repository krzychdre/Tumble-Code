/**
 * Neutralizes `<system-reminder>` and `</system-reminder>` tags (case-insensitive,
 * tolerant of whitespace/attributes) inside untrusted text interpolated into a
 * `<system-reminder>...</system-reminder>` envelope, preventing prompt-injection breakout.
 */
export function escapeSystemReminderTags(text: string): string {
	return text.replace(/<(\s*\/?\s*system-reminder\b[^>]*)>/gi, "&lt;$1&gt;")
}
