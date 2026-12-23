import type OpenAI from "openai"

/**
 * Native tool definition for web_fetch.
 *
 * Fetches one URL server-side, converts the HTML to readable markdown and
 * returns the text. PDF, Word and Excel files return their text; other binary
 * responses are rejected.
 */

const WEB_FETCH_DESCRIPTION = `Fetch one web page and return it as readable markdown. Use it after web_search to read a promising result, or directly when you already have the URL. A link to a PDF, .docx or .xlsx file returns the text of the document.

Parameters:
- url: (required) Absolute http(s) URL.

Example:
{ "url": "https://example.com/docs/getting-started" }`

const URL_PARAMETER_DESCRIPTION = `Absolute http(s) URL of the page to read.`

export default {
	type: "function",
	function: {
		name: "web_fetch",
		description: WEB_FETCH_DESCRIPTION,
		strict: true,
		parameters: {
			type: "object",
			properties: {
				url: {
					type: "string",
					description: URL_PARAMETER_DESCRIPTION,
				},
			},
			required: ["url"],
			additionalProperties: false,
		},
	},
} satisfies OpenAI.Chat.ChatCompletionTool
