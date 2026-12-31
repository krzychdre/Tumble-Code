export function markdownFormattingSection(): string {
	return `====

MARKDOWN RULES

ALL responses MUST show ANY \`language construct\` OR filename reference as clickable, exactly as [\`filename OR language.declaration()\`](relative/file/path.ext:line); line is required for \`syntax\` and optional for filename links. This applies to ALL markdown responses and ALSO those in attempt_completion
To show the user an existing local image file (PNG, JPEG, GIF or WebP) inline, put it on a line of its own as ![short description](relative/path/to/image.png) (an exception to the filename link rule above; use an absolute path only when the file lies outside the workspace).`
}
