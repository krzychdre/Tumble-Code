// npx vitest run api/transform/__tests__/image-cleaning.spec.ts

import { ApiMessage } from "../../../core/task-persistence/apiMessages"
import { maybeRemoveImageBlocks } from "../image-cleaning"

const TEXT = { type: "text" as const, text: "two images:" }
const NOTE = { type: "text", text: "[Referenced image in conversation]" }

function image(data: string) {
	return { type: "image" as const, source: { type: "base64" as const, media_type: "image/png" as const, data } }
}

/** Three images: two in the first message, one in the last, a string message between them. */
const CONVERSATION: ApiMessage[] = [
	{ role: "user", content: [TEXT, image("a"), image("b")], ts: 1 },
	{ role: "assistant", content: "I see them" },
	{ role: "user", content: [image("c")] },
]

describe("maybeRemoveImageBlocks", () => {
	it.each([
		{ maxImages: undefined, expected: [[TEXT, image("a"), image("b")], "I see them", [image("c")]] },
		{ maxImages: 3, expected: [[TEXT, image("a"), image("b")], "I see them", [image("c")]] },
		{ maxImages: 2, expected: [[TEXT, NOTE, image("b")], "I see them", [image("c")]] },
		{ maxImages: 0, expected: [[TEXT, NOTE, NOTE], "I see them", [NOTE]] },
	])("keeps the newest $maxImages images and notes the older ones", ({ maxImages, expected }) => {
		const result = maybeRemoveImageBlocks(CONVERSATION, maxImages)

		expect(result.map(({ content }) => content)).toEqual(expected)
		expect(result[0]).toMatchObject({ role: "user", ts: 1 })
		// The stored history is not changed.
		expect(CONVERSATION[0].content).toEqual([TEXT, image("a"), image("b")])
	})

	it("counts and strips image blocks nested inside tool_result.content arrays", () => {
		const nested: ApiMessage[] = [
			{
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "tool-1",
						content: [TEXT, image("nested-1"), image("nested-2")],
					},
				],
			},
			{
				role: "user",
				content: [image("top-3")],
			},
		]

		const keepOne = maybeRemoveImageBlocks(nested, 1)
		expect(keepOne[0].content).toEqual([
			{
				type: "tool_result",
				tool_use_id: "tool-1",
				content: [TEXT, NOTE, NOTE],
			},
		])
		expect(keepOne[1].content).toEqual([image("top-3")])

		const keepTwo = maybeRemoveImageBlocks(nested, 2)
		expect(keepTwo[0].content).toEqual([
			{
				type: "tool_result",
				tool_use_id: "tool-1",
				content: [TEXT, NOTE, image("nested-2")],
			},
		])
		expect(keepTwo[1].content).toEqual([image("top-3")])

		const keepZero = maybeRemoveImageBlocks(nested, 0)
		expect(keepZero[0].content).toEqual([
			{
				type: "tool_result",
				tool_use_id: "tool-1",
				content: [TEXT, NOTE, NOTE],
			},
		])
		expect(keepZero[1].content).toEqual([NOTE])

		// Original history remains untouched.
		expect((nested[0].content as any)[0].content).toEqual([TEXT, image("nested-1"), image("nested-2")])
	})
})
